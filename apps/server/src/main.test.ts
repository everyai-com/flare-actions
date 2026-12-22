import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startServer } from "./main.ts";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "worker", "migrations");

describe("node server", () => {
  let server: ReturnType<typeof startServer>;
  let base = "";
  beforeAll(async () => {
    server = startServer({
      port: 0,
      dbPath: ":memory:",
      migrationsDir: MIGRATIONS,
      publicUrl: undefined,
      secrets: { SECRETS_KEY: "dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktMzJieXQ=", RUNNER_TOKEN: "runner-test" },
      cron: false,
    });
    await new Promise((r) => setTimeout(r, 50));
    base = `http://127.0.0.1:${server.port()}`;
  });
  afterAll(() => server.close());

  it("answers health checks", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(await res.text()).toBe("ok");
  });

  it("serves the Worker's routes off SQLite", async () => {
    const status = await fetch(`${base}/v1/admin/status`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ claimed: false });
    expect((await fetch(`${base}/v1/runs`)).status).toBe(401);
    const runs = await fetch(`${base}/v1/runs`, { headers: { authorization: "Bearer runner-test" } });
    expect(await runs.json()).toEqual({ runs: [] });
  });
});
