// Filesystem BlobStore (plan task 8): the R2 subset Flare uses (cache,
// artifacts, source tarballs, test reports) on local disk, so the Node
// host serves those routes instead of answering 501.
//
// Layout: <root>/objects/<encoded key> holds the bytes, written to a temp
// file and renamed into place (readers never see a partial object);
// <root>/meta/<encoded key>.json holds contentType + etag. Keys are
// percent-encoded to one flat filename, so no key can traverse out of
// the root. Listing scans the directory and sorts by key like R2 does;
// that is fine at Flare's object counts (pruned to 90 days) — MinIO can
// replace this behind the same port if it ever is not.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import { open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BlobListResult, BlobObjectBody, BlobObjectInfo, BlobStore } from "../../worker/src/platform.ts";

interface Meta {
  contentType?: string;
  etag: string;
}

function encodeKey(key: string): string {
  if (!key) throw new Error("empty blob key");
  // encodeURIComponent leaves . unescaped; "." and ".." must not be names.
  return encodeURIComponent(key).replace(/\./g, "%2E");
}

function decodeKey(name: string): string {
  return decodeURIComponent(name);
}

function fileStream(path: string, start?: number, end?: number): ReadableStream<Uint8Array> {
  const it = createReadStream(path, { start, end })[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = (await it.next()) as { done?: boolean; value: Buffer };
      if (done) controller.close();
      else controller.enqueue(new Uint8Array(value));
    },
    async cancel() {
      await it.return?.();
    },
  });
}

export class FsBlobStore implements BlobStore {
  private readonly objects: string;
  private readonly meta: string;
  private readonly tmp: string;

  constructor(root: string) {
    this.objects = join(root, "objects");
    this.meta = join(root, "meta");
    this.tmp = join(root, "tmp");
    for (const d of [this.objects, this.meta, this.tmp]) mkdirSync(d, { recursive: true });
  }

  private async readMeta(name: string): Promise<Meta | null> {
    try {
      return JSON.parse(await readFile(join(this.meta, `${name}.json`), "utf8")) as Meta;
    } catch {
      return null;
    }
  }

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<BlobObjectInfo> {
    const name = encodeKey(key);
    const tmp = join(this.tmp, randomUUID());
    const hash = createHash("md5");
    const fh = await open(tmp, "w");
    try {
      if (typeof value === "string" || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        const bytes =
          typeof value === "string"
            ? new TextEncoder().encode(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        hash.update(bytes);
        await fh.write(bytes);
      } else {
        const reader = (value as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          hash.update(chunk);
          await fh.write(chunk);
        }
      }
    } catch (err) {
      await fh.close();
      await rm(tmp, { force: true });
      throw err;
    }
    await fh.close();
    const meta: Meta = { contentType: options?.httpMetadata?.contentType, etag: hash.digest("hex") };
    await writeFile(join(this.meta, `${name}.json`), JSON.stringify(meta));
    await rename(tmp, join(this.objects, name));
    const s = await stat(join(this.objects, name));
    return { key, size: s.size, uploaded: s.mtime };
  }

  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<BlobObjectBody | null> {
    const name = encodeKey(key);
    const path = join(this.objects, name);
    let s;
    try {
      s = await stat(path);
    } catch {
      return null;
    }
    const meta = (await this.readMeta(name)) ?? { etag: "" };
    const start = options?.range?.offset;
    const end = options?.range ? Math.min(s.size, options.range.offset + options.range.length) - 1 : undefined;
    return {
      key,
      size: s.size,
      uploaded: s.mtime,
      httpEtag: `"${meta.etag}"`,
      body: fileStream(path, start, end),
      async arrayBuffer() {
        const buf = await readFile(path);
        const slice = start === undefined ? buf : buf.subarray(start, (end ?? buf.length - 1) + 1);
        return new Uint8Array(slice).buffer;
      },
      writeHttpMetadata(headers: Headers) {
        if (meta.contentType) headers.set("content-type", meta.contentType);
      },
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      const name = encodeKey(key);
      await rm(join(this.objects, name), { force: true });
      await rm(join(this.meta, `${name}.json`), { force: true });
    }
  }

  // R2 semantics: lexicographic by key, `limit` default/max 1000, opaque
  // cursor (here: the last key returned).
  async list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<BlobListResult> {
    const prefix = options?.prefix ?? "";
    const limit = Math.min(Math.max(options?.limit ?? 1000, 1), 1000);
    const keys = (await readdir(this.objects))
      .map(decodeKey)
      .filter((k) => k.startsWith(prefix) && (options?.cursor === undefined || k > options.cursor))
      .sort();
    const page = keys.slice(0, limit);
    const objects: BlobObjectInfo[] = [];
    for (const key of page) {
      try {
        const s = await stat(join(this.objects, encodeKey(key)));
        objects.push({ key, size: s.size, uploaded: s.mtime });
      } catch {
        // Deleted between readdir and stat: skip, like a concurrent R2 delete.
      }
    }
    const truncated = keys.length > limit;
    return truncated ? { objects, truncated, cursor: page[page.length - 1] } : { objects, truncated };
  }
}
