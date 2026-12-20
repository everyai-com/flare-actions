// Runner presence + down alerts. Runners POST /v1/runners/heartbeat at
// start and on every health beat (default 5 min) as `<host>/<seat>`.
// The per-minute cron (production only) runs `presenceTick`, which sends
// exactly one notify message per state change:
//   - a seat goes quiet (no beat for SEAT_QUIET_MS) / comes back
//   - every seat on a host is quiet past HOST_DOWN_MS (VM down) / recovers
//   - a seat reports low disk / disk recovers
// State lives on the rows (`state`, `disk_state`, `runner_hosts.state`),
// so redelivered cron ticks cannot double-alert. Pure logic in
// `evaluatePresence` stays runtime-free for vitest.
import type { Db } from "./db";

export const SEAT_QUIET_MS = 11 * 60_000; // two missed 5-minute beats
export const HOST_DOWN_MS = 16 * 60_000;
export const PRUNE_AFTER_MS = 7 * 24 * 3_600_000;

export type DiskLow = Array<{ path: string; freeGb: number }>;

export interface PresenceRow {
  id: string;
  host: string;
  seat: string;
  version: string;
  labels: string;
  busy: number;
  disk_low: string;
  last_seen_at: string;
  state: string; // up | quiet
  disk_state: string; // ok | low
}

export interface HostRow {
  host: string;
  state: string; // up | down
}

export interface PresenceAlert {
  kind: "seat_quiet" | "seat_back" | "host_down" | "host_back" | "disk_low" | "disk_ok";
  target: string;
  subject: string;
  text: string;
}

export interface PresenceInput {
  host: string;
  seat: string;
  version: string;
  labels: string[];
  busy: boolean;
  diskLow: DiskLow;
}

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function parsePresenceBody(body: unknown): PresenceInput | string {
  if (!body || typeof body !== "object") return "body must be a JSON object";
  const b = body as Record<string, unknown>;
  const host = typeof b["host"] === "string" ? b["host"].trim() : "";
  const seat = typeof b["seat"] === "string" ? b["seat"].trim() : "";
  if (!NAME_RE.test(host)) return "host must be 1-64 chars [A-Za-z0-9._-]";
  if (!NAME_RE.test(seat)) return "seat must be 1-64 chars [A-Za-z0-9._-]";
  const version = typeof b["version"] === "string" ? b["version"].slice(0, 64) : "";
  const labels = Array.isArray(b["labels"])
    ? b["labels"].filter((l): l is string => typeof l === "string").slice(0, 32).map((l) => l.slice(0, 64))
    : [];
  const diskLow: DiskLow = [];
  if (Array.isArray(b["diskLow"])) {
    for (const d of b["diskLow"].slice(0, 16)) {
      if (!d || typeof d !== "object") continue;
      const r = d as Record<string, unknown>;
      if (typeof r["path"] !== "string") continue;
      const freeGb = typeof r["freeGb"] === "number" && Number.isFinite(r["freeGb"]) ? r["freeGb"] : 0;
      diskLow.push({ path: r["path"].slice(0, 256), freeGb });
    }
  }
  return { host, seat, version, labels, busy: b["busy"] === true, diskLow };
}

