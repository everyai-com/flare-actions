import { describe, expect, it } from "vitest";
import { LocalContainer, type LocalRunner } from "../../seats/src/local-docker.ts";
import type { SeatDeps, SeatOutcome } from "../../seats/src/seat.ts";
import { SqliteD1 } from "./sqlite.ts";
import { DbQueue, ensureNodeTables } from "./queue.ts";
import { SeatPool, dockerRunArgs, seatPoolConfigFromEnv } from "./seats.ts";

describe("seatPoolConfigFromEnv", () => {
  it("is off without an image, pins images, and defaults limits", () => {
    expect(seatPoolConfigFromEnv({})).toBeNull();
    expect(seatPoolConfigFromEnv({ FLARE_SEAT_IMAGE: "flare-seat:abc", FLARE_SEATS: "0" })).toBeNull();
    expect(() => seatPoolConfigFromEnv({ FLARE_SEAT_IMAGE: "flare-seat:latest" })).toThrow(/pinned/);
    expect(() => seatPoolConfigFromEnv({ FLARE_SEAT_IMAGE: "flare-seat" })).toThrow(/pinned/);
    expect(seatPoolConfigFromEnv({ FLARE_SEAT_IMAGE: "flare-seat:abc", FLARE_SEAT_RUNTIME: "runsc" })).toEqual({
      image: "flare-seat:abc", slots: 2, cpus: "2", memory: "6g", pidsLimit: 4096, runtime: "runsc",
    });
  });

  it("builds resource-limited, unprivileged docker run flags", () => {
    const args = dockerRunArgs({ image: "i:1", slots: 1, cpus: "1.5", memory: "2g", pidsLimit: 100, runtime: "runsc" });
    expect(args.join(" ")).toBe(
      "--security-opt no-new-privileges --cap-drop NET_RAW --cpus 1.5 --memory 2g --memory-swap 2g --pids-limit 100 --runtime runsc --label flare.seat=1",
    );
    expect(args).not.toContain("--privileged");
  });
});

describe("LocalContainer runArgs", () => {
  it("puts pool flags before the image", async () => {
    const calls: string[][] = [];
    const runner: LocalRunner = {
      run: async (_cmd, args) => {
        calls.push(args);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      spawn: () => {
        throw new Error("unused");
      },
    };
    const c = new LocalContainer("seat:1", runner, ["--cpus", "2"]);
    await c.start({ entrypoint: ["sleep", "infinity"] }, "job-x");
    const run = calls[0] ?? [];
    expect(run.indexOf("--cpus")).toBeLessThan(run.indexOf("seat:1"));
    c.destroy();
  });
});

function pool(slots: number, run: (deps: SeatDeps, id: string) => Promise<SeatOutcome>) {
  const db = new SqliteD1(":memory:");
  ensureNodeTables(db);
  const q = new DbQueue(db, "seats");
  const destroyed: string[] = [];
  const p = new SeatPool({ image: "seat:1", slots }, { DB: db, RUN_QUEUE: q }, q, () => undefined, {
    run,
    makeContainer: () => {
      const c = new LocalContainer("seat:1");
      c.destroy = () => void destroyed.push("x");
      return c;
    },
  });
  return { p, q, destroyed };
}

describe("SeatPool", () => {
  it("runs wakes up to its slots, keeps the rest queued, and destroys each container", async () => {
    const release: (() => void)[] = [];
    const started: string[] = [];
    const { p, q, destroyed } = pool(2, async (_deps, id) => {
      started.push(id);
      await new Promise<void>((r) => release.push(r));
      return { status: "completed", jobId: id };
    });
    for (const id of ["a", "b", "c"]) await q.send({ jobId: id });
    await p.tick();
    expect(started).toEqual(["a", "b"]);
    expect(p.busy()).toBe(2);
    expect(await p.tick()).toBe(0); // full: nothing leased
    expect((await q.depth()).ready).toBe(1);
    release.forEach((r) => r());
    await p.drain();
    expect(destroyed).toHaveLength(2);
    await p.tick();
    expect(started).toEqual(["a", "b", "c"]);
    release.forEach((r) => r());
    await p.drain();
  });

  it("acks malformed wakes and survives a crashing job", async () => {
    const { p, q, destroyed } = pool(1, async () => {
      throw new Error("boom");
    });
    await q.send({ nope: true });
    await q.send({ jobId: "x" });
    await p.tick(); // one slot: the malformed wake is leased and acked
    await p.tick();
    await p.drain();
    expect(destroyed).toHaveLength(1);
    expect(await q.depth()).toEqual({ ready: 0, dead: 0 });
  });

  it("wires spawn to re-wake through the seat queue", async () => {
    let deps: SeatDeps | null = null;
    const { p, q } = pool(1, async (d, id) => {
      deps = d;
      return { status: "completed", jobId: id };
    });
    await q.send({ jobId: "a" });
    await p.tick();
    await p.drain();
    await (deps as SeatDeps | null)?.spawn?.("b");
    expect((await q.depth()).ready).toBe(1);
  });
});
