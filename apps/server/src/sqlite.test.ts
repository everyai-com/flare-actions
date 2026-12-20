import { afterAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SqliteD1, applyMigrations, splitSql } from "./sqlite.ts";
import type { SqlDatabase } from "../../worker/src/platform.ts";
import { ensureSchema } from "../../worker/src/schema.ts";
import {
  claimNextJob,
  claimWebhookDelivery,
  createJob,
  createRun,
  getRun,
  updateRunningJob,
} from "../../worker/src/db.ts";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "worker", "migrations");

describe("SqliteD1", () => {
  const db = new SqliteD1(":memory:");
  afterAll(() => db.close());
  // Compile-time: the adapter satisfies the worker's database port.
  const port: SqlDatabase = db;

  it("applies every tracked migration once, then ensureSchema on top", async () => {
    const first = applyMigrations(db, MIGRATIONS);
    expect(first.length).toBeGreaterThan(40);
    expect(applyMigrations(db, MIGRATIONS)).toEqual([]);
    await ensureSchema(port);
  });

  it("runs the real dispatch → claim → finish path", async () => {
    await createRun(port, { id: "r1", repo: "o/r", sha: "abc", event: "push", installationId: null });
    await createJob(port, "j1", "r1", { name: "test", labels: "" });
    expect((await getRun(port, "r1"))?.repo).toBe("o/r");
    const claimed = await claimNextJob(port, ["linux"]);
    expect(claimed?.id).toBe("j1");
    expect(await claimNextJob(port, ["linux"])).toBeNull();
    expect(await updateRunningJob(port, "j1", { status: "success", log: "ok" })).toBe(true);
    // Superseded callbacks are dropped (row no longer running).
    expect(await updateRunningJob(port, "j1", { status: "failure" })).toBe(false);
  });

  it("reports meta.changes like D1 (idempotent webhook claims)", async () => {
    expect(await claimWebhookDelivery(port, "d1")).toBe(true);
    expect(await claimWebhookDelivery(port, "d1")).toBe(false);
  });

  it("matches D1 binding and first(column) semantics", async () => {
    await db.exec("CREATE TABLE t (k TEXT PRIMARY KEY, b INTEGER)");
    await db.prepare("INSERT INTO t VALUES (?, ?)").bind("a", true).run();
    expect(await db.prepare("SELECT b FROM t WHERE k = ?").bind("a").first("b")).toBe(1);
    expect(await db.prepare("SELECT b FROM t WHERE k = ?").bind("zz").first()).toBeNull();
    expect(() => db.prepare("SELECT 1").bind(undefined)).toThrow(/D1_TYPE_ERROR/);
    const ret = await db.prepare("DELETE FROM t WHERE k = ? RETURNING k").bind("a").all();
    expect(ret.results).toEqual([{ k: "a" }]);
    expect(ret.meta.changes).toBe(1);
  });

  it("batch is all-or-nothing", async () => {
    await expect(
      db.batch([db.prepare("INSERT INTO t VALUES ('x', 1)"), db.prepare("INSERT INTO t VALUES ('x', 2)")]),
    ).rejects.toThrow();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM t").first("n")).toBe(0);
  });

  it("splits migration files on statement ends", () => {
    expect(splitSql("-- c\nCREATE TABLE a (x);\nCREATE INDEX i ON a(x);\n")).toHaveLength(2);
  });
});
