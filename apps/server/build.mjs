// Bundle the Node server: the Worker source is extensionless TS with
// `cloudflare:*` imports, so Node can't load it directly. esbuild (already
// installed via wrangler) resolves both; the DO/Workflow base classes come
// from the same stub vitest uses (forge is deferred off Cloudflare).
import { build } from "esbuild";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
mkdirSync(out, { recursive: true });
const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  alias: { "cloudflare:workers": join(here, "../worker/test/cloudflare-workers-stub.ts") },
  external: ["node:*"],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: "warning",
};
await build({ ...common, entryPoints: [join(here, "src/serve.ts")], outfile: join(out, "server.mjs") });
// Seats' Docker API allowlist proxy: same image, its own compose service.
await build({ ...common, entryPoints: [join(here, "src/docker-proxy-main.ts")], outfile: join(out, "docker-proxy.mjs") });
cpSync(join(here, "../worker/migrations"), join(out, "migrations"), { recursive: true });
console.log("built", join(out, "server.mjs"));
