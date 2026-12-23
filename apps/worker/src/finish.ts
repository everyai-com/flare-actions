import {
  appendJobLog,
  buildNeedsContext,
  bumpJobAttempt,
  FAILED_STATUSES,
  getJobsForRun,
  isSupersededJob,
  supersededResult,
  getJobWithRun,
  getSetting,
  hasActiveGroupJob,
  isTerminal,
  listBlockedJobsInRepo,
  listStaleRunningJobs,
  releaseJob,
  rollupRunStatus,
  setJobStatus,
  setJobTriage,
  type Db,
  type JobRow,
} from "./db";
import { getInstallationToken, mintAppJwt, postCommitStatus } from "./github";
import { jobStatusContext, jobStatusDescription, jobStatusState } from "./checks";
import { readJobSpec, readRetryPolicy } from "./pipeline";
import { jobConditionSatisfied } from "../../../packages/runner-sdk/src/conditions";
import { runTriage, type AiBinding, type TriageStep } from "./triage";
import { SETTING_KEYS } from "./settings";
import type { BasinSink } from "./basin";
import { buildErrorQuery, formatSearchContext, webSearch } from "./websearch";

// Shared post-execution flow for both executors (BYO runners via the
// main worker, managed seats via the seats worker): promote unblocked
// jobs, report commit statuses, store AI triage.

export interface QueueSender {
  send(msg: { runId: string; jobId: string; repo: string; sha: string }, opts?: { delaySeconds?: number }): Promise<unknown>;
}

function log(level: string, msg: string, extra?: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, msg, ...extra }));
}

export type SummaryState = "pending" | "success" | "failure";

// The commit-level `flare-actions` status must reflect EVERY job on the
// commit, not the job that just finished: posting each job's own result
// turned the summary green after the first pass while siblings were
// still queued, so GitHub showed unfinished PRs as clean.
//
// Scope: the latest run per event on (repo, sha) — a push and a PR run
// on one commit both count; an older run superseded by a newer one of
// the same event does not. Job reruns reuse their row, so they are
// covered. Rules: any failure/error/cancelled job → failure (cancelled
// = lost or superseded work, never a pass); else anything queued,
// running or blocked → pending; else success (skipped counts as done).
export function summarizeCommitJobs(statuses: string[]): { state: SummaryState; description: string } {
  const n = statuses.length;
  const passed = statuses.filter((s) => s === "success" || s === "skipped").length;
  const failed = statuses.filter((s) => s === "failure" || s === "error" || s === "cancelled").length;
  const open = n - passed - failed;
  if (n === 0) return { state: "pending", description: "Waiting for jobs" };
  if (failed > 0) {
    return { state: "failure", description: `${failed} of ${n} jobs failed${open > 0 ? `, ${open} still running` : ""}` };
  }
  if (open > 0) return { state: "pending", description: `${passed} of ${n} jobs passed, ${open} still running` };
  return { state: "success", description: `All ${n} jobs passed` };
}

// One entry per job name on the commit: its latest real copy across every
// run of the sha (run created_at, then job id). Real = not "skipped" —
// skipped twins (one-run-per-commit race close, duplicate clean-up) never
// count. A rerun or a newer run's failure therefore wins over an older
// pass; "best result" could turn a commit green after a pass-then-fail.
// A name with only skipped copies was skipped by its own condition, so it
// counts as done (its status says Skipped).
export interface CommitJobRow {
  id: string;
  name: string;
  status: string;
  run_created_at: string;
}
export function latestRealJobs<T extends CommitJobRow>(rows: T[]): T[] {
  const ordered = [...rows].sort(
    (a, b) => a.run_created_at.localeCompare(b.run_created_at) || a.id.localeCompare(b.id),
  );
  const byName = new Map<string, T>();
  for (const row of ordered) {
    const key = row.name || row.id;
    const prev = byName.get(key);
    if (row.status !== "skipped" || !prev || prev.status === "skipped") byName.set(key, row);
  }
  return [...byName.values()];
}

