// Real-Docker end-to-end for the VM seat pool. Opt-in (needs a docker
// daemon, network, and a seat image with git):
//   FLARE_SEAT_E2E_IMAGE=<image:tag> npx vitest run apps/server/src/seats.docker.test.ts
import { describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteD1, applyMigrations } from "./sqlite.ts";
import { DbQueue, ensureNodeTables } from "./queue.ts";
import { SeatPool } from "./seats.ts";
import { ensureSchema } from "../../worker/src/schema.ts";
import { createJob, createRun, getJob, getRun } from "../../worker/src/db.ts";

const IMAGE = process.env.FLARE_SEAT_E2E_IMAGE;
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "worker", "migrations");

describe.runIf(IMAGE)("SeatPool on real Docker", () => {
  it("claims, runs a job in a fresh container, and rolls the run up", async () => {
    const db = new SqliteD1(":memory:");
    applyMigrations(db, MIGRATIONS);
    await ensureSchema(db);
    ensureNodeTables(db);
    const runQueue = new DbQueue(db, "runs");
    const seatQueue = new DbQueue(db, "seats");
    await createRun(db, {
      id: "r1", repo: "octocat/Hello-World", sha: "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d", event: "push", installationId: null,
    });
    const definition = JSON.stringify({
      steps: [{ run: "cat README && echo seat-ok-$CI && echo mem-$(cat /sys/fs/cgroup/memory.max)" }],
    });
    await createJob(db, "j1", "r1", { name: "e2e", definition });
    const logs: string[] = [];
    const pool = new SeatPool(
      { image: IMAGE ?? "", slots: 1, cpus: "1", memory: "512m", pidsLimit: 256 },
      { DB: db, RUN_QUEUE: runQueue },
      seatQueue,
      (_l, msg, extra) => void logs.push(`${msg} ${JSON.stringify(extra)}`),
    );
    await seatQueue.send({ jobId: "j1" });
    await pool.tick();
    await pool.drain();
    const job = await getJob(db, "j1");
    expect(logs.join("\n")).toContain("seat job finished");
    expect(job?.log).toContain("seat-ok-true");
    expect(job?.log).toContain("mem-536870912");
    expect(job?.status).toBe("success");
    expect((await getRun(db, "r1"))?.status).toBe("success");
  }, 300_000);
});
