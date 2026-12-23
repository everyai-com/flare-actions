import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { getSetting, setSetting, type Db } from "./db";

function sqliteDb(): { db: Db; raw: InstanceType<typeof DatabaseSync>; reads: () => number } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
  let n = 0;
  const db = {
    prepare(sql: string) {
      const stmt = raw.prepare(sql);
      let vals: unknown[] = [];
      const api = {
        bind: (...v: unknown[]) => ((vals = v), api),
        first: async () => {
          n += 1;
          return (stmt.get(...(vals as never[])) as unknown) ?? null;
        },
        run: async () => ({ meta: { changes: Number(stmt.run(...(vals as never[])).changes) } }),
        all: async () => ({ results: stmt.all(...(vals as never[])) }),
      };
      return api;
    },
  } as unknown as Db;
  return { db, raw, reads: () => n };
}

describe("getSetting isolate cache", () => {
  it("caches hot fleet keys, sees its own writes at once", async () => {
    const { db, raw, reads } = sqliteDb();
    raw.prepare("INSERT INTO app_settings VALUES ('fair_share_per_repo', '4', '')").run();
    expect(await getSetting(db, "fair_share_per_repo")).toBe("4");
    expect(await getSetting(db, "fair_share_per_repo")).toBe("4");
    expect(reads()).toBe(1);
    await setSetting(db, "fair_share_per_repo", "6");
    expect(await getSetting(db, "fair_share_per_repo")).toBe("6");
  });

  it("never caches auth or one-time-token keys", async () => {
    const { db, raw, reads } = sqliteDb();
    raw.prepare("INSERT INTO app_settings VALUES ('invite:abc', 'x', '')").run();
    expect(await getSetting(db, "invite:abc")).toBe("x");
    raw.prepare("DELETE FROM app_settings WHERE key = 'invite:abc'").run();
    expect(await getSetting(db, "invite:abc")).toBeNull();
    expect(reads()).toBe(2);
  });
});
