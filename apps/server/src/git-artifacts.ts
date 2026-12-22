// Artifacts on Node (plan F2): Cloudflare's Artifacts git namespace as
// bare repositories on disk, driven by the `git` CLI, implementing the
// `Artifacts` binding surface forge, tournaments, trains, the repos
// browser and seats call. Tokens (repo-scoped, read|write, TTL) are
// stored hash-only in SQLite; plaintext is shown once, like API tokens.
// `git-http.ts` serves the repos over authenticated smart HTTP.
//
// Every git call goes through execFile with an argv array (never a
// shell), names are validated before touching the filesystem, and refs
// are checked by git itself (`--end-of-options`) so no user string is
// ever parsed as an option.

import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SqliteD1 } from "./sqlite.ts";

const NAME_RE = /^[A-Za-z0-9_][\w.-]{0,99}$/;
const HASH_RE = /^[0-9a-f]{4,64}$/i;
const DEFAULT_TOKEN_TTL_SECONDS = 3600;
const MAX_TOKEN_TTL_SECONDS = 30 * 86400;

export class GitArtifactsError extends Error {
  readonly name = "ArtifactsError" as const;
  readonly code: ArtifactsErrorCode;
  readonly numericCode: number;
  constructor(code: ArtifactsErrorCode, message: string) {
    super(message);
    this.code = code;
    this.numericCode = code === "NOT_FOUND" ? 404 : code === "ALREADY_EXISTS" ? 409 : code.startsWith("INVALID") ? 400 : 500;
  }
}

interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export function runGit(args: string[], opts: { cwd?: string; input?: Buffer; env?: Record<string, string> } = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      args,
      {
        cwd: opts.cwd,
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...opts.env },
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
        resolve({ code, stdout: stdout ?? Buffer.alloc(0), stderr: String(stderr ?? "") });
      },
    );
    child.stdin?.on("error", () => undefined);
    if (opts.input) child.stdin?.end(opts.input);
  });
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function nowIso(): string {
  return new Date().toISOString();
}

const COMMIT_FMT = ["%H", "%T", "%P", "%an", "%ae", "%cn", "%ce", "%at", "%ct", "%B"].join("%x00") + "%x1e";

function parseCommits(out: Buffer): ArtifactsCommitMetadata[] {
  return out
    .toString("utf8")
    .split("\x1e")
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r.length > 0)
    .map((r) => {
      const [hash = "", treeHash = "", parents = "", an = "", ae = "", cn = "", ce = "", at = "0", ct = "0", ...msg] = r.split("\x00");
      return {
        hash,
        treeHash,
        message: msg.join("\x00").replace(/\n$/, ""),
        author: { name: an, email: ae },
        committer: { name: cn, email: ce },
        parents: parents ? parents.split(" ") : [],
        authoredAt: Number(at),
        committedAt: Number(ct),
      };
    });
}

function entryType(mode: string, objType: string): ArtifactsTreeEntryType {
  if (objType === "tree") return "tree";
  if (objType === "commit" || mode === "160000") return "gitlink";
  if (mode === "120000") return "symlink";
  if (mode === "100755") return "exec";
  return "blob";
}

export interface GitArtifactsOptions {
  root: string;
  db: SqliteD1;
  // Public base URL for remotes, e.g. https://ci.example.com (no slash).
  remoteBase: string;
  namespace: string;
}

export class GitArtifacts implements Artifacts {
  readonly root: string;
  private readonly db: SqliteD1;
  private readonly remoteBase: string;
  readonly namespace: string;

  constructor(opts: GitArtifactsOptions) {
    this.root = opts.root;
    this.db = opts.db;
    this.remoteBase = opts.remoteBase.replace(/\/+$/, "");
    this.namespace = opts.namespace;
    mkdirSync(this.root, { recursive: true });
    this.db.execSync(`CREATE TABLE IF NOT EXISTS node_git_tokens (
      id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    )`);
    this.db.execSync("CREATE INDEX IF NOT EXISTS idx_node_git_tokens_repo ON node_git_tokens(repo)");
  }

  static validName(name: string): boolean {
    return NAME_RE.test(name) && !name.endsWith(".git") && !name.includes("..");
  }

