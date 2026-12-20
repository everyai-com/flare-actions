// DB-backed queue, cron leader lease and per-key lock for the Node host
// (plan task 9). Replaces Cloudflare Queues (+ DLQ), the cron trigger's
// at-most-one-invocation guarantee, and Durable Object single-threading.
//
// Queue semantics match the Worker's wrangler config: batches of up to
// 10, at-least-once delivery, `delaySeconds` honoured, a message retried
// past `maxRetries` (CF default 3) moves to the dead-letter table with
// its last error. Tables live beside the app schema but are Node-only,
// so they are created here, not in apps/worker/migrations.

import { randomUUID } from "node:crypto";
import type { LockManager, RunQueue } from "../../worker/src/platform.ts";
import type { SqliteD1 } from "./sqlite.ts";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS node_queue (
    id TEXT PRIMARY KEY,
    queue TEXT NOT NULL,
    body TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    visible_at INTEGER NOT NULL,
    lease_until INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_node_queue_ready ON node_queue(queue, visible_at)`,
  `CREATE TABLE IF NOT EXISTS node_queue_dlq (
    id TEXT PRIMARY KEY,
    queue TEXT NOT NULL,
    body TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    failed_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS node_leases (
    name TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
];

export function ensureNodeTables(db: SqliteD1): void {
  for (const sql of SCHEMA) db.execSync(sql);
}

export interface QueueMessage<T = unknown> {
  id: string;
  body: T;
  attempts: number;
  timestamp: Date;
  ack(): void;
  retry(opts?: { delaySeconds?: number }): void;
}

export class DbQueue implements RunQueue {
  readonly name: string;
  private readonly db: SqliteD1;
  private readonly now: () => number;

  constructor(db: SqliteD1, name: string, now: () => number = Date.now) {
    this.db = db;
    this.name = name;
    this.now = now;
  }

  async send(body: unknown, opts?: { delaySeconds?: number }): Promise<void> {
    const t = this.now();
    await this.db
      .prepare("INSERT INTO node_queue (id, queue, body, attempts, visible_at, created_at) VALUES (?, ?, ?, 0, ?, ?)")
      .bind(randomUUID(), this.name, JSON.stringify(body), t + (opts?.delaySeconds ?? 0) * 1000, t)
      .run();
  }

  // Lease up to `max` visible messages (hidden for `leaseMs` so a crashed
  // consumer's batch reappears), hand them to `handler`, then settle each:
  // ack deletes; retry or an unsettled message after a throw bumps
  // attempts and re-delays, or dead-letters past maxRetries.
  async consume(
    handler: (batch: QueueMessage[]) => Promise<void>,
    opts: { max?: number; leaseMs?: number; maxRetries?: number; retryDelaySeconds?: number } = {},
  ): Promise<number> {
    const max = opts.max ?? 10;
    const leaseMs = opts.leaseMs ?? 60_000;
    const maxRetries = opts.maxRetries ?? 3;
    const t = this.now();
    const leased = await this.db
      .prepare(
        `UPDATE node_queue SET visible_at = ?, attempts = attempts + 1
         WHERE id IN (SELECT id FROM node_queue WHERE queue = ? AND visible_at <= ? ORDER BY visible_at, created_at LIMIT ?)
         RETURNING id, body, attempts, created_at`,
      )
      .bind(t + leaseMs, this.name, t, max)
      .all<{ id: string; body: string; attempts: number; created_at: number }>();
    if (leased.results.length === 0) return 0;

    const outcome = new Map<string, { kind: "ack" } | { kind: "retry"; delay: number }>();
    const messages: QueueMessage[] = leased.results.map((row) => ({
      id: row.id,
      body: JSON.parse(row.body) as unknown,
      attempts: row.attempts,
      timestamp: new Date(row.created_at),
      ack: () => void outcome.set(row.id, { kind: "ack" }),
      retry: (o) => void outcome.set(row.id, { kind: "retry", delay: o?.delaySeconds ?? opts.retryDelaySeconds ?? 0 }),
    }));
    let error = "";
    try {
      await handler(messages);
    } catch (err) {
      error = String(err);
    }
    for (const row of leased.results) {
      // CF semantics: a throw retries every message not explicitly acked;
      // a clean return acks the rest implicitly.
      const o = outcome.get(row.id) ?? (error ? { kind: "retry" as const, delay: opts.retryDelaySeconds ?? 0 } : { kind: "ack" as const });
      if (o.kind === "ack") {
        await this.db.prepare("DELETE FROM node_queue WHERE id = ?").bind(row.id).run();
      } else if (row.attempts > maxRetries) {
        await this.db.batch([
          this.db
            .prepare("INSERT INTO node_queue_dlq (id, queue, body, attempts, error, failed_at) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(row.id, this.name, row.body, row.attempts, error || "retried", this.now()),
          this.db.prepare("DELETE FROM node_queue WHERE id = ?").bind(row.id),
        ]);
      } else {
        await this.db.prepare("UPDATE node_queue SET visible_at = ? WHERE id = ?").bind(this.now() + o.delay * 1000, row.id).run();
      }
    }
    return leased.results.length;
  }

  async depth(): Promise<{ ready: number; dead: number }> {
    const ready = await this.db.prepare("SELECT COUNT(*) AS n FROM node_queue WHERE queue = ?").bind(this.name).first<number>("n");
    const dead = await this.db.prepare("SELECT COUNT(*) AS n FROM node_queue_dlq WHERE queue = ?").bind(this.name).first<number>("n");
    return { ready: ready ?? 0, dead: dead ?? 0 };
  }
}

// Leader lease: only the holder of `name` runs the cron tick, so two
// server processes against one database never double-fire schedules.
// Acquire = insert, or take over an expired lease, or renew our own.
export async function acquireLease(db: SqliteD1, name: string, holder: string, ttlMs: number, now = Date.now()): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO node_leases (name, holder, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
       WHERE node_leases.holder = excluded.holder OR node_leases.expires_at <= ?`,
    )
    .bind(name, holder, now + ttlMs, now)
    .run();
  return res.meta.changes > 0;
}

// In-process per-key mutex (the LockManager port): calls with the same
// key run one at a time in arrival order; other keys run concurrently.
// Replaces Durable Object per-repo serialization on a single process.
export class KeyedMutex implements LockManager {
  private readonly tails = new Map<string, Promise<void>>();

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  held(): number {
    return this.tails.size;
  }
}
