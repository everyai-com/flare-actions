// Self-hosted Flare control plane on Node (plan task 10). Serves the
// existing Worker fetch handler unchanged over node:http, with the
// platform ports (apps/worker/src/platform.ts) backed by Node:
//   DB          → SqliteD1 (node:sqlite, migrations applied at boot)
//   RUN_QUEUE   → DbQueue (node_queue table + DLQ), drained every 2s
//                 into the Worker's queue() handler
//   CACHE       → FsBlobStore under FLARE_BLOB_DIR (cache, artifacts,
//                 sources, test reports)
//   cron        → minute tick calling the Worker's scheduled(), run
//                 only by the holder of the `cron` lease (multi-process safe)
//   EMAIL       → SMTP (SMTP_HOST/PORT/USER/PASS) when SMTP_HOST is set,
//                 else unset (notifications skip, as without the binding)
//   ANALYTICS   → node_analytics table (90-day prune)
//   SEAT_QUEUE  → DbQueue drained by SeatPool: one Docker container per
//                 job via runSeatJob (FLARE_SEAT_IMAGE, FLARE_SEATS)
// AI stays off: the Worker passes no inference binding since Workers AI
// was removed, and triage/heal skip. Durable Objects, Workflows and
// Artifacts (forge) are unset — deferred.
//
// Config via env (systemd EnvironmentFile): PORT, FLARE_DB_PATH,
// PUBLIC_URL, plus the usual Worker secrets (SECRETS_KEY required).

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import worker from "../../worker/src/index.ts";
import type { WorkerEnv } from "../../worker/src/env.ts";
import type { SeatQueue } from "../../worker/src/platform.ts";
import { SqliteD1, applyMigrations } from "./sqlite.ts";
import { FsBlobStore } from "./blobs.ts";
import { DbQueue, acquireLease, ensureNodeTables } from "./queue.ts";
import { smtpConfigFromEnv, smtpMailer } from "./mail.ts";
import { SqliteAnalytics, ensureAnalyticsTable } from "./analytics.ts";
import { SeatPool, seatPoolConfigFromEnv } from "./seats.ts";
import { ForgeRuntime, UPGRADE_TICKET_HEADER } from "./forge.ts";
import { GitArtifacts } from "./git-artifacts.ts";
import { handleGitRequest, isGitRequest } from "./git-http.ts";
import { DurableWorkflows } from "./workflows.ts";
import { runTrainWorkflow } from "../../worker/src/train-workflow.ts";
import { runForgePushWorkflow } from "../../worker/src/forge-push-workflow.ts";
import { WebSocketServer } from "ws";
import { randomUUID } from "node:crypto";

export interface ServerConfig {
  port: number;
  dbPath: string;
  blobDir: string;
  // Forge coordinator object files (one SQLite file per repo).
  forgeDir?: string;
  // Bare git repos for the Artifacts namespace (forge, tournaments).
  gitDir?: string;
  migrationsDir: string;
  publicUrl: string | undefined;
  secrets: Record<string, string | undefined>;
  cron: boolean;
}

const SECRET_KEYS = [
  "GITHUB_WEBHOOK_SECRET", "RUNNER_TOKEN", "ADMIN_TOKEN", "GITHUB_APP_ID", "GITHUB_PRIVATE_KEY",
  "NOTIFY_FROM_EMAIL", "SECRETS_KEY", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "FLARE_CLOUD",
];

function log(level: string, msg: string, extra?: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, msg, component: "server", ...extra }));
}

class BackgroundTasks {
  private readonly pending = new Set<Promise<unknown>>();
  waitUntil(promise: Promise<unknown>): void {
    const p = promise.catch((err: unknown) => log("warn", "background task failed", { error: String(err) }));
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }
}

// The Worker only calls ctx.waitUntil (passThroughOnException is banned
// by convention; tracing/exports/abort are unused). The cast narrows the
// workerd-only members away in one place.
function nodeContext(tasks: BackgroundTasks): ExecutionContext {
  const ctx = {
    waitUntil: (p: Promise<unknown>) => tasks.waitUntil(p),
    passThroughOnException: () => undefined,
    props: {},
    exports: {},
    abort: () => undefined,
  };
  return ctx as ExecutionContext;
}

