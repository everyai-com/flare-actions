import { emitRunTerminal, runDurationMs } from "./analytics";
import { basinRunTerminal, sendBasin, type BasinSink } from "./basin";
import { capNeedsContext, type NeedsContext } from "../../../packages/runner-sdk/src/outputs";
import { readJobSpec } from "./pipeline";
import { parsePausedRepos, SETTING_KEYS } from "./settings";
import { ACTIONS_LIST_USD_PER_MIN } from "./cost";
import { labelsMatch, splitLabels } from "./fairness";
import { deleteJobLogIndex } from "./search";
import { storeReceiptForRun } from "./attestation";
import { parseCloudEntitlements, recordRunSpend } from "./cloud";

export interface RunRow {
  id: string;
  repo: string;
  sha: string;
  event: string;
  installation_id: number | null;
  profile: string | null;
  branch: string;
  source: string | null;
  pipeline_source: string;
  changed_files: string;
  pr_number: number | null;
  pr_comment_id: number | null;
  heal_branch: string | null;
  heal_pr_url: string | null;
  attested_by: string | null;
  agent: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface HealClaimRow {
  run_id: string;
  job_id: string;
  status: string;
  branch: string | null;
  pr_url: string | null;
  created_at: string;
}

export interface JobRow {
  id: string;
  run_id: string;
  status: string;
  log: string;
  name: string;
  definition: string;
  result: string;
  triage: string;
  labels: string;
  priority: number;
  attempts: number;
  started_at: string | null;
  finished_at: string | null;
  retained_until: string | null;
  prior_ms: number;
  // Compute ms of earlier attempts (retries/reruns) still owed to metering.
  billed_ms?: number;
  created_at: string;
  updated_at: string;
}

// Retain-on-failure: a failed seat kept alive for debugging records its
// destroy deadline on the job row (NULL clears). Discovery for the
// dashboard, digest, and CLI; the seat DO alarm enforces the deadline.
export async function markJobRetained(db: Db, id: string, untilIso: string | null): Promise<void> {
  await db.prepare("UPDATE jobs SET retained_until = ?, updated_at = ? WHERE id = ?").bind(untilIso, nowIso(), id).run();
}

export interface SeatSnapshotRow {
  image: string;
  repo: string;
  snapshot_id: string;
  job_id: string;
  created_at: string;
  last_used_at: string;
}

export async function getSeatSnapshot(db: Db, image: string, repo: string): Promise<SeatSnapshotRow | null> {
  return db
    .prepare("SELECT * FROM seat_snapshots WHERE image = ? AND repo = ?")
    .bind(image, repo)
    .first<SeatSnapshotRow>();
}

export async function saveSeatSnapshot(
  db: Db,
  input: { image: string; repo: string; snapshotId: string; jobId: string },
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      "INSERT INTO seat_snapshots (image, repo, snapshot_id, job_id, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(image, repo) DO UPDATE SET snapshot_id = excluded.snapshot_id, job_id = excluded.job_id, created_at = excluded.created_at, last_used_at = excluded.last_used_at",
    )
    .bind(input.image, input.repo, input.snapshotId, input.jobId, now, now)
    .run();
}

export async function touchSeatSnapshot(db: Db, image: string, repo: string): Promise<void> {
  await db.prepare("UPDATE seat_snapshots SET last_used_at = ? WHERE image = ? AND repo = ?").bind(nowIso(), image, repo).run();
}

export async function deleteSeatSnapshot(db: Db, image: string, repo: string): Promise<void> {
  await db.prepare("DELETE FROM seat_snapshots WHERE image = ? AND repo = ?").bind(image, repo).run();
}

// Snapshots idle longer than this are never restored: the platform TTL is
// 30 days, and the 5-day margin keeps boots from chasing ghosts. Shared
// with the seats worker (restore gate) and the webhook sweep (prune).
export const SEAT_SNAPSHOT_MAX_AGE_MS = 25 * 86400000;

// Snapshots idle past the restore horizon are already gone server-side;
// prune their rows so boots never chase ghosts. Bounded per pass.
export async function pruneSeatSnapshots(db: Db, beforeIso: string, limit = 200): Promise<number> {
  const res = (await db
    .prepare("DELETE FROM seat_snapshots WHERE last_used_at < ? LIMIT ?")
    .bind(beforeIso, limit)
    .run()) as { meta?: { changes?: number } };
  return res?.meta?.changes ?? 0;
}

export interface EgressRow {
  job_id: string;
  run_id: string;
  host: string;
  req_bytes: number;
  resp_bytes: number;
}

// One row per (job, host); a re-recorded job replaces its rows. Hosts are
// capped so a chatty sandbox cannot blow D1's bound-parameter budget.
export const MAX_EGRESS_HOSTS = 100;

export async function saveJobEgress(
  db: Db,
  jobId: string,
  runId: string,
  rows: { host: string; reqBytes: number; respBytes: number }[],
): Promise<void> {
  await db.prepare("DELETE FROM job_egress WHERE job_id = ?").bind(jobId).run();
  const capped = rows.slice(0, MAX_EGRESS_HOSTS);
  for (let i = 0; i < capped.length; i += 10) {
    const chunk = capped.slice(i, i + 10);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?)").join(", ");
    const binds: (string | number)[] = [];
    for (const r of chunk) binds.push(jobId, runId, r.host.slice(0, 255), Math.floor(r.reqBytes), Math.floor(r.respBytes));
    await db.prepare(`INSERT INTO job_egress (job_id, run_id, host, req_bytes, resp_bytes) VALUES ${placeholders}`).bind(...binds).run();
  }
}

export async function getRunEgress(db: Db, runId: string): Promise<EgressRow[]> {
  const res = await db
    .prepare("SELECT * FROM job_egress WHERE run_id = ? ORDER BY resp_bytes DESC LIMIT 500")
    .bind(runId)
    .all<EgressRow>();
  return res.results;
}

export async function setJobTriage(db: Db, id: string, triage: string): Promise<void> {
  await db
    .prepare("UPDATE jobs SET triage = ?, updated_at = ? WHERE id = ?")
    .bind(triage, nowIso(), id)
    .run();
}

