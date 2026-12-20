// Docker API allowlist proxy for seats (plan task 14). The server
// container never gets /var/run/docker.sock; it talks to this proxy
// (DOCKER_HOST=tcp://docker-proxy:2375 on the compose network), the only
// container that mounts the socket. A path-only proxy is not enough:
// "may create containers" includes `--privileged` or `-v /:/host`, which
// is root on the host. So beyond the path allowlist this proxy:
//   - checks every container create body: the configured seat image
//     only, label flare.seat=1, no privileged/host mounts/devices/added
//     capabilities/host namespaces, no-new-privileges set, memory and
//     pids limits present;
//   - lets start/stop/wait/inspect/exec/delete touch only containers
//     labelled flare.seat=1 (checked upstream per request);
//   - lets image pulls fetch only the seat image.
// Everything else (list, volumes, networks, build, system, swarm...) is
// refused with 403.

import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

export interface ProxyConfig {
  socketPath: string;
  // Seat image, as configured (FLARE_SEAT_IMAGE); creates and pulls must match.
  image: string;
  // Extra OCI runtimes a create may name (e.g. runsc); runc is always allowed.
  runtimes: string[];
}

type Decision = { ok: true; container?: string; exec?: string } | { ok: false; reason: string };

const VERSION = "(?:/v1\\.\\d+)?";
const ID = "([A-Za-z0-9][A-Za-z0-9_.-]{0,127})";
const ROUTES: { method: string; re: RegExp; kind: "open" | "create" | "container" | "exec" | "pull" | "image" }[] = [
  { method: "GET", re: new RegExp(`^${VERSION}/_ping$`), kind: "open" },
  { method: "HEAD", re: new RegExp(`^${VERSION}/_ping$`), kind: "open" },
  { method: "GET", re: new RegExp(`^${VERSION}/version$`), kind: "open" },
  { method: "POST", re: new RegExp(`^${VERSION}/containers/create$`), kind: "create" },
  { method: "POST", re: new RegExp(`^${VERSION}/containers/${ID}/(?:start|stop|kill|wait|exec)$`), kind: "container" },
  { method: "GET", re: new RegExp(`^${VERSION}/containers/${ID}/json$`), kind: "container" },
  { method: "DELETE", re: new RegExp(`^${VERSION}/containers/${ID}$`), kind: "container" },
  { method: "POST", re: new RegExp(`^${VERSION}/exec/${ID}/(?:start|resize)$`), kind: "exec" },
  { method: "GET", re: new RegExp(`^${VERSION}/exec/${ID}/json$`), kind: "exec" },
  { method: "POST", re: new RegExp(`^${VERSION}/images/create$`), kind: "pull" },
  { method: "GET", re: new RegExp(`^${VERSION}/images/(.+)/json$`), kind: "image" },
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function emptyish(v: unknown): boolean {
  return v === undefined || v === null || v === "" || v === false || (Array.isArray(v) && v.length === 0) || (isRecord(v) && Object.keys(v).length === 0);
}

// Pure: the create-body policy (exported for tests).
export function checkCreate(body: unknown, cfg: Pick<ProxyConfig, "image" | "runtimes">): string | null {
  if (!isRecord(body)) return "body must be a JSON object";
  if (body["Image"] !== cfg.image) return `image must be ${cfg.image}`;
  const labels = body["Labels"];
  if (!isRecord(labels) || labels["flare.seat"] !== "1") return "label flare.seat=1 is required";
  const host = isRecord(body["HostConfig"]) ? body["HostConfig"] : {};
  if (host["Privileged"] === true) return "privileged containers are not allowed";
  for (const k of ["Binds", "Mounts", "Devices", "DeviceRequests", "DeviceCgroupRules", "VolumesFrom", "CapAdd", "Links", "ExtraHosts"]) {
    if (!emptyish(host[k])) return `HostConfig.${k} is not allowed`;
  }
  for (const k of ["PidMode", "IpcMode", "UTSMode", "UsernsMode", "CgroupnsMode"]) {
    const v = host[k];
    if (typeof v === "string" && (v === "host" || v.startsWith("container:"))) return `HostConfig.${k}=${v} is not allowed`;
  }
  const net = host["NetworkMode"];
  if (!(net === undefined || net === "" || net === "default" || net === "bridge" || net === "none")) return `NetworkMode ${String(net)} is not allowed`;
  const runtime = host["Runtime"];
  if (!(runtime === undefined || runtime === "" || runtime === "runc" || (typeof runtime === "string" && cfg.runtimes.includes(runtime)))) {
    return `runtime ${String(runtime)} is not allowed`;
  }
  const sec = Array.isArray(host["SecurityOpt"]) ? host["SecurityOpt"].map(String) : [];
  if (!sec.some((s) => /^no-new-privileges(?:[:=]true)?$/.test(s))) return "no-new-privileges is required";
  if (sec.some((s) => /unconfined|label[:=]disable/.test(s))) return "unconfined security options are not allowed";
  if (!(typeof host["Memory"] === "number" && host["Memory"] > 0)) return "a memory limit is required";
  if (!(typeof host["PidsLimit"] === "number" && host["PidsLimit"] > 0)) return "a pids limit is required";
  return null;
}

// `fromImage=repo&tag=t` (or a digest) must name the seat image.
export function checkPull(search: URLSearchParams, image: string): string | null {
  const from = search.get("fromImage") ?? "";
  const tag = search.get("tag") ?? "";
  const ref = tag ? (tag.startsWith("sha256:") ? `${from}@${tag}` : `${from}:${tag}`) : from;
  const norm = (r: string) => r.replace(/^docker\.io\/(library\/)?/, "");
  return norm(ref) === norm(image) ? null : `only ${image} may be pulled`;
}

function upstream(cfg: ProxyConfig, method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const req = httpRequest({ socketPath: cfg.socketPath, method, path, headers: { host: "docker" } }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", () => resolve({ status: 502, body: "" }));
    req.end();
  });
}