// Build the Worker env from Node adapters. The object literal is checked
// against the subset of WorkerEnv the Node host provides; the rest of the
// bindings are optional at runtime (the worker guards each one).
export function buildEnv(cfg: ServerConfig, db: SqliteD1, runQueue: DbQueue, analytics: SqliteAnalytics, seatQueue: SeatQueue, forge: ForgeRuntime, artifacts: GitArtifacts, workflows: DurableWorkflows): WorkerEnv {
  const smtp = smtpConfigFromEnv(cfg.secrets);
  const env: Partial<WorkerEnv> & Record<string, unknown> = {
    DB: db,
    RUN_QUEUE: runQueue,
    SEAT_QUEUE: seatQueue,
    COORDINATOR: forge.coordinatorNamespace(),
    ARTIFACTS: artifacts,
    ARTIFACTS_NAMESPACE: artifacts.namespace,
    ARTIFACTS_REMOTE_BASE: artifacts.remoteBase,
    TRAIN_WORKFLOW: workflows.launcher<{ repo: string }>("flare-forge-train"),
    FORGE_PUSH: workflows.launcher<unknown>("flare-forge-push"),
    FORGE_FEED: forge.feedNamespace(),
    CACHE: new FsBlobStore(cfg.blobDir),
    ANALYTICS: analytics,
    ...(smtp ? { EMAIL: smtpMailer(smtp) } : {}),
    ENVIRONMENT: "production",
  };
  for (const key of SECRET_KEYS) {
    const value = cfg.secrets[key];
    if (value) env[key] = value;
  }
  // Unset bindings are optional at runtime (the worker guards each);
  // this is the one place the Node host narrows WorkerEnv.
  return env as WorkerEnv;
}

// Incoming body → web ReadableStream (pull-based, so backpressure holds
// for large cache/artifact uploads; nothing is buffered whole).
function nodeToWebStream(req: IncomingMessage): ReadableStream<Uint8Array> {
  const it = req[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = (await it.next()) as { done?: boolean; value: Buffer };
      if (done) controller.close();
      else controller.enqueue(new Uint8Array(value));
    },
    async cancel() {
      await it.return?.();
    },
  });
}

