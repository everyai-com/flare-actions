import { describe, expect, it } from "vitest";
import { SqliteD1 } from "./sqlite.ts";
import { DbQueue, KeyedMutex, acquireLease, ensureNodeTables } from "./queue.ts";

function setup(): { db: SqliteD1; clock: { t: number }; q: DbQueue } {
  const db = new SqliteD1(":memory:");
  ensureNodeTables(db);
  const clock = { t: 1_000_000 };
  return { db, clock, q: new DbQueue(db, "runs", () => clock.t) };
}

describe("DbQueue", () => {
  it("delivers in order, honours delaySeconds, and acks on clean return", async () => {
    const { q, clock } = setup();
    await q.send({ n: 1 });
    await q.send({ n: 2 }, { delaySeconds: 30 });
    const seen: unknown[] = [];
    expect(await q.consume(async (b) => void seen.push(...b.map((m) => m.body)))).toBe(1);
    expect(seen).toEqual([{ n: 1 }]);
    clock.t += 31_000;
    await q.consume(async (b) => void seen.push(...b.map((m) => m.body)));
    expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
    expect(await q.depth()).toEqual({ ready: 0, dead: 0 });
  });

  it("batches at most 10", async () => {
    const { q } = setup();
    for (let i = 0; i < 12; i++) await q.send({ i });
    expect(await q.consume(async () => undefined)).toBe(10);
    expect(await q.consume(async () => undefined)).toBe(2);
  });

  it("retries, then dead-letters past maxRetries with the error", async () => {
    const { q, db } = setup();
    await q.send({ bad: true });
    for (let i = 0; i < 4; i++) {
      await q.consume(async () => {
        throw new Error("boom");
      });
    }
    expect(await q.depth()).toEqual({ ready: 0, dead: 1 });
    const dead = await db.prepare("SELECT attempts, error FROM node_queue_dlq").first<{ attempts: number; error: string }>();
    expect(dead).toEqual({ attempts: 4, error: "Error: boom" });
  });

  it("explicit retry and ack are per message", async () => {
    const { q } = setup();
    await q.send({ a: 1 });
    await q.send({ b: 1 });
    await q.consume(async (b) => {
      b[0]?.ack();
      b[1]?.retry();
    });
    const again: unknown[] = [];
    await q.consume(async (b) => void again.push(...b.map((m) => [m.body, m.attempts])));
    expect(again).toEqual([[{ b: 1 }, 2]]);
  });

  it("hides leased messages so a crashed consumer's batch reappears later", async () => {
    const { q, db, clock } = setup();
    await q.send({ x: 1 });
    // Simulate a crash mid-batch: lease without settling.
    await db.prepare("UPDATE node_queue SET visible_at = ?").bind(clock.t + 60_000).run();
    expect(await q.consume(async () => undefined)).toBe(0);
    clock.t += 61_000;
    expect(await q.consume(async () => undefined)).toBe(1);
  });
});

describe("acquireLease", () => {
  it("one holder at a time, renewable, taken over on expiry", async () => {
    const { db } = setup();
    expect(await acquireLease(db, "cron", "a", 90_000, 0)).toBe(true);
    expect(await acquireLease(db, "cron", "b", 90_000, 1_000)).toBe(false);
    expect(await acquireLease(db, "cron", "a", 90_000, 60_000)).toBe(true);
    expect(await acquireLease(db, "cron", "b", 90_000, 149_999)).toBe(false);
    expect(await acquireLease(db, "cron", "b", 90_000, 150_000)).toBe(true);
  });
});

describe("KeyedMutex", () => {
  it("serializes one key, runs other keys concurrently, survives throws", async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await Promise.all([
      m.withLock("r1", async () => { log.push("a+"); await sleep(10); log.push("a-"); }),
      m.withLock("r1", async () => { log.push("b+"); throw new Error("x"); }).catch(() => log.push("b!")),
      m.withLock("r1", async () => { log.push("c+"); }),
      m.withLock("r2", async () => { log.push("z"); }),
    ]);
    expect(log.indexOf("z")).toBeLessThan(log.indexOf("a-"));
    expect(log.filter((e) => e !== "z")).toEqual(["a+", "a-", "b+", "b!", "c+"]);
    expect(m.held()).toBe(0);
  });
});
