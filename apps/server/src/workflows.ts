// Durable workflows on Node (plan F3): Cloudflare Workflows' contract
// for the forge workflows (ForgePushWorkflow, TrainWorkflow) over SQLite
// and the DbQueue.
//
//   - An instance is a row (params, status, output/error); create() is
//     idempotent per id, like Workflows.
//   - step.do(name, ...) results are persisted by name: a restarted or
//     re-woken instance replays completed steps from the table and only
//     runs what is left (the Workflows durability guarantee).
//   - step.do retries follow the step config (limit, delay, backoff) and
//     a per-attempt timeout; exhausting them errors the instance.
//   - step.sleep persists its wake time and parks the instance: the run
//     ends, and the queue re-delivers it when the sleep is due.
// Bodies are the shared runTrainWorkflow / runForgePushWorkflow, so the
// Worker and the Node host run identical logic.

import { randomUUID } from "node:crypto";
import type { StepBackoff, StepConfigPort, WorkflowLauncher, WorkflowStepPort } from "../../worker/src/workflow-port.ts";
import type { DbQueue, QueueMessage } from "./queue.ts";
import type { SqliteD1 } from "./sqlite.ts";

type Log = (level: string, msg: string, extra?: Record<string, unknown>) => void;
export type WorkflowBody = (payload: unknown, instanceId: string, step: WorkflowStepPort) => Promise<unknown>;

