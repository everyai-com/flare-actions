// CLI entry: `node dist/server.mjs` (bundled by build.mjs). Reads config
// from the environment; secrets come from a 0600 EnvironmentFile.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./main.ts";

const here = dirname(fileURLToPath(import.meta.url));
const e = process.env;
if (!e.SECRETS_KEY) {
  console.error(JSON.stringify({ level: "error", msg: "SECRETS_KEY is required off Cloudflare (no D1-held key fallback)" }));
  process.exit(2);
}
const server = startServer({
  port: Number(e.PORT ?? 8787),
  dbPath: e.FLARE_DB_PATH ?? "/var/lib/flare/flare.db",
  blobDir: e.FLARE_BLOB_DIR ?? "/var/lib/flare/blobs",
  forgeDir: e.FLARE_FORGE_DIR,
  gitDir: e.FLARE_GIT_DIR,
  migrationsDir: e.FLARE_MIGRATIONS_DIR ?? join(here, "migrations"),
  publicUrl: e.PUBLIC_URL,
  secrets: e,
  cron: e.FLARE_CRON !== "0",
});
console.log(JSON.stringify({ level: "info", msg: "flare server listening", port: server.port() }));
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    void server.close().then(() => process.exit(0));
  });
}