async function commitJobs(db: Db, repo: string, sha: string): Promise<(JobRow & { run_created_at: string })[]> {
  const { results } = await db
    .prepare(
      `SELECT j.*, r.created_at AS run_created_at FROM jobs j
       JOIN runs r ON r.id = j.run_id
       WHERE r.repo = ? AND r.sha = ?`,
    )
    .bind(repo, sha)
    .all<JobRow & { run_created_at: string }>();
  return latestRealJobs(results);
}

export async function commitSummary(db: Db, repo: string, sha: string): Promise<{ state: SummaryState; description: string }> {
  return summarizeCommitJobs((await commitJobs(db, repo, sha)).map((r) => r.status));
}

const TERMINAL_JOB = new Set(["success", "failure", "error", "cancelled", "skipped"]);

// Per-job statuses are posted once, best-effort; a refused post (GitHub
// hiccup) used to leave a passed job with no `flare/<job>` line forever.
// Once the summary settles, re-post any job context missing on GitHub.
export async function repostMissingJobStatuses(
  token: string,
  repo: string,
  sha: string,
  jobs: JobRow[],
  fetcher: typeof fetch = fetch,
): Promise<string[]> {
  const res = await fetcher(`https://api.github.com/repos/${repo}/commits/${sha}/status?per_page=100`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "flare-actions" },
  });
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as { statuses?: { context?: unknown }[] } | null;
  const have = new Set((body?.statuses ?? []).map((s) => (typeof s.context === "string" ? s.context : "")));
  const reposted: string[] = [];
  for (const job of jobs) {
    if (!TERMINAL_JOB.has(job.status)) continue;
    const context = jobStatusContext(job);
    if (have.has(context)) continue;
    const ok = await postCommitStatus(token, repo, sha, jobStatusState(job), undefined, {
      context,
      description: jobStatusDescription(job),
    }).catch(() => false);
    if (ok) reposted.push(context);
  }
  return reposted;
}

// Post the commit summary computed from every job on the commit.
export async function reportCommitSummary(
  db: Db,
  opts: { appId?: string; privateKey?: string; installationId: number | null; repo: string; sha: string },
): Promise<void> {
  try {
    const jobs = await commitJobs(db, opts.repo, opts.sha);
    const summary = summarizeCommitJobs(jobs.map((r) => r.status));
    await reportGitHubStatus({ ...opts, state: summary.state, description: summary.description });
    if (summary.state !== "pending" && opts.installationId && opts.appId && opts.privateKey) {
      const token = await getInstallationToken(await mintAppJwt(opts.appId, opts.privateKey), opts.installationId);
      if (token) {
        const reposted = await repostMissingJobStatuses(token, opts.repo, opts.sha, jobs);
        if (reposted.length > 0) log("warn", "re-posted missing job statuses", { repo: opts.repo, sha: opts.sha, reposted });
      }
    }
  } catch (err) {
    log("error", "github summary failed", { error: String(err) });
  }
}

export async function reportGitHubStatus(opts: {
  appId?: string;
  privateKey?: string;
  installationId: number | null;
  repo: string;
  sha: string;
  state: "pending" | "success" | "failure" | "error";
  description?: string;
}): Promise<void> {
  try {
    if (!opts.installationId || !opts.appId || !opts.privateKey) {
      log("info", "github status skipped: app credentials not configured");
      return;
    }
    const jwt = await mintAppJwt(opts.appId, opts.privateKey);
    const token = await getInstallationToken(jwt, opts.installationId);
    if (!token) {
      log("warn", "github installation token mint failed");
      return;
    }
    const ok = await postCommitStatus(token, opts.repo, opts.sha, opts.state, undefined, { description: opts.description });
    log("info", "github status posted", { ok, repo: opts.repo, sha: opts.sha, state: opts.state });
  } catch (err) {
    log("error", "github status failed", { error: String(err) });
  }
}