export function ensureWorkflowTables(db: SqliteD1): void {
  db.execSync(`CREATE TABLE IF NOT EXISTS node_wf_instances (
    id TEXT PRIMARY KEY,
    workflow TEXT NOT NULL,
    params TEXT NOT NULL,
    status TEXT NOT NULL,
    output TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.execSync(`CREATE TABLE IF NOT EXISTS node_wf_steps (
    instance_id TEXT NOT NULL,
    name TEXT NOT NULL,
    result TEXT NOT NULL,
    PRIMARY KEY (instance_id, name)
  )`);
}

const UNITS: Record<string, number> = {
  millisecond: 1, second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000,
};

// "10 seconds", "2 minutes", or a number of milliseconds.
export function durationMs(d: string | number): number {
  if (typeof d === "number") return d;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+?)s?\s*$/i.exec(d);
  const unit = m?.[2] ? UNITS[m[2].toLowerCase()] : undefined;
  if (!m || unit === undefined) throw new Error(`invalid duration: ${d}`);
  return Number(m[1]) * unit;
}

export function retryDelayMs(base: number, attempt: number, backoff: StepBackoff = "constant"): number {
  if (backoff === "exponential") return base * 2 ** (attempt - 1);
  if (backoff === "linear") return base * attempt;
  return base;
}

class Sleeping {
  readonly until: number;
  constructor(until: number) {
    this.until = until;
  }
}

export class DurableWorkflows {
  private readonly db: SqliteD1;
  private readonly queue: DbQueue;
  private readonly bodies = new Map<string, WorkflowBody>();
  private readonly log: Log;
  private readonly now: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;

  constructor(
    db: SqliteD1,
    queue: DbQueue,
    log: Log,
    opts: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.db = db;
    this.queue = queue;
    this.log = log;
    this.now = opts.now ?? Date.now;
    this.sleepMs = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    ensureWorkflowTables(db);
  }

  register(name: string, body: WorkflowBody): void {
    this.bodies.set(name, body);
  }

  // The binding the Worker sees (env.TRAIN_WORKFLOW / FORGE_PUSH).
  launcher<P>(name: string): WorkflowLauncher<P> {
    return {
      create: async (options) => {
        const id = options?.id ?? randomUUID();
        const t = this.now();
        const res = await this.db
          .prepare(
            "INSERT INTO node_wf_instances (id, workflow, params, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?) ON CONFLICT(id) DO NOTHING",
          )
          .bind(id, name, JSON.stringify(options?.params ?? null), t, t)
          .run();
        if (res.meta.changes > 0) await this.queue.send({ instanceId: id });
        return { id };
      },
    };
  }

  async status(id: string): Promise<{ status: string; output: unknown; error: string | null } | null> {
    const row = await this.db
      .prepare("SELECT status, output, error FROM node_wf_instances WHERE id = ?")
      .bind(id)
      .first<{ status: string; output: string | null; error: string | null }>();
    return row ? { status: row.status, output: row.output === null ? null : (JSON.parse(row.output) as unknown), error: row.error } : null;
  }

  private stepPort(instanceId: string): WorkflowStepPort {
    const load = async (name: string): Promise<{ hit: boolean; value: unknown }> => {
      const row = await this.db
        .prepare("SELECT result FROM node_wf_steps WHERE instance_id = ? AND name = ?")
        .bind(instanceId, name)
        .first<{ result: string }>();
      return row ? { hit: true, value: JSON.parse(row.result) as unknown } : { hit: false, value: undefined };
    };
    const save = async (name: string, value: unknown): Promise<void> => {
      await this.db
        .prepare("INSERT OR REPLACE INTO node_wf_steps (instance_id, name, result) VALUES (?, ?, ?)")
        .bind(instanceId, name, JSON.stringify(value ?? null))
        .run();
    };
    const runStep = async <T>(name: string, config: StepConfigPort | undefined, fn: () => Promise<T>): Promise<T> => {
      const cached = await load(`do:${name}`);
      if (cached.hit) return cached.value as T;
      const limit = config?.retries?.limit ?? 0;
      const base = config?.retries ? durationMs(config.retries.delay) : 0;
      const timeout = config?.timeout !== undefined ? durationMs(config.timeout) : null;
      for (let attempt = 1; ; attempt++) {
        try {
          const value = timeout === null ? await fn() : await withTimeout(fn(), timeout, name);
          await save(`do:${name}`, value);
          return value;
        } catch (err) {
          if (attempt > limit) throw err;
          this.log("warn", "workflow step retrying", { instanceId, step: name, attempt, error: String(err).slice(0, 200) });
          await this.sleepMs(retryDelayMs(base, attempt, config?.retries?.backoff));
        }
      }
    };
    const port: WorkflowStepPort = {
      do<T>(name: string, a: StepConfigPort | (() => Promise<T>), b?: () => Promise<T>): Promise<T> {
        return typeof a === "function" ? runStep(name, undefined, a) : runStep(name, a, b ?? (() => Promise.reject(new Error("missing step callback"))));
      },
      sleep: async (name: string, duration: number | string): Promise<void> => {
        const key = `sleep:${name}`;
        const hit = await load(key);
        const until = hit.hit ? Number(hit.value) : this.now() + durationMs(duration);
        if (!hit.hit) await save(key, until);
        if (this.now() >= until) return;
        throw new Sleeping(until);
      },
    };
    return port;
  }

  // Run (or resume) one instance to completion, sleep, or error.
  async execute(instanceId: string): Promise<string> {
    const row = await this.db
      .prepare("SELECT workflow, params, status FROM node_wf_instances WHERE id = ?")
      .bind(instanceId)
      .first<{ workflow: string; params: string; status: string }>();
    if (!row || row.status === "complete" || row.status === "errored") return row?.status ?? "missing";
    const body = this.bodies.get(row.workflow);
    if (!body) return this.finish(instanceId, "errored", null, `unknown workflow ${row.workflow}`);
    await this.db.prepare("UPDATE node_wf_instances SET status = 'running', updated_at = ? WHERE id = ?").bind(this.now(), instanceId).run();
    try {
      const output = await body(JSON.parse(row.params) as unknown, instanceId, this.stepPort(instanceId));
      return await this.finish(instanceId, "complete", output, null);
    } catch (err) {
      if (err instanceof Sleeping) {
        await this.db.prepare("UPDATE node_wf_instances SET status = 'sleeping', updated_at = ? WHERE id = ?").bind(this.now(), instanceId).run();
        await this.queue.send({ instanceId }, { delaySeconds: Math.max(1, Math.ceil((err.until - this.now()) / 1000)) });
        return "sleeping";
      }
      this.log("error", "workflow errored", { instanceId, workflow: row.workflow, error: String(err).slice(0, 300) });
      return this.finish(instanceId, "errored", null, String(err).slice(0, 2000));
    }
  }

  private async finish(id: string, status: string, output: unknown, error: string | null): Promise<string> {
    await this.db
      .prepare("UPDATE node_wf_instances SET status = ?, output = ?, error = ?, updated_at = ? WHERE id = ?")
      .bind(status, output === null || output === undefined ? null : JSON.stringify(output), error, this.now(), id)
      .run();
    return status;
  }

  // One queue pass; instances run concurrently within the batch.
  async tick(): Promise<number> {
    return this.queue.consume(async (messages: QueueMessage[]) => {
      await Promise.all(
        messages.map(async (m) => {
          const body = m.body;
          const id = typeof body === "object" && body !== null && "instanceId" in body ? String((body as { instanceId: unknown }).instanceId) : "";
          if (id) await this.execute(id);
          m.ack();
        }),
      );
    }, { leaseMs: 15 * 60_000 });
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, name: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`step ${name} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
