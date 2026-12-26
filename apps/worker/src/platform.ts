// Platform adapter: the ports the control plane needs from its host,
// with the Cloudflare implementation behind them (the default and, for
// now, the only one). Plan task 6 of "Flare off Cloudflare": this is a
// refactor seam with no behaviour change — the Cloudflare bindings are
// structurally assignable to every port, so `cloudflarePlatform(env)`
// hands the real bindings through untouched.
//
// Each port is the narrowest structural subset the code actually calls,
// so a self-hosted implementation (SQLite, filesystem/MinIO, DB-backed
// queue, SMTP, Anthropic API, in-process locks + scheduler) only has to
// implement what is used. Keep this module runtime-free (type-only
// imports) so vitest and a future Node entrypoint can load it.

import type { Db } from "./db";
import type { QueueSender } from "./finish";
import type { EmailSender } from "./notify";
import type { AiBinding } from "./triage";

// --- Database (D1 today; SQLite next) ---------------------------------
// The D1 prepared-statement subset every module already codes against.
export type SqlDatabase = Db;

// --- Blob storage (R2 today; filesystem/MinIO next) -------------------
export interface BlobHttpMetadata {
  contentType?: string;
}

export interface BlobObjectInfo {
  key: string;
  size: number;
  uploaded: Date;
}

export interface BlobObjectBody extends BlobObjectInfo {
  body: ReadableStream;
  httpEtag: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  writeHttpMetadata(headers: Headers): void;
}

export interface BlobListResult {
  objects: BlobObjectInfo[];
  truncated: boolean;
  cursor?: string;
}

export interface BlobStore {
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<BlobObjectBody | null>;
  put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string, options?: { httpMetadata?: BlobHttpMetadata }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<BlobListResult>;
}

// --- Queues (Cloudflare Queues today; DB-backed queue next) -----------
export type RunQueue = QueueSender;

export interface SeatQueue {
  send(msg: { jobId: string; nudge?: boolean }, opts?: { delaySeconds?: number }): Promise<unknown>;
}

// --- Analytics (Analytics Engine today; local table next) -------------
export interface AnalyticsSink {
  writeDataPoint(point: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void;
}

// --- Email + inference (Email/Workers AI today; SMTP/Anthropic next) --
export type Mailer = EmailSender;
export type Inference = AiBinding;

// --- Per-key mutual exclusion (Durable Objects today; in-process next) -
// Runs `fn` while holding the named lock. The Cloudflare implementation
// relies on DO single-threading per repo (RepoCoordinator), so this port
// is declared here for the Node host and not yet routed through.
export interface LockManager {
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

// --- Background work (ctx.waitUntil today; tracked promises next) -----
export interface BackgroundTasks {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Platform {
  readonly kind: "cloudflare" | "node";
  readonly db: SqlDatabase;
  readonly blobs: BlobStore | undefined;
  readonly runQueue: RunQueue;
  readonly seatQueue: SeatQueue | undefined;
  readonly analytics: AnalyticsSink | undefined;
  readonly mailer: Mailer | undefined;
  readonly inference: Inference | undefined;
}

// The Cloudflare implementation: the bindings themselves. No wrapping,
// so the Worker's behaviour is byte-for-byte what it was.
// Structural so tests pass fakes; WorkerEnv is asserted assignable in
// platform.test.ts.
export interface CloudflarePlatformEnv {
  DB: SqlDatabase;
  CACHE?: BlobStore;
  RUN_QUEUE: RunQueue;
  SEAT_QUEUE?: SeatQueue;
  ANALYTICS?: AnalyticsSink;
  EMAIL?: Mailer;
}

export function cloudflarePlatform(env: CloudflarePlatformEnv): Platform {
  return {
    kind: "cloudflare",
    db: env.DB,
    blobs: env.CACHE,
    runQueue: env.RUN_QUEUE,
    seatQueue: env.SEAT_QUEUE,
    analytics: env.ANALYTICS,
    mailer: env.EMAIL,
    // Workers AI was removed (GARU-294); triage/heal already degrade to skip.
    inference: undefined,
  };
}
