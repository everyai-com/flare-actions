// VM-host helpers for the BYO runner: dependency cache mounts, the
// low-disk guard, workspace cleanup, and drain-on-SIGTERM. Every knob is
// opt-in via env, so a Mac runner without them behaves exactly as before.
import { mkdirSync, readdirSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

// FLARE_CACHE_DIR=/var/lib/flare/cache bind-mounts shared npm, pnpm and
// Playwright caches into every job container, so installs and browser
// downloads survive across jobs. Only applies to container steps.
// A job's own `container:` image (e.g. mcr.microsoft.com/playwright) may
// ship browsers at its own PLAYWRIGHT_BROWSERS_PATH; overriding that with
// the (possibly empty) shared cache hides them, so the Playwright mount
// is skipped for jobs that bring their own image.
export function cacheMountArgs(env: Env, ownImage = false): string[] {
  const root = env["FLARE_CACHE_DIR"]?.trim();
  if (!root) return [];
  const mounts: Array<[string, string, string]> = [
    ["npm", "npm_config_cache", "/cache/npm"],
    ["pnpm", "npm_config_store_dir", "/cache/pnpm"],
    ["ms-playwright", "PLAYWRIGHT_BROWSERS_PATH", "/cache/ms-playwright"],
  ];
  const args: string[] = [];
  for (const [dir, key, target] of mounts) {
    if (ownImage && dir === "ms-playwright") continue;
    args.push("-v", `${join(root, dir)}:${target}`, "-e", `${key}=${target}`);
  }
  return args;
}

export function ensureCacheDirs(env: Env): void {
  const root = env["FLARE_CACHE_DIR"]?.trim();
  if (!root) return;
  for (const dir of ["npm", "pnpm", "ms-playwright"]) mkdirSync(join(root, dir), { recursive: true });
}

export function containerArgsFromEnv(env: Env, ownImage = false): string[] {
  return [...(env["FLARE_CONTAINER_ARGS"] ?? "").split(/\s+/).filter(Boolean), ...cacheMountArgs(env, ownImage)];
}

export function freeGb(path: string): number {
  const s = statfsSync(path);
  return (s.bavail * s.bsize) / 1024 ** 3;
}

// FLARE_MIN_FREE_GB (default off) refuses claims while any watched path
// (job workdir, FLARE_DISK_PATHS extras such as /var/lib/docker) is low.
export function diskVerdict(
  env: Env,
  workRoot: string,
  probe: (path: string) => number = freeGb,
): { ok: boolean; low: Array<{ path: string; freeGb: number }> } {
  const min = Number(env["FLARE_MIN_FREE_GB"] ?? "0");
  if (!Number.isFinite(min) || min <= 0) return { ok: true, low: [] };
  const paths = [workRoot, ...(env["FLARE_DISK_PATHS"] ?? "").split(",").map((p) => p.trim()).filter(Boolean)];
  const low: Array<{ path: string; freeGb: number }> = [];
  for (const path of paths) {
    try {
      const gb = probe(path);
      if (gb < min) low.push({ path, freeGb: Math.round(gb * 10) / 10 });
    } catch {
      // Unreadable path: don't block jobs on a probe we can't make.
    }
  }
  return { ok: low.length === 0, low };
}

// FLARE_WORK_DIR gives each seat a private job root, wiped on start so a
// crash or kill never leaks checkouts. Returns how many entries it removed.
export function cleanWorkRoot(root: string): number {
  mkdirSync(root, { recursive: true });
  let n = 0;
  for (const entry of readdirSync(root)) {
    if (!entry.startsWith("flare-job-")) continue;
    rmSync(join(root, entry), { recursive: true, force: true });
    n++;
  }
  return n;
}

// Drain: the first SIGTERM/SIGINT stops new claims and lets the running
// job finish; a second signal exits at once.
export interface Drain {
  draining: boolean;
}
export function installDrain(state: Drain, isBusy: () => boolean, exit: (code: number) => void): void {
  const onSignal = (sig: string): void => {
    if (state.draining || !isBusy()) {
      console.log(JSON.stringify({ msg: "runner stopping", signal: sig }));
      exit(0);
      return;
    }
    state.draining = true;
    console.log(JSON.stringify({ msg: "runner draining", signal: sig, note: "finishing current job, no new claims" }));
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}
