import { describe, expect, it } from "vitest";
import { oneRunEnabled, oneRunSkip } from "./onerun";
import type { Db } from "./db";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

function sqliteDb(): { db: Db; addRun: (id: string, sha: string, event: string, status?: string, jobs?: string[]) => void } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT, sha TEXT, event TEXT, status TEXT, created_at TEXT)");
  raw.exec("CREATE TABLE jobs (run_id TEXT, name TEXT)");
  let t = 0;
  const db = {
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          const params = values as (string | number | null)[];
          return {
            first: async <T,>() => (raw.prepare(query).get(...params) as T | undefined) ?? null,
            all: async <T,>() => ({ results: raw.prepare(query).all(...params) as T[] }),
          };
        },
      };
    },
  } as unknown as Db;
  const addRun = (id: string, sha: string, event: string, status = "queued", jobs: string[] = []) => {
    raw.prepare("INSERT INTO runs VALUES (?, 'o/r', ?, ?, ?, ?)").run(id, sha, event, status, `2026-12-22T00:00:0${t++}Z`);
    for (const name of jobs) raw.prepare("INSERT INTO jobs VALUES (?, ?)").run(id, name);
  };
  return { db, addRun };
}

const ON = JSON.stringify(["o/r"]);
const base = { enabledRaw: ON, repo: "o/r", defaultBranch: "main" };

describe("oneRunEnabled", () => {
  it("is per repository, off by default", () => {
    expect(oneRunEnabled(null, "o/r")).toBe(false);
    expect(oneRunEnabled(ON, "o/r")).toBe(true);
    expect(oneRunEnabled(ON, "o/hr-attendance")).toBe(false);
    expect(oneRunEnabled('["*"]', "any/repo")).toBe(true);
    expect(oneRunEnabled("not json", "o/r")).toBe(false);
  });
});

describe("oneRunSkip: exactly one run per commit", () => {
  it("push first, then the PR opens on the same head: PR is skipped", async () => {
    const { db, addRun } = sqliteDb();
    expect(await oneRunSkip(db, { ...base, sha: "a", event: "push", branch: "feat" })).toBeNull();
    addRun("p", "a", "push");
    expect(await oneRunSkip(db, { ...base, sha: "a", event: "pull_request", branch: "feat" })).toEqual({ id: "p", event: "push" });
  });

  it("PR synchronize first, then the push: push is skipped", async () => {
    const { db, addRun } = sqliteDb();
    addRun("pr", "b", "pull_request");
    expect((await oneRunSkip(db, { ...base, sha: "b", event: "push", branch: "feat" }))?.id).toBe("pr");
  });

  it("fork PR: no push run exists, so the PR runs", async () => {
    const { db } = sqliteDb();
    expect(await oneRunSkip(db, { ...base, sha: "c", event: "pull_request", branch: "fork-branch" })).toBeNull();
  });

  it("reopened or retargeted with the same head is skipped; a new head runs", async () => {
    const { db, addRun } = sqliteDb();
    addRun("pr", "d", "pull_request");
    expect(await oneRunSkip(db, { ...base, sha: "d", event: "pull_request", branch: "feat" })).not.toBeNull();
    expect(await oneRunSkip(db, { ...base, sha: "e", event: "pull_request", branch: "feat" })).toBeNull();
  });

  it("stacked PR (head branch is not main) behaves the same", async () => {
    const { db, addRun } = sqliteDb();
    addRun("p", "f", "push");
    expect(await oneRunSkip(db, { ...base, sha: "f", event: "pull_request", branch: "feat-2" })).not.toBeNull();
  });

  it("merge to main (and the default branch) always gets its own push run", async () => {
    const { db, addRun } = sqliteDb();
    addRun("pr", "g", "pull_request");
    expect(await oneRunSkip(db, { ...base, sha: "g", event: "push", branch: "main" })).toBeNull();
    expect(await oneRunSkip(db, { ...base, defaultBranch: "web-ui-rebuild", sha: "g", event: "push", branch: "web-ui-rebuild" })).toBeNull();
    expect(await oneRunSkip(db, { ...base, sha: "g", event: "push", branch: "release/2" })).toBeNull();
  });

  it("a cancelled earlier run does not count", async () => {
    const { db, addRun } = sqliteDb();
    addRun("old", "h", "push", "cancelled");
    expect(await oneRunSkip(db, { ...base, sha: "h", event: "pull_request", branch: "feat" })).toBeNull();
  });

  it("off for repos not listed (hr-attendance, SVIKARR keep both runs)", async () => {
    const { db, addRun } = sqliteDb();
    addRun("p", "i", "push");
    expect(await oneRunSkip(db, { ...base, repo: "o/hr-attendance", sha: "i", event: "pull_request", branch: "feat" })).toBeNull();
  });

  it("a skipped twin run (lost the race) does not count as coverage", async () => {
    const { db, addRun } = sqliteDb();
    addRun("twin", "j", "pull_request", "skipped");
    expect(await oneRunSkip(db, { ...base, sha: "j", event: "push", branch: "feat" })).toBeNull();
  });

  it("race: the earliest live run is reported, so the later twin yields", async () => {
    const { db, addRun } = sqliteDb();
    addRun("first", "k", "push");
    addRun("second", "k", "pull_request");
    expect((await oneRunSkip(db, { ...base, sha: "k", event: "pull_request", branch: "feat" }))?.id).toBe("first");
  });

  it("job-set guard: a run missing jobs this event needs does not cover it", async () => {
    const { db, addRun } = sqliteDb();
    addRun("p", "a", "push", "queued", ["unit", "lint"]);
    const pr = { ...base, sha: "a", event: "pull_request", branch: "feat" };
    expect(await oneRunSkip(db, { ...pr, jobNames: ["unit", "lint", "e2e"] })).toBeNull();
    expect(await oneRunSkip(db, { ...pr, jobNames: ["unit", "lint"] })).toEqual({ id: "p", event: "push" });
    expect(await oneRunSkip(db, { ...pr, jobNames: ["unit"] })).toEqual({ id: "p", event: "push" });
  });
});
