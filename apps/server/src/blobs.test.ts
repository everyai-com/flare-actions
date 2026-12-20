import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsBlobStore } from "./blobs.ts";
import { listCacheEntries, purgeCachePrefix } from "../../worker/src/cache.ts";

function store(): { s: FsBlobStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "flare-blob-test-"));
  return { s: new FsBlobStore(root), root };
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 3)); c.enqueue(bytes.slice(3)); c.close(); } });
}

describe("FsBlobStore", () => {
  it("puts streams and gets them back with metadata and ranges", async () => {
    const { s } = store();
    await s.put("artifacts/j1/out.txt", streamOf("hello world"), { httpMetadata: { contentType: "text/plain" } });
    const obj = await s.get("artifacts/j1/out.txt");
    expect(obj?.size).toBe(11);
    expect(await new Response(obj?.body).text()).toBe("hello world");
    const h = new Headers();
    obj?.writeHttpMetadata(h);
    expect(h.get("content-type")).toBe("text/plain");
    expect(obj?.httpEtag).toMatch(/^"[0-9a-f]{32}"$/);
    const ranged = await s.get("artifacts/j1/out.txt", { range: { offset: 0, length: 5 } });
    expect(new TextDecoder().decode(await ranged?.arrayBuffer())).toBe("hello");
    expect(await new Response(ranged?.body).text()).toBe("hello");
    expect(await s.get("missing")).toBeNull();
  });

  it("keeps hostile keys inside the root", async () => {
    const { s, root } = store();
    await s.put("../../etc/passwd", "x");
    await s.put("..", "y");
    expect(readdirSync(join(root, "objects")).sort()).toEqual(["%2E%2E", "%2E%2E%2F%2E%2E%2Fetc%2Fpasswd"]);
    expect((await s.list()).objects.map((o) => o.key).sort()).toEqual(["..", "../../etc/passwd"]);
  });

  it("lists by prefix in key order with cursor pages, and deletes", async () => {
    const { s } = store();
    for (const k of ["cache/b", "cache/a", "cache/c", "artifacts/x"]) await s.put(k, k);
    const p1 = await s.list({ prefix: "cache/", limit: 2 });
    expect(p1.objects.map((o) => o.key)).toEqual(["cache/a", "cache/b"]);
    expect(p1.truncated).toBe(true);
    const p2 = await s.list({ prefix: "cache/", limit: 2, cursor: p1.cursor });
    expect(p2.objects.map((o) => o.key)).toEqual(["cache/c"]);
    expect(p2.truncated).toBe(false);
    await s.delete(["cache/a", "cache/b"]);
    await s.delete("never-existed");
    expect((await s.list({ prefix: "cache/" })).objects.map((o) => o.key)).toEqual(["cache/c"]);
  });

  it("drives the worker's cache helpers unchanged", async () => {
    const { s } = store();
    for (const k of ["npm-1", "npm-2", "pip-1"]) await s.put(`cache/${k}`, k);
    expect(((await listCacheEntries(s, "npm-", 10)) ?? []).map((e) => e.key).sort()).toEqual(["npm-1", "npm-2"]);
    expect(await purgeCachePrefix(s, "npm-", 10)).toMatchObject({ deleted: 2 });
    expect((await s.list({ prefix: "cache/" })).objects.map((o) => o.key)).toEqual(["cache/pip-1"]);
  });
});