function toRequest(req: IncomingMessage, publicUrl: string | undefined): Request {
  const host = req.headers.host ?? "localhost";
  const proto = (req.headers["x-forwarded-proto"] as string | undefined) ?? "http";
  const base = publicUrl ?? `${proto}://${host}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else if (v !== undefined) headers.set(k, v);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url ?? "/", base), {
    method: req.method,
    headers,
    body: hasBody ? nodeToWebStream(req) : undefined,
    // Required by undici for streamed request bodies.
    duplex: "half",
  } as RequestInit);
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((v, k) => {
    if (k === "set-cookie") return;
    headers[k] = v;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) return void res.end();
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!res.write(value)) await new Promise<void>((r) => res.once("drain", () => r()));
  }
  res.end();
}

export function startServer(cfg: ServerConfig): { close(): Promise<void>; port(): number } {
  const db = new SqliteD1(cfg.dbPath);
  const applied = applyMigrations(db, cfg.migrationsDir);
  if (applied.length) log("info", "migrations applied", { count: applied.length });
  ensureNodeTables(db);
  const runQueue = new DbQueue(db, "flare-actions-runs");
  ensureAnalyticsTable(db);
  const analytics = new SqliteAnalytics(db);
  // Seats (FLARE_SEAT_IMAGE + FLARE_SEATS): wakes land in a DbQueue the
  // pool drains. Seats off = a no-op sender, so wakeSeat() stays quiet
  // and BYO runners pick the jobs up from the claim path instead.
  const seatCfg = seatPoolConfigFromEnv(cfg.secrets);
  const seatQueue = seatCfg ? new DbQueue(db, "flare-actions-seats") : null;
  const tasks = new BackgroundTasks();
  let envRef: WorkerEnv | null = null;
  const forge = new ForgeRuntime(
    cfg.forgeDir ?? (cfg.dbPath === ":memory:" ? mkdtempSync(join(tmpdir(), "flare-forge-")) : join(dirname(cfg.dbPath), "forge")),
    () => {
      if (!envRef) throw new Error("forge runtime used before env was built");
      return envRef;
    },
    log,
    (p) => tasks.waitUntil(p),
  );
  const stateDir = cfg.dbPath === ":memory:" ? mkdtempSync(join(tmpdir(), "flare-state-")) : dirname(cfg.dbPath);
  const artifacts = new GitArtifacts({
    root: cfg.gitDir ?? join(stateDir, "git"),
    db,
    remoteBase: cfg.publicUrl ?? `http://127.0.0.1:${cfg.port}`,
    namespace: cfg.secrets.ARTIFACTS_NAMESPACE || "flare",
  });
  const workflowQueue = new DbQueue(db, "flare-workflows");
  const workflows = new DurableWorkflows(db, workflowQueue, log);
  const env = buildEnv(cfg, db, runQueue, analytics, seatQueue ?? { send: async () => undefined }, forge, artifacts, workflows);
  workflows.register("flare-forge-train", (payload, _id, step) => {
    const repo = typeof payload === "object" && payload !== null && "repo" in payload ? String((payload as { repo: unknown }).repo) : "";
    return runTrainWorkflow(env, { repo }, step);
  });
  workflows.register("flare-forge-push", (payload, id, step) => runForgePushWorkflow(env, payload, id, step));
  let wfTicking = false;
  const wfTimer = setInterval(() => {
    if (wfTicking) return;
    wfTicking = true;
    workflows
      .tick()
      .catch((err: unknown) => log("error", "workflow drain failed", { error: String(err) }))
      .finally(() => (wfTicking = false));
  }, 2_000);
  envRef = env;
  void forge.boot().then(
    (armed) => armed && log("info", "forge alarms re-armed", { armed }),
    (err: unknown) => log("error", "forge boot failed", { error: String(err) }),
  );
  const pool = seatCfg && seatQueue ? new SeatPool(seatCfg, env, seatQueue, log) : null;
  if (seatCfg) log("info", "seats enabled", { image: seatCfg.image, slots: seatCfg.slots, runtime: seatCfg.runtime ?? "runc" });
  let seatTicking = false;
  const seatTimer = pool
    ? setInterval(() => {
        if (seatTicking) return;
        seatTicking = true;
        pool
          .tick()
          .catch((err: unknown) => log("error", "seat drain failed", { error: String(err) }))
          .finally(() => (seatTicking = false));
      }, 2_000)
    : null;
  const pruner = setInterval(() => {
    try {
      analytics.prune();
    } catch (err) {
      log("warn", "analytics prune failed", { error: String(err) });
    }
  }, 3_600_000);
  const ctx = nodeContext(tasks);

  const server = createServer((req, res) => {
    if (isGitRequest(req.url)) {
      // Pushes surface as Artifacts push events on the run queue, where
      // the Worker's queue() dispatches flare.yml (same as Cloudflare).
      handleGitRequest(req, res, artifacts, async (event) => {
        // Same two targets as the Cloudflare event subscription: the run
        // queue (flare.yml dispatch) and the forge push workflow.
        await runQueue.send(event);
        await env.FORGE_PUSH?.create({ params: event });
      }).catch((err: unknown) => {
        log("error", "git request failed", { error: String(err) });
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
      return;
    }
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    const handle = async (): Promise<void> => {
      const response = await worker.fetch(toRequest(req, cfg.publicUrl), env, ctx);
      await send(res, response);
    };
    handle().catch((err: unknown) => {
      log("error", "request failed", { error: String(err), url: req.url });
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal error" }));
    });
  });
  // WebSocket upgrades (forge live feed): the Worker authenticates and
  // routes as usual; the feed answers a one-time ticket header, which
  // is redeemed here against the raw socket. Anything else is refused.
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const refuse = (status: number): void => {
      socket.end(`HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : "Bad Request"}\r\nConnection: close\r\n\r\n`);
    };
    worker
      .fetch(toRequest(req, cfg.publicUrl), env, ctx)
      .then((response) => {
        const ticket = response.headers.get(UPGRADE_TICKET_HEADER);
        if (!ticket) return refuse(response.status >= 400 ? response.status : 400);
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (!forge.redeemTicket(ticket, ws)) ws.close(1008, "upgrade ticket expired");
        });
      })
      .catch((err: unknown) => {
        log("error", "upgrade failed", { error: String(err) });
        refuse(400);
      });
  });
  server.listen(cfg.port);

  // Queue consumer: same batch size and retry budget as wrangler.jsonc
  // (10 per batch, 3 retries, then the DLQ table).
  let draining = false;
  const consumer = setInterval(() => {
    if (draining) return;
    draining = true;
    runQueue
      .consume(async (messages) => {
        const batch: MessageBatch<unknown> = {
          queue: runQueue.name,
          messages,
          metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
          ackAll: () => messages.forEach((m) => m.ack()),
          retryAll: (o) => messages.forEach((m) => m.retry(o)),
        };
        await worker.queue(batch, env);
      })
      .catch((err: unknown) => log("error", "queue drain failed", { error: String(err) }))
      .finally(() => (draining = false));
  }, 2_000);

  // Cron: every process ticks, only the `cron` lease holder runs it.
  const holder = randomUUID();
  let ticking = false;
  const timer = cfg.cron
    ? setInterval(() => {
        if (ticking) return;
        ticking = true;
        const run = async (): Promise<void> => {
          if (!(await acquireLease(db, "cron", holder, 90_000))) return;
          const controller = { cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} };
          await worker.scheduled(controller as ScheduledController, env, ctx);
        };
        run()
          .catch((err: unknown) => log("error", "cron tick failed", { error: String(err) }))
          .finally(() => (ticking = false));
      }, 60_000)
    : null;

  return {
    port() {
      const addr = server.address();
      return typeof addr === "object" && addr ? addr.port : cfg.port;
    },
    async close() {
      if (timer) clearInterval(timer);
      clearInterval(consumer);
      clearInterval(pruner);
      clearInterval(wfTimer);
      if (seatTimer) clearInterval(seatTimer);
      await pool?.drain();
      await new Promise<void>((r) => server.close(() => r()));
      await tasks.drain();
      forge.close();
      wss.close();
      db.close();
    },
  };
}
