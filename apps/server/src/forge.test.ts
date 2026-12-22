import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { SqliteD1, applyMigrations } from "./sqlite.ts";
import { ForgeRuntime } from "./forge.ts";
import { startServer } from "./main.ts";
import { ensureSchema } from "../../worker/src/schema.ts";
import { declareIntent } from "../../worker/src/intents.ts";
import { coordinatorFor } from "../../worker/src/coordinator.ts";
import type { WorkerEnv } from "../../worker/src/env.ts";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "worker", "migrations");

async function setup() {
  const db = new SqliteD1(":memory:");
  applyMigrations(db, MIGRATIONS);
  await ensureSchema(db);
  const dir = mkdtempSync(join(tmpdir(), "flare-forge-test-"));
  const pending: Promise<unknown>[] = [];
  const make = () => {
    let rt: ForgeRuntime | null = null;
    const env = { DB: db } as Partial<WorkerEnv>;
    rt = new ForgeRuntime(dir, () => env as WorkerEnv, () => undefined, (p) => void pending.push(p));
    env.COORDINATOR = rt.coordinatorNamespace();
    env.FORGE_FEED = rt.feedNamespace();
    return { rt, env: env as WorkerEnv };
  };
  return { db, make, pending };
}

describe("ForgeRuntime coordinator", () => {
  it("runs the real coordinator per repo and persists its index across restarts", async () => {
    const { db, make } = await setup();
    const decl = await declareIntent(db, { repo: "demo", title: "Change api", reasoning: "because tests", footprint: { paths: ["src/api/a.ts"] } });
    if ("error" in decl) throw new Error(decl.message);
    const a = make();
    const c = coordinatorFor(a.env, "demo");
    const out = await c.declare(decl.intent);
    expect("ok" in out && out.ok).toBe(true);
    expect((await c.snapshot()).intents.map((i) => i.id)).toEqual([decl.intent.id]);
    const happening = await c.whatsHappening(["src/api/a.ts"]);
    expect(happening.items.length).toBe(1);
    a.rt.close();

    const b = make();
    expect(await b.rt.boot()).toBeGreaterThanOrEqual(0);
    expect((await coordinatorFor(b.env, "demo").snapshot()).intents.map((i) => i.id)).toEqual([decl.intent.id]);
    // One object per repo: another repo starts empty.
    expect((await coordinatorFor(b.env, "other").snapshot()).intents).toEqual([]);
    b.rt.close();
  });

  it("serializes calls on one repo", async () => {
    const { db, make } = await setup();
    const { env, rt } = make();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const d = await declareIntent(db, { repo: "demo", title: `Change ${i}`, reasoning: "because tests", footprint: { paths: [`src/f${i}.ts`] } });
      if ("error" in d) throw new Error(d.message);
      ids.push(d.intent.id);
    }
    const intents = await Promise.all(ids.map(async (id) => (await import("../../worker/src/intents.ts")).getIntent(db, id)));
    await Promise.all(intents.map((it) => (it ? coordinatorFor(env, "demo").declare(it) : null)));
    expect((await coordinatorFor(env, "demo").snapshot()).intents).toHaveLength(5);
    rt.close();
  });
});

describe("live feed over the Node server", () => {
  it("upgrades /v1/forge/feed and sends the snapshot frame; refuses unauthenticated sockets", async () => {
    const server = startServer({
      port: 0,
      dbPath: ":memory:",
      blobDir: mkdtempSync(join(tmpdir(), "flare-blobs-")),
      migrationsDir: MIGRATIONS,
      publicUrl: undefined,
      secrets: { SECRETS_KEY: "dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktMzJieXQ=", RUNNER_TOKEN: "runner-test" },
      cron: false,
    });
    await new Promise((r) => setTimeout(r, 50));
    const url = `ws://127.0.0.1:${server.port()}/v1/forge/feed?repo=demo`;
    const first = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(url, { headers: { authorization: "Bearer runner-test" } });
      ws.once("message", (d) => {
        resolve(String(d));
        ws.close();
      });
      ws.once("error", reject);
    });
    expect(JSON.parse(first)).toMatchObject({ type: "snapshot" });
    const refused = await new Promise<string>((resolve) => {
      const ws = new WebSocket(url);
      ws.once("unexpected-response", (_req, res) => resolve(String(res.statusCode)));
      ws.once("error", (e) => resolve(String(e)));
    });
    expect(refused).toBe("401");
    await server.close();
  });
});
