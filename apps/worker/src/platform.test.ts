import { describe, expect, it } from "vitest";
import type { WorkerEnv } from "./env";
import { cloudflarePlatform, type BlobStore, type CloudflarePlatformEnv, type LockManager, type Platform, type RunQueue } from "./platform";

// Compile-time conformance: the Cloudflare bindings must stay assignable
// to the ports (tsc fails here if a port drifts from the binding).
type Assert<T extends true> = T;
export type R2IsBlobStore = Assert<R2Bucket extends BlobStore ? true : false>;
export type QueueIsRunQueue = Assert<Queue extends RunQueue ? true : false>;
export type D1IsSqlDatabase = Assert<D1Database extends Platform["db"] ? true : false>;
export type WorkerEnvFits = Assert<WorkerEnv extends CloudflarePlatformEnv ? true : false>;
export type AeIsAnalyticsSink = Assert<AnalyticsEngineDataset extends NonNullable<Platform["analytics"]> ? true : false>;

describe("cloudflarePlatform", () => {
  it("hands the bindings through untouched", () => {
    const sent: unknown[] = [];
    const db = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) }) }) };
    const queue = { send: async (m: unknown) => void sent.push(m) };
    const env = { DB: db, RUN_QUEUE: queue, SEAT_QUEUE: queue, CACHE: undefined, ANALYTICS: undefined, EMAIL: undefined };
    const p = cloudflarePlatform(env);
    expect(p.kind).toBe("cloudflare");
    expect(p.db).toBe(db);
    expect(p.runQueue).toBe(queue);
    expect(p.seatQueue).toBe(queue);
    expect(p.blobs).toBeUndefined();
    expect(p.inference).toBeUndefined();
  });

  it("lock port is implementable in-process", async () => {
    const order: string[] = [];
    const tails = new Map<string, Promise<unknown>>();
    const locks: LockManager = {
      withLock(key, fn) {
        const prev = tails.get(key) ?? Promise.resolve();
        const next = prev.then(fn, fn);
        tails.set(key, next.catch(() => undefined));
        return next;
      },
    };
    await Promise.all([
      locks.withLock("r", async () => { await new Promise((r) => setTimeout(r, 5)); order.push("a"); }),
      locks.withLock("r", async () => { order.push("b"); }),
    ]);
    expect(order).toEqual(["a", "b"]);
  });
});
