// Forge on Node (plan F1): an in-process stand-in for the two forge
// Durable Objects, so the coordinator and live feed run off Cloudflare.
//
// RepoCoordinatorCore: the same object the RepoCoordinator DO delegates
// to (apps/worker/src/coordinator.ts), one per repo, against a Node
// CoordinatorState:
//   - ctx.storage.sql → one node:sqlite file per object (same SQL the DO
//     storage runs; DO SQLite *is* SQLite)
//   - alarms → a persisted `_node_alarm` row + setTimeout, re-armed at
//     boot for every object with a pending alarm
//   - DO single-threading → every stub call holds a per-object KeyedMutex
//   - blockConcurrencyWhile → runs inside that same lock
// ForgeFeed: `NodeForgeFeed` mirrors the DO (feed-core coalescing, ≤10 Hz
// delta frames, snapshot on connect/resync) over `ws` sockets. Its fetch
// answers a one-time upgrade ticket instead of a 101 (Node's Response
// cannot carry a WebSocket); the server's `upgrade` handler redeems it.

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { WebSocket } from "ws";
import {
  RepoCoordinatorCore,
  type CoordinatorState,
  coordinatorFor,
  type CoordinatorMethod,
  type CoordinatorStub,
  type FeedStub,
  type NamespacePort,
} from "../../worker/src/coordinator.ts";
import type { FeedOp, SqlStore, SqlValue } from "../../worker/src/coordinator-core.ts";
import {
  FEED_MAX_SOCKETS,
  FEED_PONG,
  FEED_SNAPSHOT_INTENTS,
  coalesceOps,
  deltaFrames,
  flushAt,
  parseClientMessage,
  snapshotFrame,
} from "../../worker/src/feed-core.ts";
import { validateRepo } from "../../worker/src/intents.ts";
import type { WorkerEnv } from "../../worker/src/env.ts";
import { KeyedMutex } from "./queue.ts";

type Log = (level: string, msg: string, extra?: Record<string, unknown>) => void;

export const UPGRADE_TICKET_HEADER = "x-flare-upgrade-ticket";
const REPO_HEADER = "X-Flare-Forge-Repo";

// ---------------------------------------------------------------------------
// Durable Object state on node:sqlite
// ---------------------------------------------------------------------------

class ObjectStorage {
  readonly sql: SqlStore;
  private readonly db: DatabaseSync;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onAlarm: () => void;

  constructor(path: string, onAlarm: () => void) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS _node_alarm (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)");
    this.onAlarm = onAlarm;
    const db = this.db;
    this.sql = {
      exec<T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]) {
        const rows = db.prepare(query).all(...(bindings as SQLInputValue[])) as T[];
        return { toArray: () => rows };
      },
    };
  }

  async getAlarm(): Promise<number | null> {
    const row = this.db.prepare("SELECT at FROM _node_alarm WHERE id = 1").get() as { at: number } | undefined;
    return row ? Number(row.at) : null;
  }

  async setAlarm(at: number | Date): Promise<void> {
    const ms = typeof at === "number" ? at : at.getTime();
    this.db.prepare("INSERT INTO _node_alarm (id, at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at").run(ms);
    this.arm(ms);
  }

  async deleteAlarm(): Promise<void> {
    this.db.prepare("DELETE FROM _node_alarm WHERE id = 1").run();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  arm(at: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      // Clear before running (DO semantics: an alarm fires once; the
      // handler re-sets it if it wants another).
      this.db.prepare("DELETE FROM _node_alarm WHERE id = 1 AND at <= ?").run(Date.now());
      this.onAlarm();
    }, Math.max(0, Math.min(at - Date.now(), 2 ** 31 - 1)));
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.db.close();
  }
}

