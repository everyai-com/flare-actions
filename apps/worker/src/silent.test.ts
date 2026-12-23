import { describe, expect, it } from "vitest";
import { recoverSilentJobs, RERUN_ID_PREFIX, RERUN_MARKER, silentJobAction } from "./finish";
import { buildNeedsContext, isSupersededJob, type Db } from "./db";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

function sqliteDb() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT, updated_at TEXT, finished_at TEXT, created_at TEXT, started_at TEXT);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT, status TEXT, log TEXT DEFAULT '', created_at TEXT, updated_at TEXT,
      name TEXT, definition TEXT DEFAULT '', result TEXT DEFAULT '', triage TEXT DEFAULT '', labels TEXT DEFAULT '',
      started_at TEXT, finished_at TEXT, priority INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, retained_until TEXT,
      prior_ms INTEGER DEFAULT 0, billed_ms INTEGER DEFAULT 0);
    INSERT INTO runs (id, status, created_at) VALUES ('r', 'running', '2026-12-22T23:00:00Z');`);
  const db = {
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          const p = values as (string | number | null)[];
          return {
            all: async <T,>() => ({ results: raw.prepare(query).all(...p) as T[] }),
            first: async <T,>() => (raw.prepare(query).get(...p) as T | undefined) ?? null,
            run: async () => {
              const r = raw.prepare(query).run(...p);
              return { meta: { changes: Number(r.changes) } };
            },
          };
        },
      };
    },
  } as unknown as Db;
  const add = (id: string, status: string, updated: string, log = "", priority = 0) =>
    raw
      .prepare("INSERT INTO jobs (id, run_id, status, log, created_at, updated_at, name, priority, started_at) VALUES (?, 'r', ?, ?, '2026-12-22T23:00:00Z', ?, 'unit', ?, ?)")
      .run(id, status, log, updated, priority, updated);
  const get = (id: string) => raw.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return { db, raw, add, get };
}

const NOW = "2026-12-23T00:00:00.000Z";
let n = 0;
const opts = { now: () => NOW, newId: () => `new-${++n}` };

describe("recoverSilentJobs", () => {
  it("re-runs a silent job under a fresh id at its own priority and supersedes the old row", async () => {
    const { db, add, get } = sqliteDb();
    add("old", "running", "2026-12-22T23:30:00.000Z", "", 9);
    const out = await recoverSilentJobs(db, opts);
    expect(out.rerun).toHaveLength(1);
    const fresh = get(out.rerun[0].newId);
    expect(fresh?.status).toBe("queued");
    expect(fresh?.priority).toBe(9);
    expect(String(fresh?.log).startsWith(`${RERUN_MARKER}old`)).toBe(true);
    expect(get("old")?.status).toBe("skipped");
  });

  it("leaves jobs with recent progress alone", async () => {
    const { db, add } = sqliteDb();
    add("busy", "running", "2026-12-22T23:50:00.000Z");
    expect((await recoverSilentJobs(db, opts)).rerun).toHaveLength(0);
  });

  it("re-runs at most once: a silent re-run copy is marked error, not copied again", async () => {
    const { db, add, get } = sqliteDb();
    add("copy", "running", "2026-12-22T23:30:00.000Z", `${RERUN_MARKER}old (no progress)\n`);
    const out = await recoverSilentJobs(db, opts);
    expect(out.rerun).toHaveLength(0);
    expect(out.gaveUp).toEqual([{ jobId: "copy", runId: "r" }]);
    expect(get("copy")?.status).toBe("error");
    expect(silentJobAction({ id: "j", log: "[seat] claimed" })).toBe("rerun");
  });

  it("the cap survives an executor overwriting the copy's log", async () => {
    const { db, add, get } = sqliteDb();
    add("old", "running", "2026-12-22T23:30:00.000Z");
    const first = await recoverSilentJobs(db, opts);
    const copyId = first.rerun[0].newId;
    expect(copyId.startsWith(RERUN_ID_PREFIX)).toBe(true);
    // The seat claims it, overwrites the log on a progress report, then hangs.
    await db.prepare("UPDATE jobs SET status = 'running', log = 'step 1 output', updated_at = ? WHERE id = ?").bind("2026-12-22T23:31:00.000Z", copyId).run();
    const second = await recoverSilentJobs(db, opts);
    expect(second.rerun).toHaveLength(0);
    expect(second.gaveUp).toEqual([{ jobId: copyId, runId: "r" }]);
    expect(get(copyId)?.status).toBe("error");
  });

  it("dependents read the re-run, not the superseded row", async () => {
    const { db, add, get } = sqliteDb();
    add("old", "running", "2026-12-22T23:30:00.000Z");
    await recoverSilentJobs(db, opts);
    const old = get("old") as { status: string; result: string };
    expect(isSupersededJob(old)).toBe(true);
    const rows = [old, { status: "success", result: "" }].filter((r) => !isSupersededJob(r));
    expect(buildNeedsContext(rows.map((r) => ({ base: "unit", status: r.status, result: r.result })), ["unit"]).needs.unit?.result).toBe("success");
  });

  it("a result that lands meanwhile wins: no copy is left behind", async () => {
    const { db, raw, add, get } = sqliteDb();
    add("racy", "running", "2026-12-22T23:30:00.000Z");
    // Simulate the executor finishing between the scan and the writes.
    const realPrepare = db.prepare.bind(db);
    let finished = false;
    (db as { prepare: typeof db.prepare }).prepare = (q: string) => {
      if (!finished && q.startsWith("UPDATE jobs SET status = 'skipped'")) {
        finished = true;
        raw.prepare("UPDATE jobs SET status = 'success', updated_at = ? WHERE id = 'racy'").run(NOW);
      }
      return realPrepare(q);
    };
    const out = await recoverSilentJobs(db, opts);
    expect(out.rerun).toHaveLength(0);
    expect(get("racy")?.status).toBe("success");
    expect(raw.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 1 });
  });

  it("onlyId recovers that one job at once, whatever its last progress", async () => {
    const { db, add, get } = sqliteDb();
    add("fresh", "running", "2026-12-22T23:59:30.000Z");
    add("other", "running", "2026-12-22T23:00:00.000Z");
    const out = await recoverSilentJobs(db, { ...opts, onlyId: "fresh" });
    expect(out.rerun.map((r) => r.oldId)).toEqual(["fresh"]);
    expect(get("other")?.status).toBe("running");
  });
});
