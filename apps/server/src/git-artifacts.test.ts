import { describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "./sqlite.ts";
import { GitArtifacts } from "./git-artifacts.ts";
import { diffRefs } from "./git-http.ts";
import { startServer } from "./main.ts";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "worker", "migrations");
// Hermetic client: ignore the host's global/command-line git config
// (e.g. push.negotiate injected via GIT_CONFIG_PARAMETERS).
const { GIT_CONFIG_PARAMETERS: _p, GIT_CONFIG_COUNT: _c, ...BASE_ENV } = process.env;
void _p;
void _c;
const GIT_ENV = { ...BASE_ENV, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.test", GIT_TERMINAL_PROMPT: "0" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

// Async: the server under test shares this process's event loop.
function gitAsync(cwd: string, ...args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env: GIT_ENV, timeout: 30_000 }, (e, stdout, stderr) =>
      resolve({ ok: !e, out: String(stdout), err: String(stderr) }),
    );
  });
}

function store(): GitArtifacts {
  return new GitArtifacts({ root: mkdtempSync(join(tmpdir(), "flare-git-")), db: new SqliteD1(":memory:"), remoteBase: "http://h", namespace: "ns" });
}

describe("GitArtifacts", () => {
  it("creates, reads back commits/trees/files, forks, lists and deletes", async () => {
    const s = store();
    const created = await s.create("demo");
    expect(created.remote).toBe("http://h/git/ns/demo.git");
    expect(created.token).toMatch(/^art_/);
    // Seed a commit straight into the bare repo through a work tree.
    const wt = mkdtempSync(join(tmpdir(), "flare-wt-"));
    git(wt, "init", "-q", "-b", "main");
    writeFileSync(join(wt, "README.md"), "hello\n");
    execFileSync("mkdir", ["-p", join(wt, "src")]);
    writeFileSync(join(wt, "src", "a.ts"), "export {}\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "first");
    git(wt, "push", "-q", s.pathFor("demo"), "main");

    const repo = await s.get("demo");
    const [tip] = await repo.log({ ref: "main", limit: 1 });
    expect(tip?.message).toBe("first");
    expect(tip?.author.email).toBe("t@example.test");
    expect(tip && tip.committedAt).toBeGreaterThan(1_600_000_000);
    expect(tip && tip.committedAt).toBeLessThan(10_000_000_000); // seconds, not ms
    const commit = await repo.readCommit(tip?.hash ?? "");
    const tree = await repo.readTree(commit?.treeHash ?? "");
    expect(tree?.map((e) => [e.name, e.type])).toEqual([["README.md", "blob"], ["src", "tree"]]);
    expect(await (await repo.readFile({ ref: "main", path: "src/a.ts" }))?.text()).toBe("export {}\n");
    expect(await repo.readFile({ ref: "main", path: "missing" })).toBeNull();
    expect(await repo.readFile({ ref: "--upload-pack=x", path: "a" })).toBeNull();
    expect((await repo.info()).defaultBranch).toBe("main");

    const fork = await repo.fork("demo-fork", { defaultBranchOnly: true });
    expect(fork.name).toBe("demo-fork");
    expect((await (await s.get("demo-fork")).log({ ref: "main" }))[0]?.hash).toBe(tip?.hash);
    expect((await s.list()).repos.map((r) => r.name)).toEqual(["demo", "demo-fork"]);
    await expect(s.create("demo")).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await expect(s.get("../etc")).rejects.toMatchObject({ code: "INVALID_REPO_NAME" });
    await expect(s.import({ source: { url: "file:///etc" }, target: { name: "x" } })).rejects.toMatchObject({ code: "INVALID_URL" });
    expect(await s.delete("demo-fork")).toBe(true);
    await expect(s.get("demo-fork")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("tokens: scoped per repo, expire, revoke by id or plaintext", async () => {
    const s = store();
    await s.create("a");
    await s.create("b");
    const a = await s.get("a");
    const read = await a.createToken("read", 60);
    expect(await s.verifyToken("a", read.plaintext)).toBe("read");
    expect(await s.verifyToken("b", read.plaintext)).toBeNull();
    expect(await a.revokeToken(read.id)).toBe(true);
    expect(await s.verifyToken("a", read.plaintext)).toBeNull();
    const w = await a.createToken("write", 60);
    expect(await a.revokeToken(w.plaintext)).toBe(true);
    await expect(a.createToken("read", 0)).rejects.toMatchObject({ code: "INVALID_TTL" });
    const states = (await a.listTokens()).tokens.map((t) => t.state);
    expect(states).toContain("revoked");
  });

  it("diffs refs into push updates", () => {
    const before = new Map([["refs/heads/main", "a".repeat(40)], ["refs/heads/old", "b".repeat(40)]]);
    const after = new Map([["refs/heads/main", "c".repeat(40)], ["refs/heads/new", "d".repeat(40)]]);
    expect(diffRefs(before, after)).toEqual([
      { ref: "refs/heads/main", before: "a".repeat(40), after: "c".repeat(40) },
      { ref: "refs/heads/new", before: "0".repeat(40), after: "d".repeat(40) },
      { ref: "refs/heads/old", before: "b".repeat(40), after: "0".repeat(40) },
    ]);
  });
});

describe("git smart HTTP", () => {
  it("requires auth, enforces scope, and turns pushes into Artifacts push events", async () => {
    const state = mkdtempSync(join(tmpdir(), "flare-srv-"));
    const server = startServer({
      port: 0,
      dbPath: join(state, "flare.db"),
      blobDir: join(state, "blobs"),
      migrationsDir: MIGRATIONS,
      publicUrl: undefined,
      secrets: { SECRETS_KEY: "dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktMzJieXQ=", ARTIFACTS_NAMESPACE: "ns" },
      cron: false,
    });
    await new Promise((r) => setTimeout(r, 50));
    const base = `http://127.0.0.1:${server.port()}/git/ns/demo.git`;
    const s = new GitArtifacts({ root: join(state, "git"), db: new SqliteD1(join(state, "flare.db")), remoteBase: "x", namespace: "ns" });
    const created = await s.create("demo");
    const read = await (await s.get("demo")).createToken("read", 600);
    const remote = (tok: string) => base.replace("http://", `http://x:${tok}@`);

    const wt = mkdtempSync(join(tmpdir(), "flare-wt-"));
    git(wt, "init", "-q", "-b", "main");
    writeFileSync(join(wt, "flare.yml"), "jobs: {}\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "c1");

    const anon = await gitAsync(wt, "ls-remote", base);
    expect(anon.ok).toBe(false);
    expect(anon.err).toMatch(/401|Authentication|could not read/i);
    expect((await gitAsync(wt, "push", "-q", remote("art_wrong"), "main")).ok).toBe(false);
    const ro = await gitAsync(wt, "push", "-q", remote(read.plaintext), "main");
    expect(ro.ok).toBe(false);
    expect(ro.err).toMatch(/403/);
    const pushed = await gitAsync(wt, "push", "-q", remote(created.token), "main");
    expect(pushed.err).toBe("");
    expect(pushed.ok).toBe(true);

    const clone = mkdtempSync(join(tmpdir(), "flare-clone-"));
    expect((await gitAsync(clone, "clone", "-q", remote(read.plaintext), "c")).ok).toBe(true);
    expect(git(join(clone, "c"), "log", "--format=%s")).toBe("c1\n");

    // The push landed on the run queue as a cf.artifacts.repo.pushed event.
    const db = new SqliteD1(join(state, "flare.db"));
    const row = await db.prepare("SELECT body FROM node_queue WHERE queue = 'flare-actions-runs'").first<{ body: string }>();
    expect(JSON.parse(row?.body ?? "{}")).toMatchObject({
      type: "cf.artifacts.repo.pushed",
      source: { type: "artifacts.repo", namespace: "ns", repoName: "demo" },
      payload: { ref: "refs/heads/main", before: "0".repeat(40) },
    });
    expect((await (await s.get("demo")).info()).lastPushAt).not.toBeNull();

    // ...and started the forge push workflow, which the server's durable
    // runner drives through the shared runForgePushWorkflow body.
    let wf: { status: string; output: string | null } | null = null;
    for (let i = 0; i < 40 && wf?.status !== "complete"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      wf = await db.prepare("SELECT status, output FROM node_wf_instances WHERE workflow = 'flare-forge-push'").first();
    }
    expect(wf?.status).toBe("complete");
    // No intent owns this repo, so the reconcile skips (it ran, end to end).
    expect(JSON.parse(wf?.output ?? "{}")).toMatchObject({ status: "skipped" });
    await server.close();
  }, 60_000);
});
