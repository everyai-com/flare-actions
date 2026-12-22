import { describe, expect, it } from "vitest";
import { SqliteD1 } from "./sqlite.ts";
import { DbQueue, ensureNodeTables } from "./queue.ts";
import { DurableWorkflows, durationMs, retryDelayMs } from "./workflows.ts";
import { artifactsRemoteForEnv } from "../../worker/src/promote.ts";

function setup() {
  const db = new SqliteD1(":memory:");
  ensureNodeTables(db);
  const clock = { t: 1_000_000 };
  const q = new DbQueue(db, "wf", () => clock.t);
  const slept: number[] = [];
  const wf = new DurableWorkflows(db, q, () => undefined, {
    now: () => clock.t,
    sleep: async (ms) => void slept.push(ms),
  });
  return { db, q, wf, clock, slept };
}

describe("durations", () => {
  it("parses Workflows durations and backoff", () => {
    expect(durationMs("10 seconds")).toBe(10_000);
    expect(durationMs("2 minutes")).toBe(120_000);
    expect(durationMs("1 hour")).toBe(3_600_000);
    expect(durationMs(250)).toBe(250);
    expect(() => durationMs("soon")).toThrow();
    expect([1, 2, 3].map((a) => retryDelayMs(10, a, "exponential"))).toEqual([10, 20, 40]);
    expect([1, 2, 3].map((a) => retryDelayMs(10, a, "linear"))).toEqual([10, 20, 30]);
  });
});

describe("DurableWorkflows", () => {
  it("runs steps once, sleeps durably, and replays completed steps on wake", async () => {
    const { wf, clock } = setup();
    const calls: string[] = [];
    wf.register("w", async (payload, _id, step) => {
      const a = await step.do("a", async () => {
        calls.push("a");
        return { n: (payload as { n: number }).n + 1 };
      });
      await step.sleep("nap", "30 seconds");
      const b = await step.do("b", { retries: { limit: 1, delay: "1 second" } }, async () => {
        calls.push("b");
        return a.n * 10;
      });
      return { b };
    });
    await wf.launcher<{ n: number }>("w").create({ id: "i1", params: { n: 1 } });
    await wf.launcher<{ n: number }>("w").create({ id: "i1", params: { n: 99 } }); // idempotent
    await wf.tick();
    expect(await wf.status("i1")).toMatchObject({ status: "sleeping" });
    expect(await wf.tick()).toBe(0); // not due yet
    clock.t += 31_000;
    await wf.tick();
    expect(await wf.status("i1")).toEqual({ status: "complete", output: { b: 20 }, error: null });
    expect(calls).toEqual(["a", "b"]); // "a" replayed from the table, not re-run
  });

  it("retries with backoff, then errors the instance", async () => {
    const { wf, slept } = setup();
    let attempts = 0;
    wf.register("flaky", async (_p, _id, step) =>
      step.do("x", { retries: { limit: 2, delay: "1 second", backoff: "exponential" } }, async () => {
        attempts++;
        throw new Error("nope");
      }),
    );
    await wf.launcher("flaky").create({ id: "f1" });
    await wf.tick();
    expect(attempts).toBe(3);
    expect(slept).toEqual([1000, 2000]);
    expect(await wf.status("f1")).toMatchObject({ status: "errored", error: "Error: nope" });
  });

  it("recovers after a crash: the re-delivered instance resumes past finished steps", async () => {
    const { wf, db, clock } = setup();
    const ran: string[] = [];
    wf.register("c", async (_p, _id, step) => {
      await step.do("one", async () => void ran.push("one"));
      await step.do("two", async () => void ran.push("two"));
      return "ok";
    });
    await wf.launcher("c").create({ id: "c1" });
    // The process died after step "one" committed: the row says running,
    // the step is stored, and the leased queue message was never acked.
    await db.prepare("INSERT INTO node_wf_steps (instance_id, name, result) VALUES ('c1', 'do:one', 'null')").bind().run();
    await db.prepare("UPDATE node_wf_instances SET status = 'running' WHERE id = 'c1'").bind().run();
    await db.prepare("UPDATE node_queue SET visible_at = ? WHERE queue = 'wf'").bind(clock.t + 15 * 60_000).run();
    expect(await wf.tick()).toBe(0); // still leased to the dead process
    clock.t += 15 * 60_000 + 1;
    await wf.tick(); // lease expired: redelivered
    expect(ran).toEqual(["two"]);
    expect(await wf.status("c1")).toEqual({ status: "complete", output: "ok", error: null });
  });
});

describe("artifactsRemoteForEnv", () => {
  it("uses the self-hosted base when set, else Cloudflare Artifacts", () => {
    expect(artifactsRemoteForEnv({ ARTIFACTS_NAMESPACE: "ns", ARTIFACTS_REMOTE_BASE: "https://ci.example.test/" }, "demo")).toBe(
      "https://ci.example.test/git/ns/demo.git",
    );
    expect(artifactsRemoteForEnv({ ARTIFACTS_NAMESPACE: "ns", ARTIFACTS_ACCOUNT_ID: "a".repeat(32) }, "demo")).toBe(
      `https://${"a".repeat(32)}.artifacts.cloudflare.net/git/ns/demo.git`,
    );
    expect(artifactsRemoteForEnv({ ARTIFACTS_NAMESPACE: "ns", ARTIFACTS_REMOTE_BASE: "javascript:x" }, "demo")).toBeNull();
  });
});
