import { describe, expect, it } from "vitest";
import { findStrandedQueuedJobs, type Db } from "./db";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

function sqliteDb(): { db: Db; raw: InstanceType<typeof DatabaseSync> } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, created_at TEXT, priority INTEGER NOT NULL DEFAULT 0, labels TEXT NOT NULL DEFAULT '', definition TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE audit_log (id TEXT PRIMARY KEY, actor TEXT, action TEXT, target TEXT, created_at TEXT);`);
  const db = {
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          const params = values as (string | number | null)[];
          return {
            all: async <T,>() => ({ results: raw.prepare(query).all(...params) as T[] }),
          };
        },
      };
    },
  } as unknown as Db;
  return { db, raw };
}

const NOW = Date.parse("2026-12-20T01:00:00.000Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const OPTS = { olderThanMs: 5 * 60_000, maxAgeMs: 24 * 3_600_000, limit: 10 };

describe("findStrandedQueuedJobs", () => {
  it("returns old queued jobs with no recent wake, oldest first, bounded", async () => {
    const { db, raw } = sqliteDb();
    const job = raw.prepare("INSERT INTO jobs (id, status, created_at) VALUES (?, ?, ?)");
    job.run("fresh", "queued", ago(2)); // too young
    job.run("stranded-b", "queued", ago(30));
    job.run("stranded-a", "queued", ago(60));
    job.run("woken", "queued", ago(30)); // woken recently
    job.run("ancient", "queued", ago(48 * 60)); // past max age
    job.run("done", "success", ago(30));
    raw.prepare("INSERT INTO audit_log VALUES ('1','seat-wake','wake.enqueued','woken',?)").run(ago(1));
    raw.prepare("INSERT INTO audit_log VALUES ('2','seat-wake','wake.enqueued','stranded-b',?)").run(ago(29));
    expect(await findStrandedQueuedJobs(db, NOW, OPTS)).toEqual(["stranded-a", "stranded-b"]);
    expect(await findStrandedQueuedJobs(db, NOW, { ...OPTS, limit: 1 })).toEqual(["stranded-a"]);
  });

  it("wakes higher-priority stranded jobs first", async () => {
    const { db, raw } = sqliteDb();
    raw.prepare("INSERT INTO jobs (id, status, created_at, priority) VALUES (?, 'queued', ?, ?)").run("old-low", ago(60), 0);
    raw.prepare("INSERT INTO jobs (id, status, created_at, priority) VALUES (?, 'queued', ?, ?)").run("new-high", ago(20), 9);
    expect(await findStrandedQueuedJobs(db, NOW, { ...OPTS, limit: 1 })).toEqual(["new-high"]);
  });

  it("skips jobs no seat can run, so they never crowd the cron's slots", async () => {
    const { db, raw } = sqliteDb();
    raw.prepare("INSERT INTO jobs (id, status, created_at, priority, labels) VALUES ('mac', 'queued', ?, 9, 'macos')").run(ago(60));
    raw.prepare("INSERT INTO jobs (id, status, created_at, priority, definition) VALUES ('svc', 'queued', ?, 9, '{\"services\":{}}')").run(ago(60));
    raw.prepare("INSERT INTO jobs (id, status, created_at) VALUES ('seat', 'queued', ?)").run(ago(30));
    expect(await findStrandedQueuedJobs(db, NOW, { ...OPTS, limit: 1 })).toEqual(["seat"]);
  });
});
