import { describe, expect, it } from "vitest";
import { commitSummary, summarizeCommitJobs } from "./finish";
import type { Db } from "./db";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

describe("summarizeCommitJobs", () => {
  it("stays pending until every job is done", () => {
    expect(summarizeCommitJobs(["success", "queued", "running"])).toEqual({
      state: "pending",
      description: "1 of 3 jobs passed, 2 still running",
    });
  });
  it("goes red on any failure, error, or lost (cancelled) job", () => {
    expect(summarizeCommitJobs(["success", "failure", "queued"]).state).toBe("failure");
    expect(summarizeCommitJobs(["success", "cancelled"]).state).toBe("failure");
    expect(summarizeCommitJobs(["success", "error"]).state).toBe("failure");
  });
  it("is green only when all jobs passed or were skipped", () => {
    expect(summarizeCommitJobs(["success", "skipped", "success"])).toEqual({ state: "success", description: "All 3 jobs passed" });
    expect(summarizeCommitJobs([]).state).toBe("pending");
  });
});

function sqliteDb(): { db: Db; raw: InstanceType<typeof DatabaseSync> } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT, sha TEXT, event TEXT, created_at TEXT);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT, status TEXT);`);
  const db = {
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          const params = values as (string | number | null)[];
          return { all: async <T,>() => ({ results: raw.prepare(query).all(...params) as T[] }) };
        },
      };
    },
  } as unknown as Db;
  return { db, raw };
}

describe("commitSummary", () => {
  it("counts the latest run of each event on the commit, ignoring superseded ones", async () => {
    const { db, raw } = sqliteDb();
    const run = raw.prepare("INSERT INTO runs VALUES (?, 'o/r', 'abc', ?, ?)");
    const job = raw.prepare("INSERT INTO jobs VALUES (?, ?, ?)");
    run.run("old-push", "push", "2026-12-22T08:00:00Z");
    job.run("a", "old-push", "failure"); // superseded by the newer push run
    run.run("push", "push", "2026-12-22T09:00:00Z");
    job.run("b", "push", "success");
    job.run("c", "push", "success");
    run.run("pr", "pull_request", "2026-12-22T09:00:01Z");
    job.run("d", "pr", "queued");
    expect((await commitSummary(db, "o/r", "abc")).state).toBe("pending");
    raw.prepare("UPDATE jobs SET status = 'success' WHERE id = 'd'").run();
    expect(await commitSummary(db, "o/r", "abc")).toEqual({ state: "success", description: "All 3 jobs passed" });
    // A rerun reopens a job row: back to pending.
    raw.prepare("UPDATE jobs SET status = 'queued' WHERE id = 'b'").run();
    expect((await commitSummary(db, "o/r", "abc")).state).toBe("pending");
  });
});
