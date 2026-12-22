import { describe, expect, it } from "vitest";
import { commitSummary, latestRealJobs, repostMissingJobStatuses, summarizeCommitJobs } from "./finish";
import type { JobRow } from "./db";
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
    CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT, status TEXT, name TEXT DEFAULT '');`);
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
    const job = raw.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?)");
    run.run("old-push", "push", "2026-12-22T08:00:00Z");
    job.run("a", "old-push", "failure", "unit"); // superseded by the newer push run
    run.run("push", "push", "2026-12-22T09:00:00Z");
    job.run("b", "push", "success", "unit");
    job.run("c", "push", "success", "lint");
    run.run("pr", "pull_request", "2026-12-22T09:00:01Z");
    job.run("d", "pr", "queued", "e2e");
    expect((await commitSummary(db, "o/r", "abc")).state).toBe("pending");
    raw.prepare("UPDATE jobs SET status = 'success' WHERE id = 'd'").run();
    expect(await commitSummary(db, "o/r", "abc")).toEqual({ state: "success", description: "All 3 jobs passed" });
    // A rerun reopens a job row: back to pending.
    raw.prepare("UPDATE jobs SET status = 'queued' WHERE id = 'b'").run();
    expect((await commitSummary(db, "o/r", "abc")).state).toBe("pending");
  });
});

describe("latest real run per job", () => {
  const row = (id: string, name: string, status: string, at: string) => ({ id, name, status, run_created_at: at });
  it("a pass followed by a failure is a failure (latest real run, not best result)", () => {
    const jobs = latestRealJobs([row("a", "unit", "success", "2026-12-22T08:00Z"), row("b", "unit", "failure", "2026-12-22T09:00Z")]);
    expect(summarizeCommitJobs(jobs.map((j) => j.status)).state).toBe("failure");
  });
  it("skipped twins never count: nine real passes read as nine, not eighteen", () => {
    const rows = ["checks", "unit-1", "unit-2", "unit-3", "unit-4", "unit-5", "e2e-1", "e2e-2", "mobile"].flatMap((n) => [
      row(`p-${n}`, n, "success", "2026-12-22T09:00Z"),
      row(`r-${n}`, n, "skipped", "2026-12-22T09:00:01Z"),
    ]);
    expect(summarizeCommitJobs(latestRealJobs(rows).map((j) => j.status))).toEqual({ state: "success", description: "All 9 jobs passed" });
  });
  it("a job whose only real copy has not run keeps the summary pending, even behind a skipped twin", () => {
    const jobs = latestRealJobs([
      row("a", "checks", "success", "2026-12-22T09:00Z"),
      row("b", "mobile", "queued", "2026-12-22T09:00Z"),
      row("c", "mobile", "skipped", "2026-12-22T09:00:01Z"),
    ]);
    expect(summarizeCommitJobs(jobs.map((j) => j.status))).toEqual({ state: "pending", description: "1 of 2 jobs passed, 1 still running" });
  });
});

describe("repostMissingJobStatuses", () => {
  it("re-posts only the terminal job contexts GitHub is missing", async () => {
    const posted: string[] = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/commits/")) {
        return new Response(JSON.stringify({ statuses: [{ context: "flare/checks" }, { context: "flare-actions" }] }), { status: 200 });
      }
      posted.push(String(JSON.parse(String(init?.body)).context));
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const base = { run_id: "r", started_at: null, finished_at: null, log: "", result: "", triage: "", definition: "" };
      const jobs = [
        { ...base, id: "1", name: "checks", status: "success" },
        { ...base, id: "2", name: "mobile", status: "success" },
        { ...base, id: "3", name: "unit (shard=4/5)", status: "running" },
      ] as unknown as JobRow[];
      const out = await repostMissingJobStatuses("t", "o/r", "abc", jobs, fetcher);
      expect(out).toEqual(["flare/mobile"]);
      expect(posted).toEqual(["flare/mobile"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