async function isSeatContainer(cfg: ProxyConfig, id: string): Promise<boolean> {
  const r = await upstream(cfg, "GET", `/containers/${encodeURIComponent(id)}/json`);
  if (r.status !== 200) return false;
  try {
    const j = JSON.parse(r.body) as { Config?: { Labels?: Record<string, string> } };
    return j.Config?.Labels?.["flare.seat"] === "1";
  } catch {
    return false;
  }
}

async function isSeatExec(cfg: ProxyConfig, id: string): Promise<boolean> {
  const r = await upstream(cfg, "GET", `/exec/${encodeURIComponent(id)}/json`);
  if (r.status !== 200) return false;
  try {
    const j = JSON.parse(r.body) as { ContainerID?: string };
    return typeof j.ContainerID === "string" && (await isSeatContainer(cfg, j.ContainerID));
  } catch {
    return false;
  }
}

export async function decide(cfg: ProxyConfig, method: string, rawUrl: string, body: Buffer | null): Promise<Decision> {
  const url = new URL(rawUrl, "http://docker");
  for (const r of ROUTES) {
    if (r.method !== method) continue;
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    switch (r.kind) {
      case "open":
        return { ok: true };
      case "create": {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body?.toString() ?? "");
        } catch {
          return { ok: false, reason: "invalid JSON body" };
        }
        const why = checkCreate(parsed, cfg);
        return why ? { ok: false, reason: why } : { ok: true };
      }
      case "container":
        return (await isSeatContainer(cfg, m[1] ?? "")) ? { ok: true } : { ok: false, reason: "not a seat container" };
      case "exec":
        return (await isSeatExec(cfg, m[1] ?? "")) ? { ok: true } : { ok: false, reason: "not a seat exec" };
      case "pull": {
        const why = checkPull(url.searchParams, cfg.image);
        return why ? { ok: false, reason: why } : { ok: true };
      }
      case "image":
        return { ok: true };
    }
  }
  return { ok: false, reason: `${method} ${url.pathname} is not allowed` };
}

function readBody(req: IncomingMessage, cap: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > cap) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}

function log(level: string, msg: string, extra?: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, msg, component: "docker-proxy", ...extra }));
}

export function startDockerProxy(cfg: ProxyConfig, port: number, host = "0.0.0.0") {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const method = req.method ?? "GET";
      if (process.env.PROXY_DEBUG) log("debug", "request", { method, url: req.url });
      const body = method === "POST" || method === "PUT" ? await readBody(req, 1024 * 1024) : null;
      const d = await decide(cfg, method, req.url ?? "/", body);
      if (!d.ok) {
        log("warn", "denied", { method, url: req.url, reason: d.reason });
        res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ message: `flare docker proxy: ${d.reason}` }));
        return;
      }
      const headers = { ...req.headers };
      if (body) headers["content-length"] = String(body.length);
      delete headers["transfer-encoding"];
      const up = httpRequest({ socketPath: cfg.socketPath, method, path: req.url, headers }, (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        // Long-poll endpoints (wait) send headers first and the body much
        // later; the CLI blocks on those headers before calling start.
        res.flushHeaders();
        ur.pipe(res);
      });
      up.on("error", (e) => {
        if (!res.headersSent) res.writeHead(502);
        res.end(String(e));
      });
      up.end(body ?? undefined);
    })();
  });
  // Hijacked streams (exec start with Upgrade: tcp): same decision, then
  // a raw byte pipe to the daemon.
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    void (async () => {
      const method = req.method ?? "GET";
      // On an upgrade the request body arrives in `head` / the socket, so
      // it is forwarded raw; only exec/attach-style routes (decided by
      // path + upstream label checks, never by body) can match here.
      const d = await decide(cfg, method, req.url ?? "/", null);
      if (d.ok && /\/containers\/create$/.test(new URL(req.url ?? "/", "http://d").pathname)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      if (!d.ok) {
        log("warn", "denied", { method, url: req.url, reason: d.reason });
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      const up = connect(cfg.socketPath, () => {
        const lines = [`${method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i] ?? "";
          lines.push(`${k}: ${req.rawHeaders[i + 1] ?? ""}`);
        }
        up.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on("error", () => socket.destroy());
      socket.on("error", () => up.destroy());
    })();
  });
  server.listen(port, host);
  return server;
}