  pathFor(name: string): string {
    if (!GitArtifacts.validName(name)) throw new GitArtifactsError("INVALID_REPO_NAME", `invalid repo name: ${name.slice(0, 64)}`);
    return join(this.root, `${name}.git`);
  }

  remoteFor(name: string): string {
    return `${this.remoteBase}/git/${this.namespace}/${name}.git`;
  }

  exists(name: string): boolean {
    return GitArtifacts.validName(name) && existsSync(join(this.pathFor(name), "HEAD"));
  }

  private async setMeta(path: string, key: string, value: string): Promise<void> {
    await runGit(["config", "--file", join(path, "config"), `flare.${key}`, value]);
  }

  async getMeta(path: string, key: string): Promise<string | null> {
    const r = await runGit(["config", "--file", join(path, "config"), "--get", `flare.${key}`]);
    return r.code === 0 ? r.stdout.toString().trim() : null;
  }

  async markPushed(name: string): Promise<void> {
    await this.setMeta(this.pathFor(name), "lastpush", nowIso());
  }

  // Stamp metadata + receive config on a freshly made repo and mint its
  // creation token (create, import and fork all end here).
  async finalize(name: string, opts: { description?: string; readOnly?: boolean; source?: string }): Promise<ArtifactsCreateRepoResult> {
    const path = this.pathFor(name);
    await this.setMeta(path, "created", nowIso());
    await this.setMeta(path, "readonly", opts.readOnly ? "true" : "false");
    if (opts.description) await this.setMeta(path, "description", opts.description);
    if (opts.source) await this.setMeta(path, "source", opts.source);
    // Receive config: accept pushes over http-backend, keep history safe.
    await runGit(["config", "--file", join(path, "config"), "http.receivepack", opts.readOnly ? "false" : "true"]);
    await runGit(["config", "--file", join(path, "config"), "receive.denyNonFastForwards", "false"]);
    const handle = await this.get(name);
    const info = await handle.info();
    const token = await handle.createToken("write", DEFAULT_TOKEN_TTL_SECONDS);
    return { id: info.id, name, description: info.description, defaultBranch: info.defaultBranch, remote: info.remote, token: token.plaintext };
  }

  async create(name: string, opts: { readOnly?: boolean; description?: string; setDefaultBranch?: string } = {}): Promise<ArtifactsCreateRepoResult> {
    const path = this.pathFor(name);
    if (existsSync(path)) throw new GitArtifactsError("ALREADY_EXISTS", `repo ${name} exists`);
    const branch = opts.setDefaultBranch ?? "main";
    const r = await runGit(["init", "--bare", "--quiet", `--initial-branch=${branch}`, path]);
    if (r.code !== 0) throw new GitArtifactsError("INTERNAL_ERROR", r.stderr.slice(0, 300));
    return this.finalize(name, opts);
  }

  async get(name: string): Promise<ArtifactsRepo> {
    const path = this.pathFor(name);
    if (!existsSync(join(path, "HEAD"))) throw new GitArtifactsError("NOT_FOUND", `repo ${name} not found`);
    return new GitRepo(this, name, path, this.db);
  }