export type Db = {
  prepare(query: string): {
    bind(...values: unknown[]): {
      all<T>(): Promise<{ results: T[] }>;
      first<T>(column?: string): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
};

export function nowIso(): string {
  return new Date().toISOString();
}

export const TERMINAL_STATUSES = ["success", "failure", "error", "cancelled", "skipped"];
export const FAILED_STATUSES = ["failure", "error", "cancelled", "skipped"];

export function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export { labelsMatch, splitLabels };

export async function createRun(
  db: Db,
  run: {
    id: string;
    repo: string;
    sha: string;
    event: string;
    installationId: number | null;
    profile?: string | null;
    branch?: string;
    source?: string | null;
    pipelineSource?: string;
    changedFiles?: string;
    prNumber?: number | null;
    agent?: string;
  },
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      "INSERT INTO runs (id, repo, sha, event, installation_id, profile, branch, source, pipeline_source, changed_files, pr_number, pr_comment_id, agent, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'queued', ?, ?)",
    )
    .bind(
      run.id,
      run.repo,
      run.sha,
      run.event,
      run.installationId,
      run.profile ?? null,
      run.branch ?? "",
      run.source ?? null,
      run.pipelineSource ?? "",
      run.changedFiles ?? "",
      run.prNumber ?? null,
      run.agent ?? "",
      now,
      now,
    )
    .run();
}

export async function getRun(db: Db, id: string): Promise<RunRow | null> {
  return db.prepare("SELECT * FROM runs WHERE id = ?").bind(id).first<RunRow>();
}

// Token allowlist as SQL over a repo column: exact entries via IN,
// `org/*` entries via a prefix LIKE. Both sides compare lowercased —
// stored repos keep GitHub's canonical case, so a case-sensitive IN
// would silently hide rows from a token the API gate (case-insensitive
// tokens.reposAllow) accepts. LIKE metacharacters are escaped (`_` is
// in the org charset, so `my_org/*` must not match `myXorg/y`).
// Returns the parenthesized OR group plus binds; callers splice it
// after WHERE or AND. Empty list = no filter.
export function repoAllowSql(allowedRepos: string[], column: string): { clause: string; binds: string[] } {
  const exact = allowedRepos.filter((r) => !r.endsWith("/*"));
  const orgs = allowedRepos.filter((r) => r.endsWith("/*")).map((r) => r.slice(0, -2).toLowerCase());
  const parts: string[] = [];
  const binds: string[] = [];
  if (exact.length > 0) {
    parts.push(`lower(${column}) IN (${exact.map(() => "?").join(", ")})`);
    binds.push(...exact.map((r) => r.toLowerCase()));
  }
  for (const org of orgs) {
    parts.push(`lower(${column}) LIKE ? ESCAPE '\\'`);
    binds.push(`${org.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")}/%`);
  }
  if (parts.length === 0) return { clause: "", binds: [] };
  return { clause: `(${parts.join(" OR ")})`, binds };
}

export async function listRuns(
  db: Db,
  limit = 50,
  offset = 0,
  allowedRepos: string[] = [],
  agent?: string,
  repo?: string,
): Promise<RunRow[]> {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  const scope = repoAllowSql(allowedRepos, "repo");
  if (scope.clause) {
    clauses.push(scope.clause);
    binds.push(...scope.binds);
  }
  if (agent) {
    clauses.push("agent = ?");
    binds.push(agent);
  }
  if (repo) {
    clauses.push("repo = ?");
    binds.push(repo);
  }
  const filter = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const res = await db
    .prepare(`SELECT * FROM runs${filter} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, limit, offset)
    .all<RunRow>();
  return res.results;
}

export async function updateRunStatus(db: Db, id: string, status: string): Promise<void> {
  await db
    .prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?")
    .bind(status, nowIso(), id)
    .run();
}

// Self-heal bookkeeping (see heal.ts). The claim is the dedupe: one
// row per run, claimed atomically, so concurrent failure callbacks
// cannot open duplicate heal PRs.
export async function claimHealAttempt(db: Db, runId: string, jobId: string): Promise<boolean> {
  const res = (await db
    .prepare("INSERT OR IGNORE INTO heal_claims (run_id, job_id, status, created_at) VALUES (?, ?, 'pending', ?)")
    .bind(runId, jobId, nowIso())
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function listPendingHealClaims(db: Db, limit = 2): Promise<HealClaimRow[]> {
  const res = await db
    .prepare("SELECT * FROM heal_claims WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?")
    .bind(limit)
    .all<HealClaimRow>();
  return res.results;
}

export async function setHealClaimResult(
  db: Db,
  runId: string,
  status: "done" | "failed" | "skipped",
  branch?: string,
  prUrl?: string,
): Promise<void> {
  await db
    .prepare("UPDATE heal_claims SET status = ?, branch = ?, pr_url = ? WHERE run_id = ?")
    .bind(status, branch ?? null, prUrl ?? null, runId)
    .run();
}

export async function setRunHeal(db: Db, runId: string, branch: string, prUrl: string): Promise<void> {
  await db
    .prepare("UPDATE runs SET heal_branch = ?, heal_pr_url = ?, updated_at = ? WHERE id = ?")
    .bind(branch, prUrl, nowIso(), runId)
    .run();
}

// Recompute a run's status from its jobs: running wins, then queued /
// blocked, then failure, then success; all-skipped/cancelled rolls up
// to cancelled so re-runs and fan-out settle correctly.
export async function rollupRunStatus(
  db: Db,
  runId: string,
  analytics?: AnalyticsEngineDataset,
  basin?: BasinSink,
  cloud?: { hosted: boolean },
): Promise<string> {
  const jobs = await getJobsForRun(db, runId);
  let status: string;
  if (jobs.length === 0) {
    status = "queued";
  } else if (jobs.some((j) => j.status === "running")) {
    status = "running";
  } else if (jobs.some((j) => j.status === "queued" || j.status === "blocked")) {
    status = "queued";
  } else if (jobs.some((j) => j.status === "failure" || j.status === "error")) {
    status = "failure";
  } else if (jobs.every((j) => j.status === "cancelled" || j.status === "skipped")) {
    status = "cancelled";
  } else {
    status = "success";
  }
  await updateRunStatus(db, runId, status);
  // Attestation: a terminal success/failure files a verdict receipt so
  // an identical later dispatch short-circuits. Best-effort — a
  // receipt write must never fail a status update — and idempotent
  // (success upgrades a stored failure, anything else is a no-op).
  if (status === "success" || status === "failure") {
    await storeReceiptForRun(db, runId, jobs, status).catch(() => undefined);
  }
  // Flare Cloud metering: exactly-once spend for a terminal run.
  // The hosted bit is the only env input; OSS callers omit it and
  // pay zero extra queries, and metering defaults off even when
  // hosted. Best-effort — a ledger write must never fail a rollup.
  if (cloud?.hosted && isTerminal(status)) {
    const metered = await getSetting(db, SETTING_KEYS.cloudMetering).catch(() => null);
    if (metered === "on") await recordRunSpend(db, runId, jobs);
  }
  // At-least-once run.terminal event (queries dedupe by run_id): only
  // terminal rollups pay the extra read, and only when bound. The
  // Basin copy rides the same read so the hot and cold paths agree.
  if ((analytics || basin) && isTerminal(status)) {
    const run = await getRun(db, runId).catch(() => null);
    if (run) {
      if (analytics) {
        emitRunTerminal(analytics, {
          repo: run.repo,
          runId,
          event: run.event,
          status,
          durationMs: runDurationMs(jobs),
          jobCount: jobs.length,
        });
      }
      if (basin) {
        sendBasin(basin, basinRunTerminal({
          repo: run.repo,
          runId,
          event: run.event,
          status,
          durationMs: runDurationMs(jobs),
          jobCount: jobs.length,
        }));
      }
    }
  }
  return status;
}

export async function createJob(
  db: Db,
  id: string,
  runId: string,
  opts?: { name?: string; definition?: string; labels?: string; status?: string; priority?: number; priorMs?: number },
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      "INSERT INTO jobs (id, run_id, status, log, name, definition, result, labels, priority, prior_ms, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, '', ?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      runId,
      opts?.status ?? "queued",
      opts?.name ?? "",
      opts?.definition ?? "",
      opts?.labels ?? "",
      opts?.priority ?? 0,
      opts?.priorMs ?? 0,
      now,
      now,
    )
    .run();
}

export async function getJob(db: Db, id: string): Promise<JobRow | null> {
  return db.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first<JobRow>();
}

export type JobWithRun = JobRow & { repo: string; sha: string };

export async function getJobWithRun(db: Db, id: string): Promise<JobWithRun | null> {
  return db
    .prepare("SELECT j.*, r.repo, r.sha FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.id = ?")
    .bind(id)
    .first<JobWithRun>();
}

// Retry accounting: attempts counts retries already used.
export async function bumpJobAttempt(db: Db, id: string): Promise<void> {
  await db.prepare("UPDATE jobs SET attempts = attempts + 1, updated_at = ? WHERE id = ?").bind(nowIso(), id).run();
}

export async function jobExists(db: Db, id: string): Promise<boolean> {
  const row = await db.prepare("SELECT id FROM jobs WHERE id = ?").bind(id).first<{ id: string }>();
  return row !== null;
}

export async function getJobsForRun(db: Db, runId: string): Promise<JobRow[]> {
  const res = await db
    .prepare("SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at ASC")
    .bind(runId)
    .all<JobRow>();
  return res.results;
}

function needResultForStatus(status: string): string {
  if (status === "success") return "success";
  if (status === "cancelled") return "cancelled";
  if (status === "skipped") return "skipped";
  // failure, error, and anything unsettled (a rerun racing the claim):
  // fail closed so success-gated consumers skip.
  return "failure";
}

function needOutputsForResult(result: string | null): Record<string, string> {
  if (!result) return {};
  try {
    const parsed = JSON.parse(result) as { outputs?: unknown };
    if (typeof parsed !== "object" || parsed === null || !isRecordOutputs(parsed.outputs)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.outputs)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function isRecordOutputs(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function worstNeedResult(results: string[]): string {
  if (results.includes("failure")) return "failure";
  if (results.includes("cancelled")) return "cancelled";
  if (results.includes("skipped")) return "skipped";
  return "success";
}

// Settled needs for one consumer: results + resolved outputs per
// declared base, capped for claim payloads. Matrix/shard bases (many
// cells, one name) report a worst-of result with NO outputs —
// cell outputs are ambiguous under one name, so they stay absent
// with a warning instead of picking a silent winner.
export function buildNeedsContext(
  siblings: { base: string; status: string; result: string | null }[],
  bases: string[],
): { needs: NeedsContext; truncated: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const raw: NeedsContext = {};
  for (const base of bases) {
    const cells = siblings.filter((s) => s.base === base);
    if (cells.length === 0) continue;
    const result = worstNeedResult(cells.map((c) => needResultForStatus(c.status)));
    if (cells.length > 1) {
      warnings.push(`needs.${base} has ${cells.length} cells; outputs need a single job (result ${result} only)`);
      raw[base] = { result, outputs: {} };
      continue;
    }
    const only = cells[0] as { base: string; status: string; result: string | null };
    raw[base] = { result, outputs: needOutputsForResult(only.result) };
  }
  const capped = capNeedsContext(raw);
  return { needs: capped.needs, truncated: capped.truncated, warnings };
}

// A row replaced by a silent-job re-run (finish.ts recoverSilentJobs):
// skipped, with its replacement's id in `result`. Needs contexts and
// promotion read the replacement instead, so a dependent never sees
// `skipped` for a job whose re-run succeeded.
export function supersededResult(byId: string): string {
  return JSON.stringify({ superseded_by: byId });
}
export function isSupersededJob(row: { status: string; result?: string | null }): boolean {
  return row.status === "skipped" && (row.result ?? "").startsWith('{"superseded_by":');
}

// Claim/lane helper: read the run's jobs and build the consumer's
// needs context. One query, shared by the BYO claim, seats, and tests.
export async function readNeedsContext(
  db: Db,
  runId: string,
  bases: string[],
): Promise<{ needs: NeedsContext; truncated: boolean; warnings: string[] }> {
  if (bases.length === 0) return { needs: {}, truncated: false, warnings: [] };
  const rows = (await getJobsForRun(db, runId)).filter((r) => !isSupersededJob(r));
  return buildNeedsContext(
    rows.map((r) => ({ base: readJobSpec(r.definition, r.name).base, status: r.status, result: r.result ?? null })),
    bases,
  );
}

// Atomic claim: exactly one executor (runner or seat) wins a job. The
// conditional UPDATE plus the changed-row check close the read-then-act
// race between concurrent pollers.
// `maxRunning` (hosted plan cap) folds the concurrency check into the
// same statement, so concurrent claimers can never overrun the cap.
export async function claimJob(db: Db, id: string, maxRunning: number | null = null): Promise<boolean> {
  const capped = maxRunning !== null;
  const res = (await db
    .prepare(
      "UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND status = 'queued'" +
        (capped ? " AND (SELECT COUNT(*) FROM jobs WHERE status = 'running') < ?" : ""),
    )
    .bind(nowIso(), nowIso(), id, ...(capped ? [maxRunning] : []))
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

// Hosted plan's concurrent-job cap (D1 cloud_entitlements), or null
// for unlimited. Callers gate on the env-only hosted bit first, so
// self-hosted deploys never pay this read.
export async function cloudRunningCap(db: Db): Promise<number | null> {
  const raw = await getSetting(db, SETTING_KEYS.cloudEntitlements).catch(() => null);
  return parseCloudEntitlements(raw).maxConcurrentJobs;
}

export async function countRunningJobs(db: Db): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").bind().first<{ n: number }>();
  return row?.n ?? 0;
}

// Append one line to a job's log without touching its status.
// Seats mirror progress here so a crash or release never leaves a
// blank log: the row always shows how far execution got.
export async function appendJobLog(db: Db, id: string, text: string): Promise<void> {
  await db
    .prepare("UPDATE jobs SET log = COALESCE(log, '') || ?, updated_at = ? WHERE id = ?")
    .bind(text, nowIso(), id)
    .run();
}

// Whole ms from started_at to the bound end time (first `?`), never
// negative; a never-started attempt contributes nothing.
const ELAPSED_MS_SQL =
  "CASE WHEN started_at IS NULL THEN 0 ELSE MAX(0, CAST(ROUND((julianday(?) - julianday(started_at)) * 86400000) AS INTEGER)) END";

// Release a job back to the queue (seat fallback: something this
// executor can't do — a BYO runner may still take it). True when the
// job was actually running (a concurrent finish wins the race).
// `bill` folds the released attempt's elapsed time into billed_ms so
// metering still charges it (failed attempts before a retry). Seat
// fallbacks and dead-executor requeues pass false: those are platform
// faults, not compute the customer chose to spend.
export async function releaseJob(db: Db, id: string, opts: { bill?: boolean } = {}): Promise<boolean> {
  const now = nowIso();
  const res = (await (opts.bill
    ? db
        .prepare(
          `UPDATE jobs SET status = 'queued',
             billed_ms = billed_ms + ${ELAPSED_MS_SQL},
             started_at = NULL, updated_at = ? WHERE id = ? AND status = 'running'`,
        )
        .bind(now, now, id)
    : db
        .prepare("UPDATE jobs SET status = 'queued', started_at = NULL, updated_at = ? WHERE id = ? AND status = 'running'")
        .bind(now, id)
  ).run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

// Executor heartbeat: proves a running job still has a live executor.
export async function touchJob(db: Db, id: string): Promise<boolean> {
  const res = (await db
    .prepare("UPDATE jobs SET updated_at = ? WHERE id = ? AND status = 'running'")
    .bind(nowIso(), id)
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

const ADMIN_CLAIM_KEY = "admin_claim";

// One winner, ever. Admin claimers (email bootstrap, first GitHub
// login) race across two kinds; each does a read-then-write that two
// concurrent first requests can both pass. This marker insert is the
// single atomic gate: exactly one caller ever gets true.
export async function claimAdminMarker(db: Db): Promise<boolean> {
  const res = (await db
    .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO NOTHING")
    .bind(ADMIN_CLAIM_KEY, nowIso())
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

// Roll back a won claim whose account write failed, so a transient
// error cannot brick a fresh deploy into an unclaimable state.
export async function releaseAdminMarker(db: Db): Promise<void> {
  await db.prepare("DELETE FROM app_settings WHERE key = ?").bind(ADMIN_CLAIM_KEY).run();
}

export async function isAdminMarkerClaimed(db: Db): Promise<boolean> {
  const row = await db.prepare("SELECT key FROM app_settings WHERE key = ?").bind(ADMIN_CLAIM_KEY).first<{ key: string }>();
  return row !== null;
}

export interface StaleJobRow {
  id: string;
  run_id: string;
  name: string;
  repo: string;
  sha: string;
}

// Jobs claimed running but quiet past the cutoff: no heartbeat, no
// progress log, no status. Bounded per pass.
export async function listStaleRunningJobs(db: Db, cutoffIso: string, limit = 50): Promise<StaleJobRow[]> {
  const res = await db
    .prepare(
      `SELECT j.id, j.run_id, j.name, r.repo, r.sha FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE j.status = 'running' AND j.updated_at < ? ORDER BY j.updated_at ASC LIMIT ?`,
    )
    .bind(cutoffIso, limit)
    .all<StaleJobRow>();
  return res.results;
}

const CLAIM_PAGE_SIZE = 25;
// Bounded per poll: enough to look past a backlog of label-mismatched
// jobs without letting one poll walk an unbounded queue.
const CLAIM_MAX_SCAN = 200;

// Webhook idempotency: GitHub retries (and manual redeliveries) carry the
// same X-GitHub-Delivery UUID. First claim wins; a duplicate is a no-op.
export async function claimWebhookDelivery(db: Db, id: string): Promise<boolean> {
  const res = (await db
    .prepare("INSERT INTO webhook_deliveries (id, created_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING")
    .bind(id, nowIso())
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function pruneWebhookDeliveries(db: Db, maxAgeHours = 24): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeHours * 3600000).toISOString();
  const res = (await db.prepare("DELETE FROM webhook_deliveries WHERE created_at < ?").bind(cutoff).run()) as {
    meta?: { changes?: number };
  };
  return res?.meta?.changes ?? 0;
}

// One PR comment per run, updated in place as the run progresses.
export async function setRunPrComment(db: Db, runId: string, commentId: number): Promise<void> {
  await db.prepare("UPDATE runs SET pr_comment_id = ? WHERE id = ?").bind(commentId, runId).run();
}

export type JobWithSource = JobRow & {
  repo: string;
  sha: string;
  source: string | null;
  branch: string | null;
  changed_files: string | null;
  agent: string;
};

// Poll-and-claim loop: walk matching queued jobs highest-priority-first
// (then oldest-first) until one claim wins or the scan budget runs out.
// Keyset pagination on (priority, created_at, id) instead of OFFSET:
// concurrent claims above the cursor cannot cause a job to be skipped,
// and a fixed window (the old LIMIT 10) could starve every runner
// behind jobs only other labels can take. Priority lets an agent's
// verify loop jump ahead of batch work.
export async function claimNextJob(
  db: Db,
  runnerLabels: string[] = [],
  allowedRepos: string[] = [],
  opts: { fairSharePerRepo?: number; fairSharePerAgent?: number; maxRunning?: number | null } = {},
): Promise<JobWithSource | null> {
  // Hosted plan saturated: nothing to scan (claimJob re-checks atomically).
  const maxRunning = opts.maxRunning ?? null;
  if (maxRunning !== null && (await countRunningJobs(db)) >= maxRunning) return null;
  // Artifacts runs execute seats-only (BYO runners check out from GitHub
  // and cannot reach Artifacts remotes), so both scans below exclude
  // event 'artifacts' in SQL. Seats claim their woken jobs by id.
  const noArtifacts = `AND r.event != 'artifacts'`;
  // Repo-scoped tokens only claim jobs from their repos (empty = all).
  const scope = repoAllowSql(allowedRepos, "r.repo");
  const repoFilter = scope.clause ? ` AND ${scope.clause}` : "";
  // Fair share: skip repos already at their running cap so one tenant's
  // burst cannot starve the shared poll pool. Best-effort snapshot —
  // concurrent claims can still overrun by a job, which is fine.
  const cap = opts.fairSharePerRepo ?? 0;
  const runningByRepo = new Map<string, number>();
  if (cap > 0) {
    const counts = await db
      .prepare("SELECT r.repo AS repo, COUNT(*) AS c FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.status = 'running' GROUP BY r.repo")
      .bind()
      .all<{ repo: string; c: number }>();
    for (const row of counts.results) runningByRepo.set(row.repo, row.c);
  }
  // Per-agent cap: same idea keyed on the run's agent tag. Untagged
  // runs ('') bypass it — humans and webhooks are never throttled by
  // an agent's burst.
  const agentCap = opts.fairSharePerAgent ?? 0;
  const runningByAgent = new Map<string, number>();
  if (agentCap > 0) {
    const counts = await db
      .prepare("SELECT r.agent AS agent, COUNT(*) AS c FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.status = 'running' AND r.agent != '' GROUP BY r.agent")
      .bind()
      .all<{ agent: string; c: number }>();
    for (const row of counts.results) runningByAgent.set(row.agent, row.c);
  }
  let afterPriority = 0;
  let afterPriorMs = 0;
  let afterCreated: string | null = null;
  let afterId = "";
  let scanned = 0;
  while (scanned < CLAIM_MAX_SCAN) {
    const res: { results: JobWithSource[] } =
      afterCreated === null
        ? await db
            .prepare(
              `SELECT j.*, r.repo, r.sha, r.source, r.branch, r.changed_files, r.agent FROM jobs j JOIN runs r ON r.id = j.run_id
               WHERE j.status = 'queued'${repoFilter} ${noArtifacts} ORDER BY j.priority DESC, j.prior_ms DESC, j.created_at ASC, j.id ASC LIMIT ?`,
            )
            .bind(...scope.binds, CLAIM_PAGE_SIZE)
            .all<JobWithSource>()
        : await db
            .prepare(
              `SELECT j.*, r.repo, r.sha, r.source, r.branch, r.changed_files, r.agent FROM jobs j JOIN runs r ON r.id = j.run_id
               WHERE j.status = 'queued'${repoFilter} ${noArtifacts} AND (j.priority < ? OR (j.priority = ? AND (j.prior_ms < ? OR (j.prior_ms = ? AND (j.created_at > ? OR (j.created_at = ? AND j.id > ?))))))
               ORDER BY j.priority DESC, j.prior_ms DESC, j.created_at ASC, j.id ASC LIMIT ?`,
            )
            .bind(...scope.binds, afterPriority, afterPriority, afterPriorMs, afterPriorMs, afterCreated, afterCreated, afterId, CLAIM_PAGE_SIZE)
            .all<JobWithSource>();
    if (res.results.length === 0) return null;
    for (const job of res.results) {
      if (!labelsMatch(job.labels ?? "", runnerLabels)) continue;
      if (cap > 0 && (runningByRepo.get(job.repo) ?? 0) >= cap) continue;
      if (agentCap > 0 && job.agent && (runningByAgent.get(job.agent) ?? 0) >= agentCap) continue;
      if (await claimJob(db, job.id, maxRunning)) return { ...job, status: "running" };
    }
    const last = res.results[res.results.length - 1];
    afterPriority = last.priority ?? 0;
    afterPriorMs = last.prior_ms ?? 0;
    afterCreated = last.created_at;
    afterId = last.id;
    scanned += res.results.length;
  }
  return null;
}

export interface QueuedJobRow {
  id: string;
  run_id: string;
  name: string;
  priority: number;
  prior_ms: number;
  labels: string;
  created_at: string;
  repo: string;
  agent: string;
}

// The live queue in claim order (priority, longest-predicted, oldest).
// Powers the admin queue view and the fairness simulator's input.
export async function listQueuedJobs(db: Db, limit = 200): Promise<QueuedJobRow[]> {
  const res = await db
    .prepare(
      `SELECT j.id, j.run_id, j.name, j.priority, j.prior_ms, j.labels, j.created_at, r.repo, r.agent FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE j.status = 'queued' ORDER BY j.priority DESC, j.prior_ms DESC, j.created_at ASC, j.id ASC LIMIT ?`,
    )
    .bind(Math.min(Math.max(limit, 1), 500))
    .all<QueuedJobRow>();
  return res.results;
}

// Executor status report. The conditional UPDATE requires the row to
// still be `running`, so a late report from an execution superseded by
// a re-run or a stale requeue cannot flip the new queued row terminal
// (the re-run would otherwise silently lose its result). Returns false
// when the report was dropped.
export async function updateRunningJob(
  db: Db,
  id: string,
  patch: { status: string; log?: string; result?: string },
): Promise<boolean> {
  const now = nowIso();
  const finishedAt = isTerminal(patch.status) ? now : null;
  const res = (await db
    .prepare(
      `UPDATE jobs SET status = ?, log = COALESCE(?, log), result = COALESCE(?, result),
         finished_at = COALESCE(finished_at, ?), updated_at = ?
       WHERE id = ? AND status = 'running'`,
    )
    .bind(patch.status, patch.log ?? null, patch.result ?? null, finishedAt, now, id)
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

// Scheduler-side transition (blocked -> queued/skipped, group cancels).
export async function setJobStatus(db: Db, id: string, status: string): Promise<void> {
  const current = await db.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first<JobRow>();
  if (!current) return;
  const now = nowIso();
  const finishedAt = isTerminal(status) && !current.finished_at ? now : current.finished_at;
  await db
    .prepare("UPDATE jobs SET status = ?, finished_at = ?, updated_at = ? WHERE id = ?")
    .bind(status, finishedAt, now, id)
    .run();
}

// Reset a job for re-run: history is cleared so the retry reads clean.
export async function rerunJob(db: Db, jobId: string): Promise<(JobRow & { repo: string; sha: string }) | null> {
  const job = await db
    .prepare("SELECT j.*, r.repo, r.sha FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.id = ?")
    .bind(jobId)
    .first<JobRow & { repo: string; sha: string }>();
  if (!job) return null;
  if (job.status === "queued" || job.status === "running" || job.status === "blocked") return job;
  await db
    .prepare(
      // The finished attempt's time moves into billed_ms before the
      // reset so a rerun is metered again, not free.
      `UPDATE jobs SET status = 'queued', log = '', result = '', triage = '', attempts = 0,
         billed_ms = billed_ms + ${ELAPSED_MS_SQL.replace("julianday(?)", "julianday(COALESCE(finished_at, ?))")},
         started_at = NULL, finished_at = NULL, updated_at = ? WHERE id = ?`,
    )
    .bind(nowIso(), nowIso(), jobId)
    .run();
  // The retry re-indexes on completion; drop the stale slice now so a
  // search during the re-run doesn't surface the previous attempt.
  await deleteJobLogIndex(db, jobId);
  return { ...job, status: "queued" };
}

// Cancel queued/running/blocked jobs in a concurrency group, scoped to
// one repo and excluding the run that is fanning out now.
export async function cancelGroupJobs(
  db: Db,
  repo: string,
  group: string,
  excludeRunId: string,
  analytics?: AnalyticsEngineDataset,
  basin?: BasinSink,
  cloud?: { hosted: boolean },
): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT j.* FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND j.status IN ('queued', 'running', 'blocked') AND r.id != ?`,
    )
    .bind(repo, excludeRunId)
    .all<JobRow>();
  const cancelled: string[] = [];
  for (const job of res.results) {
    if (readJobSpec(job.definition, job.name).group !== group) continue;
    await setJobStatus(db, job.id, "cancelled");
    await rollupRunStatus(db, job.run_id, analytics, basin, cloud);
    cancelled.push(job.id);
  }
  return cancelled;
}

// Auto-supersede (opt-in): cancel still-active jobs of earlier runs on
// the same branch when a new push lands — one run per branch head for
// agent-heavy repos. Empty branch is a no-op (tag/source runs).
// Branches whose every commit must keep its own full run (deploys pick
// specific commits): the repo's default branch, main/master, release/*.
export function isProtectedBranch(branch: string, defaultBranch?: string): boolean {
  if (!branch) return true;
  if (defaultBranch && branch === defaultBranch) return true;
  return branch === "main" || branch === "master" || branch === "release" || branch.startsWith("release/");
}

// Auto-supersede: a new push to a branch cancels the still-WAITING
// (queued/blocked) jobs of earlier runs on that branch for OTHER
// commits. Never touches protected branches, never cancels running
// jobs (they finish and report), and never cancels runs of the same
// commit — so a PR's newest head always keeps its full run.
export async function cancelSupersededBranchRuns(
  db: Db,
  repo: string,
  branch: string,
  sha: string,
  excludeRunId: string,
  opts: { defaultBranch?: string; analytics?: AnalyticsEngineDataset; basin?: BasinSink; cloud?: { hosted: boolean } } = {},
): Promise<string[]> {
  if (isProtectedBranch(branch, opts.defaultBranch)) return [];
  const res = await db
    .prepare(
      `SELECT j.* FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND r.branch = ? AND r.sha != ? AND r.id != ?
         AND j.status IN ('queued', 'blocked')`,
    )
    .bind(repo, branch, sha, excludeRunId)
    .all<JobRow>();
  const cancelled: string[] = [];
  for (const job of res.results) {
    await setJobStatus(db, job.id, "cancelled");
    await rollupRunStatus(db, job.run_id, opts.analytics, opts.basin, opts.cloud);
    cancelled.push(job.id);
  }
  return cancelled;
}

// Compute minutes a repo burned since `sinceIso` (month start) from
// finished jobs; drives the budget guard. Tolerant of missing rows.
export async function monthlyComputeMinutes(db: Db, repo: string, sinceIso: string): Promise<number> {
  const res = await db
    .prepare(
      `SELECT COALESCE(SUM((julianday(j.finished_at) - julianday(j.started_at)) * 1440.0), 0) AS minutes
       FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND j.started_at IS NOT NULL AND j.finished_at IS NOT NULL AND j.created_at >= ?`,
    )
    .bind(repo, sinceIso)
    .first<{ minutes: number }>();
  const minutes = Number(res?.minutes ?? 0);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 100) / 100 : 0;
}