function objectState(storage: ObjectStorage, waitUntil: (p: Promise<unknown>) => void): CoordinatorState {
  return {
    storage,
    waitUntil,
    // Already inside the object's lock (every entry point holds it).
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
  };
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

const COORDINATOR_METHODS: readonly CoordinatorMethod[] = [
  "declare", "sync", "heartbeat", "reportPush", "indexPush", "release", "similar", "snapshot", "whatsHappening", "hydrate",
];

export class ForgeRuntime {
  private readonly dir: string;
  private readonly env: () => WorkerEnv;
  private readonly log: Log;
  private readonly waitUntil: (p: Promise<unknown>) => void;
  private readonly locks = new KeyedMutex();
  private readonly coordinators = new Map<string, { obj: RepoCoordinatorCore; storage: ObjectStorage; stub: CoordinatorStub }>();
  private readonly feeds = new Map<string, NodeForgeFeed>();
  private readonly tickets = new Map<string, { feed: NodeForgeFeed; expires: number }>();

  constructor(dir: string, env: () => WorkerEnv, log: Log, waitUntil: (p: Promise<unknown>) => void) {
    this.dir = join(dir, "coordinator");
    mkdirSync(this.dir, { recursive: true });
    this.env = env;
    this.log = log;
    this.waitUntil = waitUntil;
  }

  // Re-arm persisted alarms (lease sweeps) for every known object.
  async boot(): Promise<number> {
    let armed = 0;
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith(".sqlite")) continue;
      const repo = decodeURIComponent(file.slice(0, -".sqlite".length));
      const entry = this.coordinator(repo);
      const at = await entry.storage.getAlarm();
      if (at !== null) {
        entry.storage.arm(at);
        armed++;
      }
    }
    return armed;
  }

  private coordinator(repo: string) {
    let entry = this.coordinators.get(repo);
    if (entry) return entry;
    const key = `coordinator:${repo}`;
    const storage = new ObjectStorage(join(this.dir, `${encodeURIComponent(repo).replace(/\./g, "%2E")}.sqlite`), () => {
      this.waitUntil(
        this.locks.withLock(key, () => obj.alarm()).catch((e: unknown) => this.log("error", "coordinator alarm failed", { repo, error: String(e) })),
      );
    });
    const obj = new RepoCoordinatorCore(objectState(storage, this.waitUntil), this.env());
    const stub: Partial<Record<CoordinatorMethod, unknown>> = {};
    for (const method of COORDINATOR_METHODS) {
      const fn = obj[method] as (...args: unknown[]) => Promise<unknown>;
      stub[method] = (...args: unknown[]) => this.locks.withLock(key, () => fn.apply(obj, args));
    }
    entry = { obj, storage, stub: stub as CoordinatorStub };
    this.coordinators.set(repo, entry);
    return entry;
  }

  feed(repo: string): NodeForgeFeed {
    let feed = this.feeds.get(repo);
    if (!feed) {
      feed = new NodeForgeFeed(repo, this);
      this.feeds.set(repo, feed);
    }
    return feed;
  }

  coordinatorNamespace(): NamespacePort<CoordinatorStub> {
    return {
      idFromName: (name: string) => name,
      get: (id: unknown) => this.coordinator(String(id)).stub,
    };
  }

  feedNamespace(): NamespacePort<FeedStub> {
    return {
      idFromName: (name: string) => name,
      get: (id: unknown) => this.feed(String(id)),
    };
  }

  snapshotFor(repo: string) {
    return coordinatorFor({ COORDINATOR: this.coordinatorNamespace() }, repo).snapshot({
      maxIntents: FEED_SNAPSHOT_INTENTS,
      forFeed: true,
    });
  }

  issueTicket(feed: NodeForgeFeed): string {
    const now = Date.now();
    for (const [t, v] of this.tickets) if (v.expires < now) this.tickets.delete(t);
    const ticket = randomUUID();
    this.tickets.set(ticket, { feed, expires: now + 10_000 });
    return ticket;
  }

  // Server `upgrade` handler: true when the ticket was live and the
  // socket now belongs to the feed.
  redeemTicket(ticket: string, ws: WebSocket): boolean {
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!t || t.expires < Date.now()) return false;
    t.feed.attach(ws);
    return true;
  }

  logger(): Log {
    return this.log;
  }

  close(): void {
    for (const f of this.feeds.values()) f.close();
    for (const c of this.coordinators.values()) c.storage.close();
    this.coordinators.clear();
    this.feeds.clear();
  }
}

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

export class NodeForgeFeed implements FeedStub {
  private readonly repo: string;
  private readonly rt: ForgeRuntime;
  private readonly sockets = new Set<WebSocket>();
  private readonly pending = new Map<string, FeedOp>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlush: number | null = null;
  private seq = 0;

  constructor(repo: string, rt: ForgeRuntime) {
    this.repo = repo;
    this.rt = rt;
  }

  listeners(): number {
    return this.sockets.size;
  }

  async fetch(request: Request): Promise<Response> {
    const repo = request.headers.get(REPO_HEADER) ?? "";
    if (!validateRepo(repo) || repo !== this.repo) return new Response("invalid repo", { status: 400 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    if (this.sockets.size >= FEED_MAX_SOCKETS) return new Response("feed full", { status: 503 });
    return new Response(null, { status: 200, headers: { [UPGRADE_TICKET_HEADER]: this.rt.issueTicket(this) } });
  }

  attach(ws: WebSocket): void {
    this.sockets.add(ws);
    ws.on("message", (data, isBinary) => {
      const msg = parseClientMessage(isBinary ? "" : String(data));
      if (msg?.type === "resync") void this.sendSnapshot(ws);
      else if (msg?.type === "ping") ws.send(FEED_PONG);
    });
    ws.on("close", () => this.sockets.delete(ws));
    ws.on("error", (e) => {
      this.rt.logger()("warn", "feed socket error", { error: String(e) });
      this.sockets.delete(ws);
    });
    void this.sendSnapshot(ws);
  }

  private async sendSnapshot(ws: WebSocket): Promise<void> {
    try {
      const snap = await this.rt.snapshotFor(this.repo);
      ws.send(snapshotFrame(snap, ++this.seq));
    } catch (e) {
      this.rt.logger()("warn", "feed snapshot failed", { repo: this.repo, error: String(e) });
      ws.send(JSON.stringify({ v: 1, type: "error", code: "snapshot_failed", message: "snapshot unavailable; retry with resync" }));
    }
  }

  async publish(repo: string, ops: FeedOp[]): Promise<number> {
    void repo;
    const listeners = this.sockets.size;
    if (listeners === 0 || !ops.length) return listeners;
    coalesceOps(this.pending, ops);
    if (!this.timer) {
      const delay = Math.max(0, flushAt(this.lastFlush, Date.now()) - Date.now());
      this.timer = setTimeout(() => this.flush(), delay);
    }
    return listeners;
  }

  private flush(): void {
    this.timer = null;
    this.lastFlush = Date.now();
    const ops = [...this.pending.values()].sort((a, b) => a.ver - b.ver);
    this.pending.clear();
    if (!ops.length || !this.sockets.size) return;
    const { frames, seq } = deltaFrames(ops, this.seq);
    this.seq = seq;
    const texts = frames.map((f) => JSON.stringify(f));
    for (const ws of this.sockets) for (const text of texts) ws.send(text);
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const ws of this.sockets) ws.close(1001, "server shutting down");
    this.sockets.clear();
  }
}