export async function recordPresence(db: Db, p: PresenceInput, now: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO runner_presence (id, host, seat, version, labels, busy, disk_low, last_seen_at, state, disk_state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'up', 'ok', ?)
       ON CONFLICT(id) DO UPDATE SET version = excluded.version, labels = excluded.labels,
         busy = excluded.busy, disk_low = excluded.disk_low, last_seen_at = excluded.last_seen_at`,
    )
    .bind(`${p.host}/${p.seat}`, p.host, p.seat, p.version, JSON.stringify(p.labels), p.busy ? 1 : 0, JSON.stringify(p.diskLow), now, now)
    .run();
}

export async function listPresence(db: Db): Promise<PresenceRow[]> {
  const { results } = await db
    .prepare(`SELECT id, host, seat, version, labels, busy, disk_low, last_seen_at, state, disk_state FROM runner_presence ORDER BY host, seat LIMIT 500`)
    .bind()
    .all<PresenceRow>();
  return results;
}

function parseDisk(raw: string): DiskLow {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as DiskLow) : [];
  } catch {
    return [];
  }
}

function ago(ms: number): string {
  return `${Math.round(ms / 60_000)} min`;
}

export function evaluatePresence(
  seats: PresenceRow[],
  hosts: HostRow[],
  nowMs: number,
): {
  seatStates: Array<{ id: string; state: string; disk_state: string }>;
  hostStates: HostRow[];
  alerts: PresenceAlert[];
} {
  const alerts: PresenceAlert[] = [];
  const seatStates: Array<{ id: string; state: string; disk_state: string }> = [];
  const byHost = new Map<string, PresenceRow[]>();
  for (const s of seats) {
    const age = nowMs - Date.parse(s.last_seen_at);
    const quiet = !(age < SEAT_QUIET_MS);
    const state = quiet ? "quiet" : "up";
    const disk = parseDisk(s.disk_low);
    // Disk only changes on a live beat; a quiet seat keeps its last state.
    const diskState = quiet ? s.disk_state : disk.length > 0 ? "low" : "ok";
    if (state !== s.state) {
      alerts.push(
        quiet
          ? { kind: "seat_quiet", target: s.id, subject: `Flare runner ${s.id} went quiet`, text: `Runner seat ${s.id} has not checked in for ${ago(age)} (last seen ${s.last_seen_at}). Check \`systemctl status flare-runner@${s.seat}\` on ${s.host}.` }
          : { kind: "seat_back", target: s.id, subject: `Flare runner ${s.id} is back`, text: `Runner seat ${s.id} is checking in again.` },
      );
    }
    if (diskState !== s.disk_state) {
      alerts.push(
        diskState === "low"
          ? { kind: "disk_low", target: s.id, subject: `Flare runner ${s.id}: low disk`, text: `Runner seat ${s.id} is refusing jobs on low disk: ${disk.map((d) => `${d.path} ${d.freeGb} GB free`).join(", ")}.` }
          : { kind: "disk_ok", target: s.id, subject: `Flare runner ${s.id}: disk recovered`, text: `Runner seat ${s.id} has enough free disk again.` },
      );
    }
    if (state !== s.state || diskState !== s.disk_state) seatStates.push({ id: s.id, state, disk_state: diskState });
    const list = byHost.get(s.host) ?? [];
    list.push(s);
    byHost.set(s.host, list);
  }
  const known = new Map(hosts.map((h) => [h.host, h.state]));
  const hostStates: HostRow[] = [];
  for (const [host, list] of byHost) {
    const newest = Math.max(...list.map((s) => Date.parse(s.last_seen_at)));
    const down = !(nowMs - newest < HOST_DOWN_MS);
    const state = down ? "down" : "up";
    const prev = known.get(host) ?? "up";
    if (state === prev) {
      if (!known.has(host)) hostStates.push({ host, state });
      continue;
    }
    hostStates.push({ host, state });
    alerts.push(
      down
        ? { kind: "host_down", target: host, subject: `Flare runner host ${host} is down`, text: `No seat on ${host} (${list.length} seat${list.length === 1 ? "" : "s"}) has checked in for ${ago(nowMs - newest)}. The VM may be down or unreachable.` }
        : { kind: "host_back", target: host, subject: `Flare runner host ${host} is back`, text: `Seats on ${host} are checking in again.` },
    );
  }
  return { seatStates, hostStates, alerts };
}

export async function presenceTick(
  db: Db,
  nowMs: number,
  send: (alert: PresenceAlert) => Promise<void>,
): Promise<{ alerts: number }> {
  const cutoff = new Date(nowMs - PRUNE_AFTER_MS).toISOString();
  await db.prepare(`DELETE FROM runner_presence WHERE last_seen_at < ?`).bind(cutoff).run();
  await db.prepare(`DELETE FROM runner_hosts WHERE host NOT IN (SELECT host FROM runner_presence)`).bind().run();
  const seats = await listPresence(db);
  const { results: hosts } = await db.prepare(`SELECT host, state FROM runner_hosts`).bind().all<HostRow>();
  const out = evaluatePresence(seats, hosts, nowMs);
  // Persist state before sending: a failed send must not re-alert every minute.
  for (const s of out.seatStates) {
    await db.prepare(`UPDATE runner_presence SET state = ?, disk_state = ? WHERE id = ?`).bind(s.state, s.disk_state, s.id).run();
  }
  for (const h of out.hostStates) {
    await db
      .prepare(`INSERT INTO runner_hosts (host, state) VALUES (?, ?) ON CONFLICT(host) DO UPDATE SET state = excluded.state`)
      .bind(h.host, h.state)
      .run();
  }
  for (const a of out.alerts) {
    try {
      await send(a);
    } catch {
      // best effort; notify audits its own failures
    }
  }
  return { alerts: out.alerts.length };
}