// Jobs currently consuming concurrency (queued + running + blocked);
// drives the Flare Cloud concurrent-runner entitlement check.
export async function countActiveJobs(db: Db): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running', 'blocked')")
    .bind()
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// Kill switch state: auto-paused repos (repo → pause timestamp).
// Pausing is idempotent and returns whether this call paused.
export async function getPausedRepos(db: Db): Promise<Record<string, string>> {
  return parsePausedRepos(await getSetting(db, SETTING_KEYS.pausedRepos));
}

export async function isRepoPaused(db: Db, repo: string): Promise<boolean> {
  return (await getPausedRepos(db))[repo] !== undefined;
}

export async function pauseRepo(db: Db, repo: string): Promise<boolean> {
  const paused = await getPausedRepos(db);
  if (paused[repo] !== undefined) return false;
  paused[repo] = nowIso();
  await setSetting(db, SETTING_KEYS.pausedRepos, JSON.stringify(paused));
  return true;
}

export async function resumeRepo(db: Db, repo: string): Promise<boolean> {
  const paused = await getPausedRepos(db);
  if (paused[repo] === undefined) return false;
  delete paused[repo];
  await setSetting(db, SETTING_KEYS.pausedRepos, JSON.stringify(paused));
  return true;
}

// Per-identity attribution for a paused repo: who dispatched recently,
// most active first (bounded). Audit targets are run ids, joined back
// to runs for the repo filter.
export async function topDispatchActors(db: Db, repo: string, limit = 5): Promise<{ actor: string; dispatches: number }[]> {
  const res = await db
    .prepare(
      `SELECT a.actor AS actor, COUNT(*) AS dispatches FROM audit_log a
       JOIN runs r ON r.id = a.target
       WHERE a.action = 'run.dispatch' AND r.repo = ?
       GROUP BY a.actor ORDER BY dispatches DESC LIMIT ?`,
    )
    .bind(repo, Math.max(1, Math.min(limit, 20)))
    .all<{ actor: string; dispatches: number }>();
  return res.results;
}