export function parseReportedSteps(result: unknown): TriageStep[] {
  if (typeof result !== "string" || !result) return [];
  try {
    const parsed = JSON.parse(result) as { steps?: unknown };
    if (!parsed || !Array.isArray(parsed.steps)) return [];
    const out: TriageStep[] = [];
    for (const s of parsed.steps) {
      if (typeof s !== "object" || s === null) continue;
      const rec = s as Record<string, unknown>;
      if (typeof rec.command !== "string" || typeof rec.exitCode !== "number") continue;
      out.push({
        command: rec.command.slice(0, 500),
        exitCode: rec.exitCode,
        output: typeof rec.output === "string" ? rec.output : "",
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function triageAndStore(
  db: Db,
  ai: AiBinding | undefined,
  run: { id: string; repo: string; sha: string },
  jobId: string,
  jobName: string,
  logText: string | undefined,
  result: string | undefined,
  opts: { gatewayId?: string; webSearch?: boolean; model?: string } = {},
): Promise<void> {
  try {
    // Forks without the AI binding simply skip triage.
    if (!ai) return;
    // Env-provided gateway id wins; D1 fills the gap; unset = direct.
    const gatewayId = opts.gatewayId ?? (await getSetting(db, SETTING_KEYS.aiGatewayId)) ?? undefined;
    const model = opts.model ?? (await getSetting(db, SETTING_KEYS.triageModel)) ?? undefined;
    const triageInput = {
      runId: run.id,
      jobId,
      repo: run.repo,
      sha: run.sha,
      jobName,
      steps: parseReportedSteps(result),
      logTail: (logText ?? "").slice(-4000),
    };
    // Grounding is opt-in (search calls bill gateway credits) and needs a
    // gateway; anything missing degrades to ungrounded triage.
    let searchContext: string | undefined;
    const webSearchOn = opts.webSearch ?? ((await getSetting(db, SETTING_KEYS.triageWebSearch)) === "1");
    if (webSearchOn && gatewayId) {
      const query = buildErrorQuery(triageInput);
      if (query) {
        const items = await webSearch(ai, gatewayId, query);
        if (items.length > 0) searchContext = formatSearchContext(items);
      }
    }
    const text = await runTriage(ai, triageInput, { gatewayId, searchContext, model });
    if (!text) return;
    await setJobTriage(db, jobId, text);
  } catch (err) {
    // Triage must never fail a status update.
    console.log(JSON.stringify({ level: "warn", msg: "triage failed", error: String(err) }));
  }
}

// Job-level gate lives in the SDK conditions module (shared with the
// local runner); re-exported here for existing importers.
export { jobConditionSatisfied };

// After any terminal transition: unblock needs-satisfied jobs (oldest
// first so concurrency groups serialize), skip jobs whose needs failed
// (unless their job-level `if` says otherwise), honor group capacity.
// onQueued fires for every newly queued job (seat wake-up hook).
export async function promoteBlockedJobs(
  db: Db,
  queue: QueueSender,
  repo: string,
  onQueued?: (job: { runId: string; jobId: string }) => unknown,
  analytics?: AnalyticsEngineDataset,
  basin?: BasinSink,
  cloud?: { hosted: boolean },
): Promise<string[]> {
  const blocked = await listBlockedJobsInRepo(db, repo);
  const promoted: string[] = [];
  const runJobsCache = new Map<string, { base: string; status: string; result: string | null }[]>();
  for (const job of blocked) {
    const spec = readJobSpec(job.definition, job.name);
    if (spec.needs.length > 0) {
      let siblings = runJobsCache.get(job.run_id);
      if (!siblings) {
        const rows = (await getJobsForRun(db, job.run_id)).filter((r) => !isSupersededJob(r));
        siblings = rows.map((r) => ({ base: readJobSpec(r.definition, r.name).base, status: r.status, result: r.result ?? null }));
        runJobsCache.set(job.run_id, siblings);
      }
      const byBase = new Map<string, string[]>();
      for (const s of siblings) byBase.set(s.base, [...(byBase.get(s.base) ?? []), s.status]);
      const needsSettled = spec.needs.every((n) => {
        const statuses = byBase.get(n) ?? [];
        return statuses.length > 0 && statuses.every((st) => isTerminal(st));
      });
      if (!needsSettled) continue;
      const anyFailed = spec.needs.some((n) => (byBase.get(n) ?? []).some((st) => FAILED_STATUSES.includes(st)));
      // The same needs context the executor will see (results + outputs
      // for the declared needs); warnings ride the worker log since the
      // job has no log row yet.
      const needsCtx = buildNeedsContext(
        siblings.map((s) => ({ base: s.base, status: s.status, result: s.result })),
        spec.needs,
      );
      for (const w of needsCtx.warnings) log("warn", "needs context", { runId: job.run_id, jobId: job.id, warning: w });
      if (!jobConditionSatisfied(spec.if, anyFailed, needsCtx.needs)) {
        await setJobStatus(db, job.id, "skipped");
        await rollupRunStatus(db, job.run_id, analytics, basin, cloud);
        runJobsCache.delete(job.run_id);
        continue;
      }
    }
    if (spec.group && (await hasActiveGroupJob(db, repo, spec.group))) continue;
    await setJobStatus(db, job.id, "queued");
    await rollupRunStatus(db, job.run_id, analytics, basin, cloud);
    await queue.send({ runId: job.run_id, jobId: job.id, repo: job.repo, sha: job.sha });
    await onQueued?.({ runId: job.run_id, jobId: job.id });
    promoted.push(job.id);
  }
  return promoted;
}

// Stuck-claim sweeper: live executors heartbeat (BYO runners) or mirror
// progress (seats), so a running job quiet longer than staleMinutes has
// a dead executor — release it for another taker. The conditional
// release wins the race against a just-finished executor: no double run.
export async function requeueStaleJobs(
  db: Db,
  queue: QueueSender,
  staleMinutes = 20,
  onQueued?: (job: { runId: string; jobId: string }) => unknown,
): Promise<string[]> {
  const cutoff = new Date(Date.now() - staleMinutes * 60000).toISOString();
  const stale = await listStaleRunningJobs(db, cutoff);
  const requeued: string[] = [];
  for (const job of stale) {
    await appendJobLog(db, job.id, `[flare] requeued: no executor heartbeat for ${staleMinutes}m+\n`);
    if (!(await releaseJob(db, job.id))) continue;
    await rollupRunStatus(db, job.run_id);
    await queue.send({ runId: job.run_id, jobId: job.id, repo: job.repo, sha: job.sha });
    await onQueued?.({ runId: job.run_id, jobId: job.id });
    requeued.push(job.id);
  }
  return requeued;
}

// Silent-job recovery (cron): a running job with no progress for
// `staleMinutes` is replaced by a fresh copy under a NEW job id instead
// of being reset in place. Seats key their container by job id, so a
// reset would send the re-run to the same (possibly hung) container; a
// fresh id gets a fresh seat, and the old execution's late result is
// dropped because updateRunningJob only writes `running` rows. Every
// write is conditional on the row still being `running` with the same
// updated_at, so a result that lands meanwhile always wins. One re-run
// per job: a copy that goes silent again is marked `error` instead of
// looping. Cost: one indexed `status = 'running'` read (≤ seat cap rows)
// plus 3-4 single-row writes per recovered job, at most `limit` a tick.
export const RERUN_MARKER = "[flare] re-run of ";
// The copy's id carries the cap: executors overwrite `log` on their
// final report, so a log marker alone would vanish and re-runs repeat.
export const RERUN_ID_PREFIX = "rerun-";

export interface SilentJobRow {
  id: string;
  run_id: string;
  updated_at: string;
  log: string;
}

export function silentJobAction(job: { id: string; log: string }): "rerun" | "give-up" {
  return job.id.startsWith(RERUN_ID_PREFIX) || job.log.startsWith(RERUN_MARKER) ? "give-up" : "rerun";
}

export async function recoverSilentJobs(
  db: Db,
  opts: { staleMinutes?: number; limit?: number; newId?: () => string; now?: () => string; onlyId?: string } = {},
): Promise<{ rerun: { oldId: string; newId: string; runId: string }[]; gaveUp: { jobId: string; runId: string }[] }> {
  const now = opts.now ?? (() => new Date().toISOString());
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const cutoff = new Date(Date.parse(now()) - (opts.staleMinutes ?? 20) * 60000).toISOString();
  // onlyId: a seat that knows its executor is gone (seat-do alarm) recovers
  // its own job at once instead of waiting out the staleness window.
  const { results } = opts.onlyId
    ? await db
        .prepare("SELECT id, run_id, updated_at, substr(log, 1, 80) AS log FROM jobs WHERE id = ? AND status = 'running'")
        .bind(opts.onlyId)
        .all<SilentJobRow>()
    : await db
        .prepare(
          "SELECT id, run_id, updated_at, substr(log, 1, 80) AS log FROM jobs WHERE status = 'running' AND updated_at < ? ORDER BY updated_at ASC LIMIT ?",
        )
        .bind(cutoff, opts.limit ?? 10)
        .all<SilentJobRow>();
  const out: { rerun: { oldId: string; newId: string; runId: string }[]; gaveUp: { jobId: string; runId: string }[] } = { rerun: [], gaveUp: [] };
  for (const job of results) {
    const ts = now();
    if (silentJobAction(job) === "give-up") {
      const res = (await db
        .prepare(
          "UPDATE jobs SET status = 'error', finished_at = ?, updated_at = ?, log = log || ? WHERE id = ? AND status = 'running' AND updated_at = ?",
        )
        .bind(ts, ts, `[flare] no progress for ${opts.staleMinutes ?? 20}m again after one re-run; marked error\n`, job.id, job.updated_at)
        .run()) as { meta?: { changes?: number } };
      if ((res?.meta?.changes ?? 0) > 0) {
        await rollupRunStatus(db, job.run_id);
        out.gaveUp.push({ jobId: job.id, runId: job.run_id });
      }
      continue;
    }
    const id = `${RERUN_ID_PREFIX}${newId()}`;
    await db
      .prepare(
        `INSERT INTO jobs (id, run_id, status, log, created_at, updated_at, name, definition, result, triage, labels, priority, attempts, retained_until, prior_ms, billed_ms)
         SELECT ?, run_id, 'queued', ?, created_at, ?, name, definition, '', '', labels, priority, attempts, retained_until, 0, 0
         FROM jobs WHERE id = ? AND status = 'running' AND updated_at = ?`,
      )
      .bind(id, `${RERUN_MARKER}${job.id} (no progress for ${opts.staleMinutes ?? 20}m)\n`, ts, job.id, job.updated_at)
      .run();
    const res = (await db
      .prepare(
        "UPDATE jobs SET status = 'skipped', result = ?, finished_at = ?, updated_at = ?, log = log || ? WHERE id = ? AND status = 'running' AND updated_at = ?",
      )
      .bind(supersededResult(id), ts, ts, `[flare] no progress; superseded by re-run ${id}, a late result from this execution is ignored\n`, job.id, job.updated_at)
      .run()) as { meta?: { changes?: number } };
    if ((res?.meta?.changes ?? 0) === 0) {
      // The job finished (or moved) meanwhile: its result wins, drop the copy.
      await db.prepare("DELETE FROM jobs WHERE id = ? AND status = 'queued'").bind(id).run();
      continue;
    }
    await rollupRunStatus(db, job.run_id);
    out.rerun.push({ oldId: job.id, newId: id, runId: job.run_id });
  }
  return out;
}

// Per-job retry policy (`retry: N` in flare.yml): while attempts remain,
// a failed job is requeued for another try instead of going terminal —
// flaky suites stop paging humans. The conditional release means a
// concurrent finish always wins; the attempt stamp is bounded by the
// policy so this can never loop forever.
export async function maybeRetryJob(
  db: Db,
  queue: QueueSender,
  jobId: string,
  onQueued?: (job: { runId: string; jobId: string }) => unknown,
): Promise<boolean> {
  const job = await getJobWithRun(db, jobId);
  if (!job) return false;
  const retryMax = readRetryPolicy(job.definition);
  if (retryMax <= 0 || (job.attempts ?? 0) >= retryMax) return false;
  if (!(await releaseJob(db, jobId, { bill: true }))) return false;
  await bumpJobAttempt(db, jobId);
  await appendJobLog(db, jobId, `[flare] retrying after failure (attempt ${(job.attempts ?? 0) + 2}/${retryMax + 1})\n`);
  await rollupRunStatus(db, job.run_id);
  await queue.send({ runId: job.run_id, jobId, repo: job.repo, sha: job.sha });
  await onQueued?.({ runId: job.run_id, jobId });
  return true;
}
