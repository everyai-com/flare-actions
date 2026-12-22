import { describe, expect, it } from "vitest";
import { cancelSupersededBranchRuns, isProtectedBranch, type Db } from "./db";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

function sqliteDb(): { db: Db; raw: InstanceType<typeof DatabaseSync> } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT, sha TEXT, branch TEXT, event TEXT, status TEXT, created_at TEXT, updated_at TEXT, finished_at TEXT);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT, status TEXT, updated_at TEXT, finished_at TEXT, started_at TEXT, name TEXT, created_at TEXT, billed_ms INTEGER DEFAULT 0, priority INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0);`);
  const db = {
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          const params = values as (string | number | null)[];
          return {
            all: async <T,>() => ({ results: raw.prepare(query).all(...params) as T[] }),
            first: async <T,>() => (raw.prepare(query).get(...params) as T | undefined) ?? null,
            run: async () => {
              const info = raw.prepare(query).run(...params) as { changes?: unknown };
              return { meta: { changes: typeof info.changes === "number" ? info.changes : 0 } };
            },
          };
        },
      };
    },
    batch: async (stmts: { run(): Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as Db;
  return { db, raw };
}

function seed(raw: InstanceType<typeof DatabaseSync>) {
  const run = raw.prepare("INSERT INTO runs (id, repo, sha, branch, event, status, created_at) VALUES (?, 'o/r', ?, ?, ?, 'running', ?)");
  const job = raw.prepare("INSERT INTO jobs (id, run_id, status, name, created_at) VALUES (?, ?, ?, 'j', '2026-12-22T00:00:00Z')");
  run.run("old", "sha-old", "feat", "push", "2026-12-22T01:00:00Z");
  job.run("old-q", "old", "queued");
  job.run("old-b", "old", "blocked");
  job.run("old-r", "old", "running");
  run.run("same-pr", "sha-new", "feat", "pull_request", "2026-12-22T02:00:00Z");
  job.run("same-q", "same-pr", "queued");
  run.run("main-old", "m1", "main", "push", "2026-12-22T01:00:00Z");
  job.run("main-q", "main-old", "queued");
}

describe("isProtectedBranch", () => {
  it("protects default, main, master and release branches", () => {
    expect(isProtectedBranch("main")).toBe(true);
    expect(isProtectedBranch("release/2.1")).toBe(true);
    expect(isProtectedBranch("web-ui-rebuild", "web-ui-rebuild")).toBe(true);
    expect(isProtectedBranch("agent/x", "web-ui-rebuild")).toBe(false);
  });
});

describe("cancelSupersededBranchRuns", () => {
  it("cancels only waiting jobs of other commits on the branch", async () => {
    const { db, raw } = sqliteDb();
    seed(raw);
    const out = await cancelSupersededBranchRuns(db, "o/r", "feat", "sha-new", "new-push");
    expect(out.sort()).toEqual(["old-b", "old-q"]);
    const status = (id: string) => (raw.prepare("SELECT status FROM jobs WHERE id = ?").get(id) as { status: string }).status;
    expect(status("old-r")).toBe("running"); // running jobs finish
    expect(status("same-q")).toBe("queued"); // same commit's PR run kept
  });

  it("never touches main or the default branch", async () => {
    const { db } = sqliteDb();
    expect(await cancelSupersededBranchRuns(db, "o/r", "main", "m2", "x")).toEqual([]);
    expect(await cancelSupersededBranchRuns(db, "o/r", "web-ui-rebuild", "m2", "x", { defaultBranch: "web-ui-rebuild" })).toEqual([]);
  });
});