export async function hasActiveGroupJob(db: Db, repo: string, group: string): Promise<boolean> {
  const res = await db
    .prepare(
      `SELECT j.definition, j.name FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND j.status IN ('queued', 'running')`,
    )
    .bind(repo)
    .all<{ definition: string; name: string }>();
  return res.results.some((j) => readJobSpec(j.definition, j.name).group === group);
}

export async function listBlockedJobsInRepo(db: Db, repo: string): Promise<(JobRow & { repo: string; sha: string })[]> {
  const res = await db
    .prepare(
      `SELECT j.*, r.repo, r.sha FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND j.status = 'blocked' ORDER BY j.created_at ASC`,
    )
    .bind(repo)
    .all<JobRow & { repo: string; sha: string }>();
  return res.results;
}

export interface TokenRow {
  id: string;
  name: string;
  token_hash: string;
  scopes: string;
  repos: string;
  created_at: string;
  revoked_at: string | null;
}

export interface TokenPublic {
  id: string;
  name: string;
  scopes: string;
  repos: string;
  created_at: string;
  revoked_at: string | null;
}

export async function createToken(
  db: Db,
  token: { id: string; name: string; tokenHash: string; scopes: string; repos: string },
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO api_tokens (id, name, token_hash, scopes, repos, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
    )
    .bind(token.id, token.name, token.tokenHash, token.scopes, token.repos, nowIso())
    .run();
}

export async function listTokens(db: Db): Promise<TokenPublic[]> {
  const res = await db
    .prepare("SELECT id, name, scopes, repos, created_at, revoked_at FROM api_tokens ORDER BY created_at DESC")
    .bind()
    .all<TokenPublic>();
  return res.results;
}