  async import(params: {
    source: { url: string; branch?: string; depth?: number };
    target: { name: string; opts?: { description?: string; readOnly?: boolean } };
  }): Promise<ArtifactsCreateRepoResult> {
    let url: URL;
    try {
      url = new URL(params.source.url);
    } catch {
      throw new GitArtifactsError("INVALID_URL", "invalid source url");
    }
    // Remote imports only over https (no file://, ssh, or ext:: helpers).
    if (url.protocol !== "https:") throw new GitArtifactsError("INVALID_URL", "source url must be https");
    const path = this.pathFor(params.target.name);
    if (existsSync(path)) throw new GitArtifactsError("ALREADY_EXISTS", `repo ${params.target.name} exists`);
    const args = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "clone", "--bare", "--quiet"];
    if (params.source.branch) args.push("--branch", params.source.branch, "--single-branch");
    if (params.source.depth && params.source.depth > 0) args.push("--depth", String(Math.floor(params.source.depth)));
    args.push("--", url.toString(), path);
    const r = await runGit(args);
    if (r.code !== 0) {
      rmSync(path, { recursive: true, force: true });
      const auth = /authentication|could not read Username|403|401/i.test(r.stderr);
      throw new GitArtifactsError(auth ? "REMOTE_AUTH_REQUIRED" : "UPSTREAM_UNAVAILABLE", r.stderr.slice(0, 300));
    }
    return this.finalize(params.target.name, { ...params.target.opts, source: url.toString() });
  }

  async list(opts: { limit?: number; cursor?: string } = {}): Promise<ArtifactsRepoListResult> {
    const names = readdirSync(this.root)
      .filter((d) => d.endsWith(".git"))
      .map((d) => d.slice(0, -4))
      .filter((n) => GitArtifacts.validName(n))
      .sort();
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
    const after = opts.cursor ? names.filter((n) => n > (opts.cursor ?? "")) : names;
    const page = after.slice(0, limit);
    const repos: Omit<ArtifactsRepoInfo, "remote">[] = [];
    for (const n of page) {
      const { remote, ...rest } = await (await this.get(n)).info();
      void remote;
      repos.push(rest);
    }
    return after.length > limit ? { repos, total: names.length, cursor: page[page.length - 1] } : { repos, total: names.length };
  }

  async delete(name: string): Promise<boolean> {
    const path = this.pathFor(name);
    if (!existsSync(path)) return false;
    rmSync(path, { recursive: true, force: true });
    await this.db.prepare("UPDATE node_git_tokens SET revoked = 1 WHERE repo = ?").bind(name).run();
    return true;
  }

  // Smart-HTTP auth: the repo a token unlocks and its scope, or null.
  async verifyToken(name: string, plaintext: string): Promise<"read" | "write" | null> {
    if (!plaintext || plaintext.length > 200) return null;
    const hash = sha256(plaintext);
    const row = await this.db
      .prepare("SELECT token_hash, scope, expires_at, revoked FROM node_git_tokens WHERE token_hash = ? AND repo = ?")
      .bind(hash, name)
      .first<{ token_hash: string; scope: string; expires_at: string; revoked: number }>();
    if (!row) return null;
    // Digest-then-compare (the lookup already matched; keep it timing-safe).
    if (!timingSafeEqual(Buffer.from(row.token_hash), Buffer.from(hash))) return null;
    if (row.revoked || Date.parse(row.expires_at) <= Date.now()) return null;
    return row.scope === "write" ? "write" : "read";
  }
}

class GitRepo implements ArtifactsRepo {
  private readonly ns: GitArtifacts;
  private readonly name: string;
  private readonly path: string;
  private readonly db: SqliteD1;

  constructor(ns: GitArtifacts, name: string, path: string, db: SqliteD1) {
    this.ns = ns;
    this.name = name;
    this.path = path;
    this.db = db;
  }

  [Symbol.dispose](): void {
    // Nothing held open between calls.
  }

  private git(args: string[]): Promise<GitResult> {
    return runGit(["--git-dir", this.path, ...args]);
  }

  async createToken(scope: "write" | "read" = "write", ttl: number = DEFAULT_TOKEN_TTL_SECONDS): Promise<ArtifactsCreateTokenResult> {
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TOKEN_TTL_SECONDS) throw new GitArtifactsError("INVALID_TTL", "ttl out of range");
    const plaintext = `art_${randomBytes(24).toString("base64url")}`;
    const id = `tok_${randomBytes(9).toString("hex")}`;
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    await this.db
      .prepare("INSERT INTO node_git_tokens (id, repo, token_hash, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, this.name, sha256(plaintext), scope, nowIso(), expiresAt)
      .run();
    return { id, plaintext, scope, expiresAt };
  }

  async listTokens(): Promise<ArtifactsTokenListResult> {
    const rows = await this.db
      .prepare("SELECT id, scope, created_at, expires_at, revoked FROM node_git_tokens WHERE repo = ? ORDER BY created_at")
      .bind(this.name)
      .all<{ id: string; scope: string; created_at: string; expires_at: string; revoked: number }>();
    const now = Date.now();
    const tokens: ArtifactsTokenInfo[] = rows.results.map((r) => ({
      id: r.id,
      scope: r.scope === "read" ? "read" : "write",
      state: r.revoked ? "revoked" : Date.parse(r.expires_at) <= now ? "expired" : "active",
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }));
    return { tokens, total: tokens.length };
  }

