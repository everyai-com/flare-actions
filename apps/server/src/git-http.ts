// Git smart HTTP for the Node Artifacts store (plan F2). Serves
//   /git/<namespace>/<repo>.git/{info/refs, git-upload-pack, git-receive-pack}
// through `git http-backend` (CGI), with auth always required: no
// anonymous read. Credentials are a repo token minted by createToken,
// sent as HTTP Basic (any username, token as password — what git
// clients send for https://x:<token>@host/... remotes) or Bearer.
// Read tokens clone/fetch; pushes need write. After a receive-pack the
// refs are diffed and each updated branch is reported as a
// `cf.artifacts.repo.pushed` event, the same envelope Cloudflare sends.

import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runGit, type GitArtifacts } from "./git-artifacts.ts";

export interface PushEvent {
  type: "cf.artifacts.repo.pushed";
  source: { type: "artifacts.repo"; namespace: string; repoName: string };
  payload: { ref: string; before: string; after: string };
}

const ROUTE_RE = /^\/git\/([\w.-]{1,100})\/([A-Za-z0-9_][\w.-]{0,99})\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const ZERO = "0".repeat(40);

export function isGitRequest(url: string | undefined): boolean {
  return (url ?? "").startsWith("/git/");
}

function credentials(req: IncomingMessage): string | null {
  const h = req.headers.authorization ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(h);
  if (bearer?.[1]) return bearer[1].trim();
  const basic = /^Basic\s+(.+)$/i.exec(h);
  if (!basic?.[1]) return null;
  const decoded = Buffer.from(basic[1], "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon >= 0 ? decoded.slice(colon + 1) : null;
}

async function refs(path: string): Promise<Map<string, string>> {
  const r = await runGit(["--git-dir", path, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"]);
  const out = new Map<string, string>();
  for (const line of r.stdout.toString().split("\n")) {
    const [ref, sha] = line.split(" ");
    if (ref && sha) out.set(ref, sha);
  }
  return out;
}

export function diffRefs(before: Map<string, string>, after: Map<string, string>): { ref: string; before: string; after: string }[] {
  const out: { ref: string; before: string; after: string }[] = [];
  for (const [ref, sha] of after) if (before.get(ref) !== sha) out.push({ ref, before: before.get(ref) ?? ZERO, after: sha });
  for (const [ref, sha] of before) if (!after.has(ref)) out.push({ ref, before: sha, after: ZERO });
  return out;
}

function deny(res: ServerResponse, status: number, message: string): void {
  const headers: Record<string, string> = { "content-type": "text/plain" };
  if (status === 401) headers["www-authenticate"] = 'Basic realm="flare-git", charset="UTF-8"';
  res.writeHead(status, headers).end(`${message}\n`);
}

export async function handleGitRequest(
  req: IncomingMessage,
  res: ServerResponse,
  store: GitArtifacts,
  onPush: (event: PushEvent) => Promise<void>,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://local");
  const m = ROUTE_RE.exec(url.pathname);
  if (!m || m[1] !== store.namespace) return deny(res, 404, "not found");
  const name = m[2] ?? "";
  const action = m[3] ?? "";
  const service = action === "info/refs" ? url.searchParams.get("service") : action;
  if (service !== "git-upload-pack" && service !== "git-receive-pack") return deny(res, 403, "dumb http is not supported");
  const needs: "read" | "write" = service === "git-receive-pack" ? "write" : "read";

  const token = credentials(req);
  if (!token) return deny(res, 401, "authentication required");
  // Unknown repos and bad tokens answer the same 401 (no existence oracle).
  const scope = store.exists(name) ? await store.verifyToken(name, token) : null;
  if (!scope) return deny(res, 401, "invalid or expired token");
  if (needs === "write" && scope !== "write") return deny(res, 403, "token is read-only");

  const path = store.pathFor(name);
  const before = needs === "write" && action === "git-receive-pack" ? await refs(path) : null;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_PROJECT_ROOT: store.root,
    GIT_HTTP_EXPORT_ALL: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH_INFO: `/${name}.git/${action}`,
    REQUEST_METHOD: req.method ?? "GET",
    QUERY_STRING: url.search.replace(/^\?/, ""),
    CONTENT_TYPE: req.headers["content-type"] ?? "",
    REMOTE_USER: "flare-token",
    REMOTE_ADDR: req.socket.remoteAddress ?? "",
  };
  if (req.headers["content-encoding"]) env.HTTP_CONTENT_ENCODING = String(req.headers["content-encoding"]);
  if (req.headers["git-protocol"]) env.GIT_PROTOCOL = String(req.headers["git-protocol"]);

  const child = spawn("git", ["http-backend"], { env, stdio: ["pipe", "pipe", "pipe"] });
  // The backend may exit before draining the request (bad pack, refused
  // push): an EPIPE on its stdin is expected then, never a crash.
  child.stdin.on("error", () => undefined);
  req.pipe(child.stdin);
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString()).length > 4096 && (stderr = stderr.slice(-4096)));

  // CGI response: headers, blank line, body (streamed through).
  let head = Buffer.alloc(0);
  let headersDone = false;
  child.stdout.on("data", (chunk: Buffer) => {
    if (headersDone) {
      res.write(chunk);
      return;
    }
    head = Buffer.concat([head, chunk]);
    const sep = head.indexOf("\r\n\r\n") >= 0 ? head.indexOf("\r\n\r\n") : head.indexOf("\n\n");
    if (sep < 0) return;
    const sepLen = head[sep] === 13 ? 4 : 2;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head.subarray(0, sep).toString().split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i < 0) continue;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (k.toLowerCase() === "status") status = Number.parseInt(v, 10) || 200;
      else headers[k] = v;
    }
    res.writeHead(status, headers);
    headersDone = true;
    const rest = head.subarray(sep + sepLen);
    if (rest.length) res.write(rest);
  });

  await new Promise<void>((resolve) => {
    child.on("close", (code) => {
      if (!headersDone) {
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
        res.end("git backend failed\n");
        console.log(JSON.stringify({ level: "error", msg: "git http-backend failed", code, stderr: stderr.slice(0, 500) }));
      } else res.end();
      resolve();
    });
  });

  if (before) {
    const changes = diffRefs(before, await refs(path));
    if (changes.length) await store.markPushed(name);
    for (const c of changes) {
      if (c.after === ZERO) continue; // Deletions are not pushes (CF skips them too).
      await onPush({
        type: "cf.artifacts.repo.pushed",
        source: { type: "artifacts.repo", namespace: store.namespace, repoName: name },
        payload: c,
      });
    }
  }
}