export async function findLiveToken(db: Db, tokenHash: string): Promise<TokenRow | null> {
  return db
    .prepare("SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(tokenHash)
    .first<TokenRow>();
}

export interface SessionRow {
  id: string;
  // The login: a GitHub username or an email address depending on kind.
  github_user: string;
  kind: string;
  is_admin: number;
  created_at: string;
  expires_at: string;
}

export async function createSession(
  db: Db,
  session: { id: string; githubUser: string; kind?: string; isAdmin: boolean; expiresAt: string },
): Promise<void> {
  await db
    .prepare("INSERT INTO sessions (id, github_user, kind, is_admin, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(session.id, session.githubUser, session.kind ?? "github", session.isAdmin ? 1 : 0, nowIso(), session.expiresAt)
    .run();
}

export async function getSession(db: Db, id: string): Promise<SessionRow | null> {
  return db.prepare("SELECT * FROM sessions WHERE id = ?").bind(id).first<SessionRow>();
}

export async function deleteSession(db: Db, id: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
}

export async function deleteUserSessions(db: Db, kind: string, login: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE kind = ? AND github_user = ?").bind(kind, login).run();
}

export interface UserRow {
  email: string;
  password_hash: string;
  is_admin: number;
  created_at: string;
}

export async function createUser(db: Db, user: { email: string; passwordHash: string; isAdmin: boolean }): Promise<void> {
  await db
    .prepare("INSERT INTO users (email, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?)")
    .bind(user.email, user.passwordHash, user.isAdmin ? 1 : 0, nowIso())
    .run();
}

export async function getUser(db: Db, email: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
}

export async function deleteUser(db: Db, email: string): Promise<void> {
  await db.prepare("DELETE FROM users WHERE email = ?").bind(email).run();
}

export async function setUserPassword(db: Db, email: string, passwordHash: string): Promise<boolean> {
  const res = (await db.prepare("UPDATE users SET password_hash = ? WHERE email = ?").bind(passwordHash, email).run()) as {
    meta?: { changes?: number };
  };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function listUsers(db: Db): Promise<UserRow[]> {
  const res = await db.prepare("SELECT * FROM users ORDER BY created_at ASC").bind().all<UserRow>();
  return res.results;
}

export async function revokeToken(db: Db, id: string): Promise<boolean> {
  const current = await db.prepare("SELECT id FROM api_tokens WHERE id = ?").bind(id).first<{ id: string }>();
  if (!current) return false;
  await db
    .prepare("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(nowIso(), id)
    .run();
  return true;
}

// Isolate cache (not request state): app_settings rows for 10s, keyed
// per Db binding so tests and separate databases never share entries.
// Settings were ~62k D1 reads in 20 minutes during the Dec 2026 load
// bursts; a write in this isolate updates the entry at once, other
// isolates see it within the TTL.
export const SETTING_CACHE_TTL_MS = 10_000;
const settingCache = new WeakMap<object, Map<string, { value: string | null; at: number }>>();

// Only fleet-tuning keys read on the claim/seat hot path are cached.
// Auth, admin, invite and one-time-token keys always read through: a
// stale value there would be a correctness or security bug.
export const CACHED_SETTING_KEYS: ReadonlySet<string> = new Set([
  "cloud_metering",
  "cloud_entitlements",
  "fair_share_per_repo",
  "fair_share_per_agent",
  "ai_gateway_id",
  "triage_model",
  "triage_web_search",
  "public_origin",
  // Read by every seat wake via resolveAppCreds (~60k reads per 20 min in
  // the Dec 2026 bursts). The private key is stored encrypted; the cache
  // holds that ciphertext, and a Connect re-run reaches seats within 10s.
  "github_app_id",
  "github_private_key",
  "seat_wakes_off",
]);

export async function getSetting(db: Db, key: string): Promise<string | null> {
  if (!CACHED_SETTING_KEYS.has(key)) {
    const row = await db
      .prepare("SELECT value FROM app_settings WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  }
  const now = Date.now();
  let perDb = settingCache.get(db);
  const hit = perDb?.get(key);
  if (hit && now - hit.at < SETTING_CACHE_TTL_MS) return hit.value;
  const row = await db
    .prepare("SELECT value FROM app_settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  const value = row?.value ?? null;
  if (!perDb) {
    perDb = new Map();
    settingCache.set(db, perDb);
  }
  perDb.set(key, { value, at: now });
  return value;
}

function cacheSetting(db: Db, key: string, value: string | null): void {
  const perDb = settingCache.get(db);
  if (perDb) perDb.set(key, { value, at: Date.now() });
}

export async function setSetting(db: Db, key: string, value: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(key, value, nowIso())
    .run();
  cacheSetting(db, key, value);
}

export interface RepoSecretRow {
  repo: string;
  name: string;
  iv: string;
  ciphertext: string;
  updated_at: string;
}

export async function setRepoSecret(
  db: Db,
  repo: string,
  name: string,
  iv: string,
  ciphertext: string,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO repo_secrets (repo, name, iv, ciphertext, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(repo, name) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at",
    )
    .bind(repo, name, iv, ciphertext, nowIso())
    .run();
}

export async function deleteRepoSecret(db: Db, repo: string, name: string): Promise<boolean> {
  const res = (await db
    .prepare("DELETE FROM repo_secrets WHERE repo = ? AND name = ?")
    .bind(repo, name)
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

export interface RepoEgressAllowRow {
  repo: string;
  domains: string;
  updated_at: string;
}

// Per-repo egress floor policy. Missing row = no policy. Domains are
// written normalized (shared pipeline.ts validator); a corrupt row is
// a bug, so reads throw loud rather than silently unconfining.
function parseStoredEgressDomains(repo: string, raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((d) => typeof d !== "string")) {
    throw new Error(`corrupt egress allowlist for ${repo}`);
  }
  return parsed;
}

export async function getRepoEgressAllow(db: Db, repo: string): Promise<string[] | null> {
  const row = await db
    .prepare("SELECT domains FROM repo_egress_allow WHERE repo = ?")
    .bind(repo)
    .first<{ domains: string }>();
  if (!row) return null;
  return parseStoredEgressDomains(repo, row.domains);
}

export async function setRepoEgressAllow(db: Db, repo: string, domains: string[]): Promise<void> {
  await db
    .prepare(
      "INSERT INTO repo_egress_allow (repo, domains, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET domains = excluded.domains, updated_at = excluded.updated_at",
    )
    .bind(repo, JSON.stringify(domains), nowIso())
    .run();
}

export async function deleteRepoEgressAllow(db: Db, repo: string): Promise<boolean> {
  const res = (await db.prepare("DELETE FROM repo_egress_allow WHERE repo = ?").bind(repo).run()) as {
    meta?: { changes?: number };
  };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function listRepoEgressAllow(db: Db): Promise<{ repo: string; domains: string[]; updatedAt: string }[]> {
  const res = await db
    .prepare("SELECT repo, domains, updated_at FROM repo_egress_allow ORDER BY repo ASC")
    .bind()
    .all<RepoEgressAllowRow>();
  return res.results.map((r) => ({
    repo: r.repo,
    domains: parseStoredEgressDomains(r.repo, r.domains),
    updatedAt: r.updated_at,
  }));
}

export type ArtifactsMirrorStatus = "importing" | "ready" | "failed";

export interface ArtifactsMirrorRow {
  repo: string;
  mirror: string;
  status: string;
  detail: string;
  updated_at: string;
}

export async function getMirrorRow(db: Db, repo: string): Promise<ArtifactsMirrorRow | null> {
  return await db
    .prepare("SELECT repo, mirror, status, detail, updated_at FROM artifacts_mirrors WHERE repo = ?")
    .bind(repo)
    .first<ArtifactsMirrorRow>();
}

export async function setMirrorRow(
  db: Db,
  repo: string,
  mirror: string,
  status: ArtifactsMirrorStatus,
  detail: string,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO artifacts_mirrors (repo, mirror, status, detail, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(repo) DO UPDATE SET mirror = excluded.mirror, status = excluded.status, detail = excluded.detail, updated_at = excluded.updated_at",
    )
    .bind(repo, mirror, status, detail.slice(0, 300), nowIso())
    .run();
}

export async function listMirrorRows(db: Db): Promise<ArtifactsMirrorRow[]> {
  const res = await db
    .prepare("SELECT repo, mirror, status, detail, updated_at FROM artifacts_mirrors ORDER BY repo ASC")
    .bind()
    .all<ArtifactsMirrorRow>();
  return res.results;
}

export interface DevBoxRow {
  name: string;
  image: string;
  workdir: string;
  created_at: string;
  last_used_at: string;
  snapshots: string;
}

export async function getDevBox(db: Db, name: string): Promise<DevBoxRow | null> {
  return await db
    .prepare("SELECT name, image, workdir, created_at, last_used_at, snapshots FROM devboxes WHERE name = ?")
    .bind(name)
    .first<DevBoxRow>();
}

export async function upsertDevBox(
  db: Db,
  row: { name: string; image: string; workdir: string; created_at: string; last_used_at: string; snapshots: string },
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO devboxes (name, image, workdir, created_at, last_used_at, snapshots) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET image = excluded.image, workdir = excluded.workdir, created_at = excluded.created_at, last_used_at = excluded.last_used_at, snapshots = excluded.snapshots",
    )
    .bind(row.name, row.image, row.workdir, row.created_at, row.last_used_at, row.snapshots)
    .run();
}

export async function deleteDevBox(db: Db, name: string): Promise<boolean> {
  const res = (await db.prepare("DELETE FROM devboxes WHERE name = ?").bind(name).run()) as {
    meta?: { changes?: number };
  };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function listDevBoxes(db: Db): Promise<DevBoxRow[]> {
  const res = await db
    .prepare("SELECT name, image, workdir, created_at, last_used_at, snapshots FROM devboxes ORDER BY name ASC")
    .bind()
    .all<DevBoxRow>();
  return res.results;
}

// Most recent App installation seen for a repo (dispatch uses it to
// resolve branches on private repos the App can read).
export async function latestInstallationId(db: Db, repo: string): Promise<number | null> {
  const row = await db
    .prepare(
      "SELECT installation_id FROM runs WHERE repo = ? AND installation_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    )
    .bind(repo)
    .first<{ installation_id: number | null }>();
  return row?.installation_id ?? null;
}

export async function listRepoSecretNames(db: Db, repo: string): Promise<string[]> {
  const res = await db
    .prepare("SELECT name FROM repo_secrets WHERE repo = ? ORDER BY name ASC")
    .bind(repo)
    .all<{ name: string }>();
  return res.results.map((r) => r.name);
}

export async function getRepoSecretRows(db: Db, repo: string): Promise<RepoSecretRow[]> {
  const res = await db
    .prepare("SELECT repo, name, iv, ciphertext, updated_at FROM repo_secrets WHERE repo = ?")
    .bind(repo)
    .all<RepoSecretRow>();
  return res.results;
}

// Retention janitor: drop runs (and their jobs — D1 does not enforce
// ON DELETE CASCADE without PRAGMA foreign_keys) older than maxAgeDays.
// Bounded per pass so a huge backlog never blows a request budget.
// Job ids and source ids come back so the caller can delete the matching
// R2 artifacts and source tarballs.
export async function pruneOldRuns(
  db: Db,
  maxAgeDays = 90,
  limit = 500,
): Promise<{ runs: number; jobIds: string[]; sources: string[] }> {
  const cutoff = new Date(Date.now() - maxAgeDays * 86400000).toISOString();
  const stale = await db
    .prepare("SELECT id, source FROM runs WHERE created_at < ? AND status IN ('success','failure','error','cancelled','skipped') ORDER BY created_at ASC LIMIT ?")
    .bind(cutoff, limit)
    .all<{ id: string; source: string | null }>();
  const jobIds: string[] = [];
  const sources: string[] = [];
  for (const row of stale.results) {
    const jobs = await db
      .prepare("SELECT id FROM jobs WHERE run_id = ?")
      .bind(row.id)
      .all<{ id: string }>();
    for (const job of jobs.results) jobIds.push(job.id);
    if (row.source) sources.push(row.source);
    await db.prepare("DELETE FROM test_results WHERE run_id = ?").bind(row.id).run();
    await db.prepare("DELETE FROM test_reports WHERE run_id = ?").bind(row.id).run();
    await db.prepare("DELETE FROM test_selections WHERE run_id = ?").bind(row.id).run();
    await db.prepare("DELETE FROM job_egress WHERE run_id = ?").bind(row.id).run();
    await db.prepare("DELETE FROM log_fts WHERE run_id = ?").bind(row.id).run();
    await db.prepare("DELETE FROM jobs WHERE run_id = ?").bind(row.id).run();
    await db.prepare("DELETE FROM runs WHERE id = ?").bind(row.id).run();
  }
  return { runs: stale.results.length, jobIds, sources };
}

// Explicit run cancellation: stop everything not yet executing. Running
// jobs have no interrupt channel and finish naturally (their reports
// still apply); queued/blocked jobs are cancelled and roll up.
export async function cancelQueuedJobs(db: Db, runId: string): Promise<number> {
  const now = nowIso();
  const res = (await db
    .prepare("UPDATE jobs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE run_id = ? AND status IN ('queued', 'blocked')")
    .bind(now, now, runId)
    .run()) as { meta?: { changes?: number } };
  return res?.meta?.changes ?? 0;
}

export async function audit(db: Db, actor: string, action: string, target = ""): Promise<void> {
  await db
    .prepare("INSERT INTO audit_log (id, actor, action, target, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), actor, action, target, nowIso())
    .run();
}

export interface AuditRow {
  id: string;
  actor: string;
  action: string;
  target: string;
  created_at: string;
}

export async function listAudit(db: Db, limit = 100): Promise<AuditRow[]> {
  const res = await db
    .prepare("SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?")
    .bind(limit)
    .all<AuditRow>();
  return res.results;
}

export interface FlakyRow {
  job: string;
  runs: number;
  failures: number;
  rate: number;
}

export interface BottleneckRow {
  check: string;
  jobs: number;
  p50Ms: number;
  p95Ms: number;
  queueP50Ms: number;
  failures: number;
}

// Pure: group finished-job timings by pre-matrix check name and
// percentile them (p50/p95 run time + p50 queue wait). This is the
// "what's blocking the merge" report data.
export function summarizeBottlenecks(
  rows: { name: string; status: string; created_at: string; started_at: string | null; finished_at: string | null }[],
  limit = 12,
): BottleneckRow[] {
  const groups = new Map<string, { durations: number[]; queues: number[]; failures: number }>();
  for (const row of rows) {
    if (!row.started_at || !row.finished_at) continue;
    const suffix = row.name.indexOf(" (");
    const check = suffix > 0 ? row.name.slice(0, suffix) : row.name;
    const created = Date.parse(row.created_at);
    const started = Date.parse(row.started_at);
    const finished = Date.parse(row.finished_at);
    if (!Number.isFinite(created) || !Number.isFinite(started) || !Number.isFinite(finished)) continue;
    const g = groups.get(check) ?? { durations: [], queues: [], failures: 0 };
    g.durations.push(Math.max(0, finished - started));
    g.queues.push(Math.max(0, started - created));
    if (row.status === "failure" || row.status === "error") g.failures += 1;
    groups.set(check, g);
  }
  const percentile = (values: number[], p: number): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  };
  const out: BottleneckRow[] = [];
  for (const [check, g] of groups) {
    out.push({
      check,
      jobs: g.durations.length,
      p50Ms: percentile(g.durations, 0.5),
      p95Ms: percentile(g.durations, 0.95),
      queueP50Ms: percentile(g.queues, 0.5),
      failures: g.failures,
    });
  }
  out.sort((a, b) => b.p95Ms - a.p95Ms || b.p50Ms - a.p50Ms);
  return out.slice(0, limit);
}

// Job timings for a repo over the window, summarized per check. Bounded
// scan (4000 recent finished jobs); best-effort like every stats read.
export async function bottleneckStats(db: Db, repo: string, days = 14, limit = 12): Promise<BottleneckRow[]> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const res = await db
    .prepare(
      `SELECT j.name, j.status, j.created_at, j.started_at, j.finished_at FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND j.created_at >= ? AND j.finished_at IS NOT NULL
       ORDER BY j.created_at DESC LIMIT 4000`,
    )
    .bind(repo, since)
    .all<{ name: string; status: string; created_at: string; started_at: string | null; finished_at: string | null }>();
  return summarizeBottlenecks(res.results, limit);
}

export interface QuarantinedTestRow {
  repo: string;
  name: string;
  status: string;
  reason: string;
  green_streak: number;
  created_at: string;
  updated_at: string;
}

export async function listQuarantinedTests(db: Db, repo: string, status?: string): Promise<QuarantinedTestRow[]> {
  const base = "SELECT * FROM quarantined_tests WHERE repo = ?";
  const res = status
    ? await db.prepare(`${base} AND status = ? ORDER BY updated_at DESC LIMIT 500`).bind(repo, status).all<QuarantinedTestRow>()
    : await db.prepare(`${base} ORDER BY updated_at DESC LIMIT 500`).bind(repo).all<QuarantinedTestRow>();
  return res.results;
}

export async function quarantineTest(db: Db, repo: string, name: string, reason: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO quarantined_tests (repo, name, status, reason, green_streak, created_at, updated_at)
       VALUES (?, ?, 'active', ?, 0, ?, ?)
       ON CONFLICT(repo, name) DO UPDATE SET status = 'active', reason = excluded.reason, green_streak = 0, updated_at = excluded.updated_at`,
    )
    .bind(repo, name, reason.slice(0, 200), now, now)
    .run();
}

export async function releaseQuarantinedTest(db: Db, repo: string, name: string): Promise<void> {
  await db
    .prepare("UPDATE quarantined_tests SET status = 'reinstated', updated_at = ? WHERE repo = ? AND name = ?")
    .bind(nowIso(), repo, name)
    .run();
}

export async function activeQuarantineNames(db: Db, repo: string): Promise<Set<string>> {
  const res = await db
    .prepare("SELECT name FROM quarantined_tests WHERE repo = ? AND status = 'active' LIMIT 1000")
    .bind(repo)
    .all<{ name: string }>();
  return new Set(res.results.map((r) => r.name));
}

// Pure: a failing job is downgraded only when it has test failures and
// EVERY failing test is under active quarantine.
export function shouldDowngradeFailure(failing: string[], active: Set<string>): boolean {
  return failing.length > 0 && failing.every((name) => active.has(name));
}

// Pure: flaky = failed in >= 2 runs and passed at least once in the
// window; already-active names are skipped, capped per tick.
export function flakyCandidates(
  rows: { name: string; passes: number; failures: number }[],
  active: Set<string>,
  windowLabel = "7d",
): { name: string; reason: string }[] {
  const out: { name: string; reason: string }[] = [];
  for (const row of rows) {
    if (row.failures < 2 || row.passes < 1 || active.has(row.name)) continue;
    out.push({ name: row.name, reason: `auto: flaky (${row.failures} failed / ${row.passes} passed in ${windowLabel})` });
  }
  return out.slice(0, 10);
}

// Pure: reinstate after `needed` consecutive passes (newest first).
export function shouldReinstate(recentStatuses: string[], needed = 3): boolean {
  if (recentStatuses.length < needed) return false;
  return recentStatuses.slice(0, needed).every((s) => s === "passed");
}

// Pure: per-test history sparkline from newest-first statuses, rendered
// oldest → newest so the right edge is now: ● pass, ○ fail/error,
// · anything else (skipped/unknown). Empty input renders empty.
export function testSparkline(newestFirst: string[]): string {
  return newestFirst
    .slice()
    .reverse()
    .map((s) => (s === "passed" ? "●" : s === "failed" || s === "error" ? "○" : "·"))
    .join("");
}

// Quarantine auto-suggest: flaky candidates (same rule as the fleet
// tick) with a 14-run history sparkline each. Bounded: ≤10 candidates,
// one statuses query per candidate.
export async function suggestQuarantine(
  db: Db,
  repo: string,
  sinceIso: string,
  windowLabel = "7d",
): Promise<{ name: string; reason: string; sparkline: string }[]> {
  const candidates = flakyCandidates(await testTally(db, repo, sinceIso), await activeQuarantineNames(db, repo), windowLabel);
  const out: { name: string; reason: string; sparkline: string }[] = [];
  for (const c of candidates) {
    out.push({ ...c, sparkline: testSparkline(await recentTestStatuses(db, repo, c.name, 14)) });
  }
  return out;
}

// Gate hook both executors call before writing a terminal status: a
// failure whose failing tests are all quarantined becomes a success with
// a log note, so flaky tests stop blocking runs.
export async function quarantineDowngrade(
  db: Db,
  jobId: string,
  status: string,
): Promise<{ status: string; note: string | null }> {
  if (status !== "failure" && status !== "error") return { status, note: null };
  try {
    const job = await db
      .prepare("SELECT r.repo AS repo FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.id = ?")
      .bind(jobId)
      .first<{ repo: string }>();
    if (!job) return { status, note: null };
    const names = await failingTestsForJob(db, jobId);
    const active = await activeQuarantineNames(db, job.repo);
    if (!shouldDowngradeFailure(names, active)) return { status, note: null };
    await audit(db, "quarantine", "job.downgraded", `${jobId} ${names.length} quarantined test(s)`);
    return { status: "success", note: `[flare] ${names.length} failing test(s) are quarantined as flaky — not blocking` };
  } catch {
    return { status, note: null };
  }
}

export interface RepoDayUsage {
  repo: string;
  day: string;
  runs: number;
  computeMinutes: number;
}

export interface PrComputeRow {
  prNumber: number;
  computeMinutes: number;
}

// Per-PR finished-job compute minutes since `sinceIso` (merged-PR cost
// input). Runs without a PR number are not PR spend and stay out.
export async function prComputeMinutes(db: Db, repo: string, sinceIso: string): Promise<PrComputeRow[]> {
  const res = await db
    .prepare(
      `SELECT r.pr_number AS pr, COALESCE(SUM((julianday(j.finished_at) - julianday(j.started_at)) * 1440.0), 0) AS minutes
       FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND r.created_at >= ? AND r.pr_number IS NOT NULL
         AND j.started_at IS NOT NULL AND j.finished_at IS NOT NULL
       GROUP BY r.pr_number`,
    )
    .bind(repo, sinceIso)
    .all<{ pr: number; minutes: number }>();
  return res.results.map((r) => ({ prNumber: r.pr, computeMinutes: Math.round(r.minutes * 1000) / 1000 }));
}

// Pure: cost-per-merged-PR trend. Each merged PR's window compute lands
// in its merge week; weeks with no merges report zeros (never null —
// the trend line stays continuous). `merged` beyond the week list
// (stale merged_at) falls into the oldest bucket.
export interface MergedPrWeek {
  week: string;
  mergedPrs: number;
  computeMinutes: number;
}

export function mergedPrCostTrend(
  prCompute: PrComputeRow[],
  merged: { number: number; mergedAt: string }[],
  weekStarts: string[],
): MergedPrWeek[] {
  const minutesByPr = new Map(prCompute.map((p) => [p.prNumber, p.computeMinutes]));
  const buckets = weekStarts.map((week) => ({ week, mergedPrs: 0, computeMinutes: 0 }));
  for (const m of merged) {
    const day = m.mergedAt.slice(0, 10);
    let idx = buckets.findIndex((b) => day >= b.week);
    if (idx === -1) idx = buckets.length - 1;
    buckets[idx].mergedPrs += 1;
    buckets[idx].computeMinutes += minutesByPr.get(m.number) ?? 0;
  }
  return buckets.map((b) => ({ ...b, computeMinutes: Math.round(b.computeMinutes * 1000) / 1000 }));
}

// Monday (UTC) week starts, newest first, `weeks` long.
export function trailingWeekStarts(now: Date, weeks: number): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  for (let i = 0; i < weeks; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 7);
  }
  return out;
}

// Per-repo daily rollup over the trailing window (anomaly detection).
export async function repoUsageByDay(db: Db, days = 8): Promise<RepoDayUsage[]> {
  const cutoff = new Date(Date.now() - Math.min(30, Math.max(2, days)) * 86400000).toISOString();
  const runRows = await db
    .prepare("SELECT repo, substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM runs WHERE created_at >= ? GROUP BY repo, day")
    .bind(cutoff)
    .all<{ repo: string; day: string; n: number }>();
  const minuteRows = await db
    .prepare(
      `SELECT r.repo AS repo, substr(j.created_at, 1, 10) AS day,
              COALESCE(SUM((julianday(j.finished_at) - julianday(j.started_at)) * 1440.0), 0) AS minutes
       FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE j.created_at >= ? AND j.started_at IS NOT NULL AND j.finished_at IS NOT NULL
       GROUP BY r.repo, day`,
    )
    .bind(cutoff)
    .all<{ repo: string; day: string; minutes: number }>();
  const merged = new Map<string, RepoDayUsage>();
  const keyOf = (repo: string, day: string) => `${repo}\u0000${day}`;
  for (const row of runRows.results) {
    merged.set(keyOf(row.repo, row.day), { repo: row.repo, day: row.day, runs: row.n, computeMinutes: 0 });
  }
  for (const row of minuteRows.results) {
    const k = keyOf(row.repo, row.day);
    const entry = merged.get(k) ?? { repo: row.repo, day: row.day, runs: 0, computeMinutes: 0 };
    entry.computeMinutes = Math.round(Number(row.minutes ?? 0) * 10) / 10;
    merged.set(k, entry);
  }
  return [...merged.values()];
}

export interface UsageAnomaly {
  repo: string;
  todayRuns: number;
  todayMinutes: number;
  medianRuns: number;
  medianMinutes: number;
}

// Pure: today vs the trailing median. Fires only when today is at least
// `factor`x the median AND above a floor, so quiet repos never alert.
export function summarizeUsageAnomalies(
  rows: RepoDayUsage[],
  opts: { today: string; factor?: number; minMinutes?: number; minRuns?: number },
): UsageAnomaly[] {
  const factor = opts.factor ?? 3;
  const minMinutes = opts.minMinutes ?? 30;
  const minRuns = opts.minRuns ?? 20;
  const byRepo = new Map<string, RepoDayUsage[]>();
  for (const row of rows) {
    const list = byRepo.get(row.repo) ?? [];
    list.push(row);
    byRepo.set(row.repo, list);
  }
  const median = (values: number[]): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  };
  const out: UsageAnomaly[] = [];
  for (const [repo, days] of byRepo) {
    const today = days.find((d) => d.day === opts.today);
    if (!today) continue;
    const past = days.filter((d) => d.day !== opts.today);
    if (past.length === 0) continue;
    const medianRuns = median(past.map((d) => d.runs));
    const medianMinutes = median(past.map((d) => d.computeMinutes));
    const minuteSpike = today.computeMinutes >= minMinutes && today.computeMinutes >= factor * medianMinutes;
    const runSpike = today.runs >= minRuns && today.runs >= factor * medianRuns;
    if (minuteSpike || runSpike) {
      out.push({ repo, todayRuns: today.runs, todayMinutes: today.computeMinutes, medianRuns, medianMinutes });
    }
  }
  out.sort((a, b) => b.todayMinutes - a.todayMinutes || b.todayRuns - a.todayRuns);
  return out.slice(0, 10);
}

// Busiest branch for a repo since `sinceIso` (anomaly attribution:
// "agent X pushed 200 times" usually means one branch).
export async function topBranchForRepo(db: Db, repo: string, sinceIso: string): Promise<{ branch: string; runs: number } | null> {
  const row = await db
    .prepare("SELECT branch, COUNT(*) AS n FROM runs WHERE repo = ? AND created_at >= ? GROUP BY branch ORDER BY n DESC LIMIT 1")
    .bind(repo, sinceIso)
    .first<{ branch: string; n: number }>();
  return row ? { branch: row.branch, runs: row.n } : null;
}

// Busiest agent tag for a repo since `sinceIso` (anomaly attribution:
// names the loop). Untagged runs ('') are humans/webhooks, never an
// agent burst — excluded, so a human-driven spike yields no agent line.
export async function topAgentForRepo(db: Db, repo: string, sinceIso: string): Promise<{ agent: string; runs: number } | null> {
  const row = await db
    .prepare(
      "SELECT agent, COUNT(*) AS n FROM runs WHERE repo = ? AND created_at >= ? AND agent != '' GROUP BY agent ORDER BY n DESC LIMIT 1",
    )
    .bind(repo, sinceIso)
    .first<{ agent: string; n: number }>();
  return row ? { agent: row.agent, runs: row.n } : null;
}

// Per-test pass/fail tally over the window (flaky auto-quarantine input).
export async function testTally(
  db: Db,
  repo: string,
  sinceIso: string,
): Promise<{ name: string; passes: number; failures: number }[]> {
  const res = await db
    .prepare(
      `SELECT t.name AS name,
              SUM(CASE WHEN t.status = 'passed' THEN 1 ELSE 0 END) AS passes,
              SUM(CASE WHEN t.status IN ('failed', 'error') THEN 1 ELSE 0 END) AS failures
       FROM test_results t JOIN runs r ON r.id = t.run_id
       WHERE r.repo = ? AND r.created_at >= ?
       GROUP BY t.name LIMIT 2000`,
    )
    .bind(repo, sinceIso)
    .all<{ name: string; passes: number; failures: number }>();
  return res.results.map((row) => ({ name: row.name, passes: Number(row.passes ?? 0), failures: Number(row.failures ?? 0) }));
}

// Recent statuses (newest first) for one test, for reinstate decisions.
export async function recentTestStatuses(db: Db, repo: string, name: string, limit = 5): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT t.status AS status FROM test_results t JOIN runs r ON r.id = t.run_id
       WHERE r.repo = ? AND t.name = ? ORDER BY r.created_at DESC, t.id DESC LIMIT ?`,
    )
    .bind(repo, name, limit)
    .all<{ status: string }>();
  return res.results.map((row) => row.status);
}

// Per-job failing test names (quarantine downgrade input).
export async function failingTestsForJob(db: Db, jobId: string): Promise<string[]> {
  const res = await db
    .prepare("SELECT DISTINCT name FROM test_results WHERE job_id = ? AND status IN ('failed', 'error') LIMIT 200")
    .bind(jobId)
    .all<{ name: string }>();
  return res.results.map((row) => row.name).filter(Boolean);
}

// Per-job failure rates over the trailing window, worst first. Only
// terminal jobs count; matrix cells roll up under their base name.
export async function flakyStats(db: Db, repo: string, days: number): Promise<FlakyRow[]> {
  const clamped = Math.min(365, Math.max(1, Math.floor(days) || 30));
  const cutoff = new Date(Date.now() - clamped * 86400 * 1000).toISOString();
  const res = await db
    .prepare(
      `SELECT j.name, j.definition, j.status FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND j.created_at > ?`,
    )
    .bind(repo, cutoff)
    .all<{ name: string; definition: string; status: string }>();
  const byJob = new Map<string, { runs: number; failures: number }>();
  for (const row of res.results) {
    if (!isTerminal(row.status)) continue;
    const base = readJobSpec(row.definition, row.name).base;
    const entry = byJob.get(base) ?? { runs: 0, failures: 0 };
    entry.runs += 1;
    if (FAILED_STATUSES.includes(row.status)) entry.failures += 1;
    byJob.set(base, entry);
  }
  return [...byJob.entries()]
    .map(([job, s]) => ({ job, runs: s.runs, failures: s.failures, rate: s.failures / s.runs }))
    .sort((a, b) => b.rate - a.rate || b.runs - a.runs);
}

export interface NotifyPrefRow {
  email: string;
  quiet_start: string;
  quiet_end: string;
  new_failures_only: number;
  updated_at: string;
}

// Previous terminal-or-not run on the same repo+branch, excluding the
// just-finished run: the new-failure dedup compares against this.
export async function previousRunStatus(
  db: Db,
  repo: string,
  branch: string,
  excludeRunId: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT status FROM runs WHERE repo = ? AND branch = ? AND id != ? ORDER BY created_at DESC LIMIT 1")
    .bind(repo, branch, excludeRunId)
    .first<{ status: string }>();
  return row?.status ?? null;
}

export async function getNotifyPref(db: Db, email: string): Promise<NotifyPrefRow | null> {
  return db.prepare("SELECT * FROM notify_prefs WHERE email = ?").bind(email).first<NotifyPrefRow>();
}

export async function listNotifyPrefs(db: Db): Promise<NotifyPrefRow[]> {
  const res = await db.prepare("SELECT * FROM notify_prefs").bind().all<NotifyPrefRow>();
  return res.results;
}

export async function setNotifyPref(
  db: Db,
  pref: { email: string; quietStart: string; quietEnd: string; newFailuresOnly: boolean },
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO notify_prefs (email, quiet_start, quiet_end, new_failures_only, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, new_failures_only = excluded.new_failures_only, updated_at = excluded.updated_at",
    )
    .bind(pref.email, pref.quietStart, pref.quietEnd, pref.newFailuresOnly ? 1 : 0, nowIso())
    .run();
}

export async function latestRunStatus(db: Db, repo: string, branch?: string): Promise<string | null> {
  const row = branch
    ? await db
        .prepare("SELECT status FROM runs WHERE repo = ? AND branch = ? ORDER BY created_at DESC LIMIT 1")
        .bind(repo, branch)
        .first<{ status: string }>()
    : await db
        .prepare("SELECT status FROM runs WHERE repo = ? ORDER BY created_at DESC LIMIT 1")
        .bind(repo)
        .first<{ status: string }>();
  return row?.status ?? null;
}

export interface ScheduleRow {
  id: string;
  repo: string;
  ref: string;
  cron: string;
  profile: string | null;
  enabled: number;
  last_run_at: string | null;
  created_at: string;
}

export async function createSchedule(db: Db, s: { id: string; repo: string; ref: string; cron: string; profile?: string }): Promise<void> {
  await db
    .prepare("INSERT INTO schedules (id, repo, ref, cron, profile, enabled, last_run_at, created_at) VALUES (?, ?, ?, ?, ?, 1, NULL, ?)")
    .bind(s.id, s.repo, s.ref, s.cron, s.profile ?? null, nowIso())
    .run();
}

export async function listSchedules(db: Db): Promise<ScheduleRow[]> {
  const res = await db.prepare("SELECT * FROM schedules ORDER BY created_at ASC").bind().all<ScheduleRow>();
  return res.results;
}

export async function deleteSchedule(db: Db, id: string): Promise<boolean> {
  const res = (await db.prepare("DELETE FROM schedules WHERE id = ?").bind(id).run()) as {
    meta?: { changes?: number };
  };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function setScheduleEnabled(db: Db, id: string, enabled: boolean): Promise<boolean> {
  const res = (await db
    .prepare("UPDATE schedules SET enabled = ? WHERE id = ?")
    .bind(enabled ? 1 : 0, id)
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

// Stamped after every dispatch attempt (success or failure) so a broken
// schedule cannot hot-loop every cron tick.
export async function touchScheduleRun(db: Db, id: string): Promise<void> {
  await db.prepare("UPDATE schedules SET last_run_at = ? WHERE id = ?").bind(nowIso(), id).run();
}

export interface MonitorRow {
  id: string;
  name: string;
  repo: string;
  branch: string;
  job: string;
  trigger: string;
  result: string;
  consecutive: number;
  duration_seconds: number;
  log_pattern: string;
  webhook_url: string;
  enabled: number;
  muted_until: string | null;
  streak: number;
  last_fired_at: string | null;
  created_at: string;
}

export interface MonitorInput {
  id: string;
  name: string;
  repo: string;
  branch: string;
  job: string;
  trigger: string;
  result: string;
  consecutive: number;
  durationSeconds: number;
  logPattern: string;
  webhookUrl: string;
}

export async function createMonitor(db: Db, m: MonitorInput): Promise<void> {
  await db
    .prepare(
      `INSERT INTO monitors (id, name, repo, branch, job, trigger, result, consecutive, duration_seconds,
        log_pattern, webhook_url, enabled, muted_until, streak, last_fired_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, 0, NULL, ?)`,
    )
    .bind(
      m.id,
      m.name,
      m.repo,
      m.branch,
      m.job,
      m.trigger,
      m.result,
      m.consecutive,
      m.durationSeconds,
      m.logPattern,
      m.webhookUrl,
      nowIso(),
    )
    .run();
}

export async function listMonitors(db: Db): Promise<MonitorRow[]> {
  const res = await db.prepare("SELECT * FROM monitors ORDER BY created_at ASC").bind().all<MonitorRow>();
  return res.results;
}

export async function getMonitor(db: Db, id: string): Promise<MonitorRow | null> {
  return db.prepare("SELECT * FROM monitors WHERE id = ?").bind(id).first<MonitorRow>();
}

export async function deleteMonitor(db: Db, id: string): Promise<boolean> {
  await db.prepare("DELETE FROM monitor_fires WHERE monitor_id = ?").bind(id).run();
  const res = (await db.prepare("DELETE FROM monitors WHERE id = ?").bind(id).run()) as {
    meta?: { changes?: number };
  };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function setMonitorEnabled(db: Db, id: string, enabled: boolean): Promise<boolean> {
  const res = (await db
    .prepare("UPDATE monitors SET enabled = ? WHERE id = ?")
    .bind(enabled ? 1 : 0, id)
    .run()) as { meta?: { changes?: number } };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function setMonitorMutedUntil(db: Db, id: string, mutedUntil: string | null): Promise<boolean> {
  const res = (await db.prepare("UPDATE monitors SET muted_until = ? WHERE id = ?").bind(mutedUntil, id).run()) as {
    meta?: { changes?: number };
  };
  return (res?.meta?.changes ?? 0) > 0;
}

export async function setMonitorStreak(db: Db, id: string, streak: number): Promise<void> {
  await db.prepare("UPDATE monitors SET streak = ? WHERE id = ?").bind(streak, id).run();
}

// Stamped on every fire so dashboards can show recency; the streak
// resets separately so one streak pages exactly once.
export async function touchMonitorFired(db: Db, id: string): Promise<void> {
  await db.prepare("UPDATE monitors SET last_fired_at = ?, streak = 0 WHERE id = ?").bind(nowIso(), id).run();
}

export async function hasMonitorFired(db: Db, monitorId: string, jobId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT monitor_id FROM monitor_fires WHERE monitor_id = ? AND job_id = ?")
    .bind(monitorId, jobId)
    .first<{ monitor_id: string }>();
  return row !== null;
}

export async function recordMonitorFire(db: Db, monitorId: string, jobId: string): Promise<void> {
  await db
    .prepare("INSERT INTO monitor_fires (monitor_id, job_id, fired_at) VALUES (?, ?, ?) ON CONFLICT(monitor_id, job_id) DO NOTHING")
    .bind(monitorId, jobId, nowIso())
    .run();
}

export async function pruneMonitorFires(db: Db, maxAgeDays = 7): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeDays * 86400000).toISOString();
  const res = (await db.prepare("DELETE FROM monitor_fires WHERE fired_at < ?").bind(cutoff).run()) as {
    meta?: { changes?: number };
  };
  return res?.meta?.changes ?? 0;
}

export interface RunningJobRow {
  id: string;
  run_id: string;
  name: string;
  repo: string;
  branch: string;
  started_at: string | null;
}

export interface TestReportRow {
  job_id: string;
  run_id: string;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  total: number;
  duration_ms: number;
  truncated: number;
  created_at: string;
}

export interface TestCaseInput {
  suite: string;
  name: string;
  classname: string;
  status: string;
  durationMs: number | null;
  message: string;
}

// Re-upload replaces: one summary row per job, cases deleted first so
// a shrinking suite leaves no ghosts. Chunked multi-row inserts keep
// each statement under D1's bound-parameter limit.
export async function saveTestReport(
  db: Db,
  input: {
    jobId: string;
    runId: string;
    passed: number;
    failed: number;
    errors: number;
    skipped: number;
    total: number;
    durationMs: number;
    truncated: boolean;
    cases: TestCaseInput[];
  },
): Promise<void> {
  await db.prepare("DELETE FROM test_results WHERE job_id = ?").bind(input.jobId).run();
  await db
    .prepare(
      `INSERT INTO test_reports (job_id, run_id, passed, failed, errors, skipped, total, duration_ms, truncated, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET run_id = excluded.run_id, passed = excluded.passed,
       failed = excluded.failed, errors = excluded.errors, skipped = excluded.skipped, total = excluded.total,
       duration_ms = excluded.duration_ms, truncated = excluded.truncated, created_at = excluded.created_at`,
    )
    .bind(
      input.jobId,
      input.runId,
      input.passed,
      input.failed,
      input.errors,
      input.skipped,
      input.total,
      input.durationMs,
      input.truncated ? 1 : 0,
      nowIso(),
    )
    .run();
  const cols = "(job_id, run_id, suite, name, classname, status, duration_ms, message)";
  for (let i = 0; i < input.cases.length; i += 10) {
    const chunk = input.cases.slice(i, i + 10);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
    const values: (string | number | null)[] = [];
    for (const c of chunk) {
      values.push(input.jobId, input.runId, c.suite, c.name, c.classname, c.status, c.durationMs, c.message);
    }
    await db.prepare(`INSERT INTO test_results ${cols} VALUES ${placeholders}`).bind(...values).run();
  }
}

export interface RunTestJobSummary extends TestReportRow {
  job_name: string;
}

export async function getRunTestJobs(db: Db, runId: string): Promise<RunTestJobSummary[]> {
  const res = await db
    .prepare(
      `SELECT r.job_id, r.run_id, r.passed, r.failed, r.errors, r.skipped, r.total, r.duration_ms,
       r.truncated, r.created_at, j.name AS job_name
       FROM test_reports r JOIN jobs j ON j.id = r.job_id WHERE r.run_id = ? ORDER BY j.name ASC`,
    )
    .bind(runId)
    .all<RunTestJobSummary>();
  return res.results;
}

export interface FailingTestRow {
  job_id: string;
  job_name: string;
  suite: string;
  name: string;
  classname: string;
  status: string;
  message: string;
}

export async function listFailingTests(db: Db, runId: string, limit = 50): Promise<FailingTestRow[]> {
  const res = await db
    .prepare(
      `SELECT t.job_id, j.name AS job_name, t.suite, t.name, t.classname, t.status, t.message
       FROM test_results t JOIN jobs j ON j.id = t.job_id
       WHERE t.run_id = ? AND t.status IN ('failed', 'error') ORDER BY t.id ASC LIMIT ?`,
    )
    .bind(runId, Math.max(1, Math.min(limit, 200)))
    .all<FailingTestRow>();
  return res.results;
}

// Failing tests of a run that are under active quarantine: the PR
// comment names them so reviewers see what the green check skipped.
export async function listQuarantinedFailingTests(db: Db, runId: string, repo: string, limit = 15): Promise<FailingTestRow[]> {
  const res = await db
    .prepare(
      `SELECT t.job_id, j.name AS job_name, t.suite, t.name, t.classname, t.status, t.message
       FROM test_results t JOIN jobs j ON j.id = t.job_id
       JOIN quarantined_tests q ON q.repo = ? AND q.name = t.name AND q.status = 'active'
       WHERE t.run_id = ? AND t.status IN ('failed', 'error') ORDER BY t.id ASC LIMIT ?`,
    )
    .bind(repo, runId, Math.max(1, Math.min(limit, 50)))
    .all<FailingTestRow>();
  return res.results;
}

export async function deleteJobTestData(db: Db, jobId: string): Promise<void> {
  await db.prepare("DELETE FROM test_results WHERE job_id = ?").bind(jobId).run();
  await db.prepare("DELETE FROM test_reports WHERE job_id = ?").bind(jobId).run();
}

export interface RecentFailureRow {
  suite: string;
  name: string;
  classname: string;
}

// Distinct recently failed tests for a repo (smart test selection
// history boost): newest failures first, bounded. Empty when the repo
// has no JUnit history — selection still works from the graph alone.
export async function recentlyFailedTests(db: Db, repo: string, days: number, limit = 200): Promise<RecentFailureRow[]> {
  const clamped = Math.min(30, Math.max(1, Math.floor(days) || 7));
  const cutoff = new Date(Date.now() - clamped * 86400000).toISOString();
  const res = await db
    .prepare(
      `SELECT DISTINCT t.suite AS suite, t.name AS name, t.classname AS classname
       FROM test_results t JOIN runs r ON r.id = t.run_id
       WHERE r.repo = ? AND r.created_at >= ? AND t.status IN ('failed', 'error')
       ORDER BY r.created_at DESC LIMIT ?`,
    )
    .bind(repo, cutoff, Math.max(1, Math.min(limit, 500)))
    .all<RecentFailureRow>();
  return res.results;
}

export interface TestSelectionRow {
  job_id: string;
  run_id: string;
  mode: string;
  reason: string;
  selected_count: number;
  skipped_count: number;
  selected_json: string;
  skipped_json: string;
  created_at: string;
}

// One skip report per job (upsert: reruns overwrite). File lists ride
// as JSON — counts are first-class so rollups never parse blobs.
export async function saveTestSelection(
  db: Db,
  input: {
    jobId: string;
    runId: string;
    mode: string;
    reason: string;
    selected: string[];
    skipped: { file: string; reason: string }[];
  },
): Promise<void> {
  const selected = input.selected.slice(0, 500);
  const skipped = input.skipped.slice(0, 200);
  await db
    .prepare(
      `INSERT INTO test_selections (job_id, run_id, mode, reason, selected_count, skipped_count, selected_json, skipped_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET mode = excluded.mode, reason = excluded.reason,
       selected_count = excluded.selected_count, skipped_count = excluded.skipped_count,
       selected_json = excluded.selected_json, skipped_json = excluded.skipped_json, created_at = excluded.created_at`,
    )
    .bind(
      input.jobId,
      input.runId,
      input.mode.slice(0, 16),
      input.reason.slice(0, 500),
      input.selected.length,
      input.skipped.length,
      JSON.stringify(selected).slice(0, 60000),
      JSON.stringify(skipped).slice(0, 60000),
      nowIso(),
    )
    .run();
}

export async function getRunSelections(db: Db, runId: string): Promise<TestSelectionRow[]> {
  const res = await db
    .prepare("SELECT * FROM test_selections WHERE run_id = ? ORDER BY created_at ASC")
    .bind(runId)
    .all<TestSelectionRow>();
  return res.results;
}

export interface UsageStats {
  days: number;
  runs: number;
  runsByStatus: Record<string, number>;
  jobs: number;
  computeMinutes: number;
  actionsListUsd: number;
  topRepos: { repo: string; jobs: number; computeMinutes: number }[];
}

// Billing-workflow aggregation: run/job counts plus finished-job
// compute minutes over a trailing window, token-scoped like listRuns.
export async function usageStats(db: Db, days: number, allowedRepos: string[] = []): Promise<UsageStats> {
  const cutoff = new Date(Date.now() - Math.max(1, Math.min(days, 365)) * 86400000).toISOString();
  const scope = repoAllowSql(allowedRepos, "repo");
  const filter = scope.clause ? ` AND ${scope.clause}` : "";
  const runRows = await db
    .prepare(`SELECT status, COUNT(*) AS n FROM runs WHERE created_at >= ?${filter} GROUP BY status`)
    .bind(cutoff, ...scope.binds)
    .all<{ status: string; n: number }>();
  const runsByStatus: Record<string, number> = {};
  let runs = 0;
  for (const r of runRows.results) {
    runsByStatus[r.status] = r.n;
    runs += r.n;
  }
  const jobScope = repoAllowSql(allowedRepos, "r.repo");
  const jobFilter = jobScope.clause ? ` AND ${jobScope.clause}` : "";
  const jobRows = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(strftime('%s', j.finished_at) - strftime('%s', j.started_at)), 0) AS secs
       FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.created_at >= ? AND j.finished_at IS NOT NULL AND j.started_at IS NOT NULL${jobFilter}`,
    )
    .bind(cutoff, ...jobScope.binds)
    .first<{ n: number; secs: number }>();
  const jobs = jobRows?.n ?? 0;
  const computeMinutes = Math.round(((jobRows?.secs ?? 0) / 60) * 1000) / 1000;
  const topRows = await db
    .prepare(
      `SELECT r.repo AS repo, COUNT(*) AS n, COALESCE(SUM(strftime('%s', j.finished_at) - strftime('%s', j.started_at)), 0) AS secs
       FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.created_at >= ? AND j.finished_at IS NOT NULL AND j.started_at IS NOT NULL${jobFilter}
       GROUP BY r.repo ORDER BY secs DESC LIMIT 10`,
    )
    .bind(cutoff, ...jobScope.binds)
    .all<{ repo: string; n: number; secs: number }>();
  return {
    days,
    runs,
    runsByStatus,
    jobs,
    computeMinutes,
    actionsListUsd: Math.round(computeMinutes * ACTIONS_LIST_USD_PER_MIN * 10000) / 10000,
    topRepos: topRows.results.map((r) => ({ repo: r.repo, jobs: r.n, computeMinutes: Math.round((r.secs / 60) * 1000) / 1000 })),
  };
}

// Duration-monitor candidates: running jobs in one repo whose clock
// started before the cutoff. Bounded per pass.
export async function listLongRunningJobs(db: Db, repo: string, cutoffIso: string, limit = 50): Promise<RunningJobRow[]> {
  const res = await db
    .prepare(
      `SELECT j.id, j.run_id, j.name, r.repo, r.branch, j.started_at FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND j.status = 'running' AND j.started_at IS NOT NULL AND j.started_at < ?
       ORDER BY j.started_at ASC LIMIT ?`,
    )
    .bind(repo, cutoffIso, limit)
    .all<RunningJobRow>();
  return res.results;
}

// Queued jobs that a seat wake may have missed (a lost queue message, a
// seats outage, a deploy gap): queued past `olderThanMs`, younger than
// `maxAgeMs`, with no wake enqueued in the last `olderThanMs`. Oldest
// first, bounded, so the per-minute cron re-wakes a trickle — never a
// thundering herd of containers.
export async function findStrandedQueuedJobs(
  db: Db,
  now: number,
  opts: { olderThanMs: number; maxAgeMs: number; limit: number },
): Promise<string[]> {
  const cutoff = new Date(now - opts.olderThanMs).toISOString();
  const floor = new Date(now - opts.maxAgeMs).toISOString();
  const { results } = await db
    .prepare(
      `SELECT j.id AS id FROM jobs j
       WHERE j.status = 'queued' AND j.created_at < ? AND j.created_at > ?
         AND j.labels IN ('', 'linux')
         AND j.definition NOT LIKE '%"container"%' AND j.definition NOT LIKE '%"services"%'
         AND NOT EXISTS (
           SELECT 1 FROM audit_log a
           WHERE a.created_at > ? AND a.actor = 'seat-wake' AND a.target = j.id
         )
       ORDER BY j.priority DESC, j.created_at ASC LIMIT ?`,
    )
    .bind(cutoff, floor, cutoff, opts.limit)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

// Highest-priority queued job a seat could run (oldest first within a
// priority), excluding `exceptId`. Seat eligibility is approximated in
// SQL: linux/unlabelled, no `container` or `services`. Used when the
// seat fleet is at its last free slot, so that slot goes to the most
// urgent job rather than whichever wake arrived first.
export async function topQueuedSeatJob(
  db: Db,
  exceptId: string,
): Promise<{ id: string; priority: number; created_at: string } | null> {
  return await db
    .prepare(
      `SELECT id, priority, created_at FROM jobs
       WHERE status = 'queued' AND id != ? AND labels IN ('', 'linux')
         AND definition NOT LIKE '%"container"%' AND definition NOT LIKE '%"services"%'
       ORDER BY priority DESC, created_at ASC LIMIT 1`,
    )
    .bind(exceptId)
    .first<{ id: string; priority: number; created_at: string }>();
}

// The top `n` seat jobs, same order as topQueuedSeatJob. A finishing seat
// wakes a few, not one: seats that free up at the same moment would all
// pick the same top job and leave the other seats idle until the cron.
export async function topQueuedSeatJobIds(db: Db, exceptId: string, n: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT id FROM jobs
       WHERE status = 'queued' AND id != ? AND labels IN ('', 'linux')
         AND definition NOT LIKE '%"container"%' AND definition NOT LIKE '%"services"%'
       ORDER BY priority DESC, created_at ASC LIMIT ?`,
    )
    .bind(exceptId, n)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

// Fair seat order: first come, first served within a priority. A woken
// job yields the contended seat when the top queued job outranks it:
// higher priority, or the same priority and queued more than `graceMs`
// earlier. The order (priority DESC, created_at ASC) is strict, so two
// jobs can never keep yielding to each other: the one that yields is
// never the better of the pair. Yielding leaves the job queued with its
// created_at untouched, so it keeps its place.
export const FAIR_YIELD_GRACE_MS = 10 * 60_000;
export function outranks(
  top: { priority: number; created_at: string },
  job: { priority: number; created_at: string },
  graceMs = FAIR_YIELD_GRACE_MS,
): boolean {
  if (top.priority !== job.priority) return top.priority > job.priority;
  const t = Date.parse(top.created_at);
  const j = Date.parse(job.created_at);
  if (!Number.isFinite(t) || !Number.isFinite(j)) return false;
  return j - t > graceMs;
}