  async revokeToken(tokenOrId: string): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE node_git_tokens SET revoked = 1 WHERE repo = ? AND revoked = 0 AND (id = ? OR token_hash = ?)")
      .bind(this.name, tokenOrId, sha256(tokenOrId))
      .run();
    return res.meta.changes > 0;
  }

  async info(): Promise<ArtifactsRepoInfo> {
    const head = await this.git(["symbolic-ref", "--short", "HEAD"]);
    const created = (await this.ns.getMeta(this.path, "created")) ?? nowIso();
    const last = await this.ns.getMeta(this.path, "lastpush");
    return {
      id: this.name,
      name: this.name,
      description: await this.ns.getMeta(this.path, "description"),
      defaultBranch: head.code === 0 ? head.stdout.toString().trim() : "main",
      createdAt: created,
      updatedAt: last ?? created,
      lastPushAt: last,
      source: await this.ns.getMeta(this.path, "source"),
      readOnly: (await this.ns.getMeta(this.path, "readonly")) === "true",
      remote: this.ns.remoteFor(this.name),
    };
  }

  async readBlob(hash: string): Promise<Blob | null> {
    if (!HASH_RE.test(hash)) return null;
    const r = await this.git(["cat-file", "blob", hash]);
    return r.code === 0 ? new Blob([new Uint8Array(r.stdout)]) : null;
  }

  async readTree(hash: string): Promise<ArtifactsTreeEntry[] | null> {
    if (!HASH_RE.test(hash)) return null;
    const r = await this.git(["ls-tree", "-z", "--end-of-options", hash]);
    if (r.code !== 0) return null;
    return r.stdout
      .toString("utf8")
      .split("\x00")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t");
        const [mode = "", objType = "", objHash = ""] = line.slice(0, tab).split(" ");
        return { name: line.slice(tab + 1), mode, hash: objHash, type: entryType(mode, objType) };
      });
  }

  async readCommit(hash: string): Promise<ArtifactsCommitMetadata | null> {
    if (!HASH_RE.test(hash)) return null;
    const r = await this.git(["show", "-s", `--format=${COMMIT_FMT}`, "--end-of-options", `${hash}^{commit}`]);
    return r.code === 0 ? (parseCommits(r.stdout)[0] ?? null) : null;
  }

  async readFile(args: { ref: string; path: string }): Promise<Blob | null> {
    if (!args.ref || args.ref.startsWith("-") || args.path.startsWith("/")) return null;
    const r = await this.git(["cat-file", "blob", "--end-of-options", `${args.ref}:${args.path}`]);
    return r.code === 0 ? new Blob([new Uint8Array(r.stdout)]) : null;
  }

  async log(opts: { ref?: string; limit?: number; offset?: number } = {}): Promise<ArtifactsCommitMetadata[]> {
    const ref = opts.ref ?? "HEAD";
    if (ref.startsWith("-")) return [];
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 1000);
    const r = await this.git([
      "log", `--format=${COMMIT_FMT}`, `--max-count=${limit}`, `--skip=${Math.max(0, opts.offset ?? 0)}`, "--end-of-options", ref,
    ]);
    return r.code === 0 ? parseCommits(r.stdout) : [];
  }

  async fork(
    name: string,
    opts: { description?: string; readOnly?: boolean; defaultBranchOnly?: boolean } = {},
  ): Promise<ArtifactsCreateRepoResult> {
    const target = this.ns.pathFor(name);
    if (existsSync(target)) throw new GitArtifactsError("ALREADY_EXISTS", `repo ${name} exists`);
    const args = ["clone", "--bare", "--quiet", "--no-hardlinks"];
    if (opts.defaultBranchOnly) args.push("--single-branch");
    args.push("--", this.path, target);
    const r = await runGit(args);
    if (r.code !== 0) {
      rmSync(target, { recursive: true, force: true });
      throw new GitArtifactsError("INTERNAL_ERROR", r.stderr.slice(0, 300));
    }
    // A bare clone points `origin` at our path; forks are standalone.
    await runGit(["--git-dir", target, "remote", "remove", "origin"]);
    return this.ns.finalize(name, { description: opts.description, readOnly: opts.readOnly, source: this.ns.remoteFor(this.name) });
  }
}
