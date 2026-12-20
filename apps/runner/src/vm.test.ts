import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cacheMountArgs, cleanWorkRoot, containerArgsFromEnv, diskVerdict } from "./vm.ts";

describe("vm helpers", () => {
  it("adds nothing without FLARE_CACHE_DIR (Mac runners unchanged)", () => {
    expect(cacheMountArgs({})).toEqual([]);
    // A job's own image keeps its baked Playwright browsers.
    const own = cacheMountArgs({ FLARE_CACHE_DIR: "/c" }, true).join(" ");
    expect(own).toContain("npm_config_cache=/cache/npm");
    expect(own).not.toContain("PLAYWRIGHT_BROWSERS_PATH");
    expect(cacheMountArgs({ FLARE_CACHE_DIR: "/c" }).join(" ")).toContain("PLAYWRIGHT_BROWSERS_PATH=/cache/ms-playwright");
    expect(containerArgsFromEnv({ FLARE_CONTAINER_ARGS: " --user 1000:1000 " })).toEqual(["--user", "1000:1000"]);
  });

  it("mounts npm, pnpm and playwright caches", () => {
    const args = containerArgsFromEnv({ FLARE_CONTAINER_ARGS: "--cpus 1", FLARE_CACHE_DIR: "/c" });
    expect(args.slice(0, 2)).toEqual(["--cpus", "1"]);
    expect(args).toContain("/c/npm:/cache/npm");
    expect(args).toContain("npm_config_store_dir=/cache/pnpm");
    expect(args).toContain("PLAYWRIGHT_BROWSERS_PATH=/cache/ms-playwright");
  });

  it("guards low disk only when configured", () => {
    const probe = (p: string): number => (p === "/var/lib/docker" ? 2 : 50);
    expect(diskVerdict({}, "/w", () => 0).ok).toBe(true);
    expect(diskVerdict({ FLARE_MIN_FREE_GB: "5" }, "/w", probe).ok).toBe(true);
    const v = diskVerdict({ FLARE_MIN_FREE_GB: "5", FLARE_DISK_PATHS: "/var/lib/docker" }, "/w", probe);
    expect(v).toEqual({ ok: false, low: [{ path: "/var/lib/docker", freeGb: 2 }] });
    const unreadable = diskVerdict({ FLARE_MIN_FREE_GB: "5" }, "/w", () => {
      throw new Error("EACCES");
    });
    expect(unreadable.ok).toBe(true);
  });

  it("wipes only stale job dirs", () => {
    const root = mkdtempSync(join(tmpdir(), "vmtest-"));
    try {
      mkdirSync(join(root, "flare-job-abc", "src"), { recursive: true });
      writeFileSync(join(root, "keep.txt"), "x");
      expect(cleanWorkRoot(root)).toBe(1);
      expect(existsSync(join(root, "flare-job-abc"))).toBe(false);
      expect(existsSync(join(root, "keep.txt"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
