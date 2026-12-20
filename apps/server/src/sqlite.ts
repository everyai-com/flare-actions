// D1-compatible database on node:sqlite (plan task 7). Implements the
// D1 surface the worker uses — prepare/bind/first/all/run/raw, batch,
// exec — over a synchronous SQLite handle, so every module that codes
// against `SqlDatabase` (platform.ts) runs unchanged off Cloudflare.
// Same SQL dialect as D1 (D1 *is* SQLite), so migrations apply as-is.
// node:sqlite ships with Node >= 22.13 — no native build step.

import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface D1Meta {
  changes: number;
  last_row_id: number;
  duration: number;
  rows_read: number;
  rows_written: number;
}

export interface D1Result<T> {
  results: T[];
  success: true;
  meta: D1Meta;
}

// D1 binding rules: booleans become 0/1, undefined is an error (D1
// throws D1_TYPE_ERROR), ArrayBuffers become blobs.
function toSqlite(value: unknown, index: number): SQLInputValue {
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string" || typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value === undefined) throw new TypeError(`D1_TYPE_ERROR: undefined bound at position ${index + 1}`);
  throw new TypeError(`D1_TYPE_ERROR: unsupported type ${typeof value} at position ${index + 1}`);
}

function meta(changes: number | bigint, lastRowId: number | bigint, started: number, rowsRead: number): D1Meta {
  const c = Number(changes);
  return { changes: c, last_row_id: Number(lastRowId), duration: Date.now() - started, rows_read: rowsRead, rows_written: c };
}

export class SqlitePreparedStatement {
  private readonly db: SqliteD1;
  private readonly sql: string;
  private readonly params: SQLInputValue[];

  constructor(db: SqliteD1, sql: string, params: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): SqlitePreparedStatement {
    return new SqlitePreparedStatement(this.db, this.sql, values.map(toSqlite));
  }

  private stmt(): StatementSync {
    return this.db.statement(this.sql);
  }

  // Sync core, shared by the async API and batch().
  runSync<T>(): D1Result<T> {
    const started = Date.now();
    const stmt = this.stmt();
    if (stmt.columns().length > 0) {
      // Statement returns rows (SELECT, or a write with RETURNING).
      const before = this.db.totalChanges();
      const rows = stmt.all(...this.params) as T[];
      const changes = this.db.totalChanges() - before;
      return { results: rows, success: true, meta: meta(changes, 0, started, rows.length) };
    }
    const r = stmt.run(...this.params);
    return { results: [], success: true, meta: meta(r.changes, r.lastInsertRowid, started, 0) };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.runSync<T>();
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.runSync<T>();
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.runSync<Record<string, unknown>>().results[0];
    if (!row) return null;
    if (column === undefined) return row as T;
    if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: ${column}`);
    return row[column] as T;
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const stmt = this.stmt();
    const rows = stmt.all(...this.params) as Record<string, unknown>[];
    const out = rows.map((r) => Object.values(r)) as T[];
    if (options?.columnNames) out.unshift(stmt.columns().map((c) => c.name) as T);
    return out;
  }
}

export class SqliteD1 {
  private readonly handle: DatabaseSync;
  // Per-instance prepared-statement cache (SQL text → compiled stmt).
  private readonly cache = new Map<string, StatementSync>();

  constructor(path: string) {
    this.handle = new DatabaseSync(path);
    // WAL for concurrent readers + Litestream; D1 does not enforce FKs
    // unless asked, and the code deletes children explicitly — match it.
    if (path !== ":memory:") this.handle.exec("PRAGMA journal_mode = WAL");
    this.handle.exec("PRAGMA busy_timeout = 5000");
    this.handle.exec("PRAGMA foreign_keys = OFF");
  }

  statement(sql: string): StatementSync {
    let stmt = this.cache.get(sql);
    if (!stmt) {
      stmt = this.handle.prepare(sql);
      if (this.cache.size > 500) this.cache.clear();
      this.cache.set(sql, stmt);
    }
    return stmt;
  }

  totalChanges(): number {
    const row = this.handle.prepare("SELECT total_changes() AS n").get() as { n: number | bigint };
    return Number(row.n);
  }

  prepare(sql: string): SqlitePreparedStatement {
    return new SqlitePreparedStatement(this, sql);
  }

  // D1 batch: all statements in one transaction, rolled back on error.
  async batch<T = Record<string, unknown>>(statements: SqlitePreparedStatement[]): Promise<D1Result<T>[]> {
    this.handle.exec("BEGIN");
    try {
      const out = statements.map((s) => s.runSync<T>());
      this.handle.exec("COMMIT");
      return out;
    } catch (err) {
      this.handle.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const started = Date.now();
    this.handle.exec(sql);
    return { count: sql.split(";").filter((s) => s.trim()).length, duration: Date.now() - started };
  }

  execSync(sql: string): void {
    this.handle.exec(sql);
  }

  close(): void {
    this.cache.clear();
    this.handle.close();
  }
}

// Apply apps/worker/migrations/*.sql in order, tracked in the same
// `d1_migrations` table wrangler uses, so a D1 export restored here
// keeps its migration history. Returns the names applied this call.
export function applyMigrations(db: SqliteD1, dir: string): string[] {
  db.statement(
    "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)",
  ).run();
  const done = new Set((db.statement("SELECT name FROM d1_migrations").all() as { name: string }[]).map((r) => r.name));
  const applied: string[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(name)) continue;
    const sql = readFileSync(join(dir, name), "utf8");
    db.execSync("BEGIN");
    try {
      for (const part of splitSql(sql)) db.statement(part).run();
      db.statement("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
      db.execSync("COMMIT");
    } catch (err) {
      db.execSync("ROLLBACK");
      throw new Error(`migration ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    applied.push(name);
  }
  return applied;
}

// Split a migration file into statements: drops `--` comments, splits on
// `;` at line ends, keeping CREATE TRIGGER ... END; bodies whole.
export function splitSql(sql: string): string[] {
  const lines = sql.split("\n").filter((l) => !l.trim().startsWith("--"));
  const out: string[] = [];
  let buf = "";
  let inTrigger = false;
  for (const line of lines) {
    buf += line + "\n";
    if (/CREATE\s+TRIGGER/i.test(line)) inTrigger = true;
    const ends = line.trim().endsWith(";");
    if (ends && (!inTrigger || /^END;$/i.test(line.trim()))) {
      if (buf.trim()) out.push(buf.trim());
      buf = "";
      inTrigger = false;
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}
