import type { Db } from "./db";

// One run per commit (opt-in per repository). GitHub sends a `push` and a
// `pull_request` (opened/synchronize/reopened) webhook for the same head
// commit of a PR branch; both used to dispatch a full run of the same
// tree, doubling CI work. With this on, the FIRST of the two to arrive
// runs and the other is skipped — exactly one full run per commit:
//
// - push before the PR is opened: the push run is the commit's run; the
//   later `opened` event for the same sha is skipped.
// - fork PRs: no push webhook reaches the base repo, so the PR run runs.
// - reopened / retargeted with the same head: an earlier run exists, so
//   it is skipped (a new head always runs).
// - stacked PRs: keyed by commit, not branch, so they behave the same.
// - protected branches (default branch, main/master, release/*) always
//   get their own push run, even if a PR run of that sha already exists.
// - a cancelled earlier run does not count: the next event runs again.
//
// Setting `one_run_per_commit_repos`: JSON array of "owner/name" (or
// "*" for all); empty/unset = off everywhere.

export const ONE_RUN_SETTING = "one_run_per_commit_repos";

export function oneRunEnabled(raw: string | null, repo: string): boolean {
  if (!raw) return false;
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return false;
    return list.some((r) => r === "*" || (typeof r === "string" && r.toLowerCase() === repo.toLowerCase()));
  } catch {
    return false;
  }
}

export function isProtectedRunBranch(branch: string, defaultBranch?: string): boolean {
  if (!branch) return true;
  if (defaultBranch && branch === defaultBranch) return true;
  return branch === "main" || branch === "master" || branch === "release" || branch.startsWith("release/");
}

// The live (non-cancelled) push/PR run already covering this commit, if any.
export async function existingCommitRun(db: Db, repo: string, sha: string): Promise<{ id: string; event: string } | null> {
  return await db
    .prepare(
      `SELECT id, event FROM runs
       WHERE repo = ? AND sha = ? AND event IN ('push', 'pull_request') AND status NOT IN ('cancelled', 'skipped')
       ORDER BY created_at ASC LIMIT 1`,
    )
    .bind(repo, sha)
    .first<{ id: string; event: string }>();
}

// Job-set guard: a run only covers this webhook when it holds every job
// this event would fan out. A pipeline whose push and pull_request job
// sets differ (event filters, profiles, paths) keeps both runs.
export async function runCoversJobs(db: Db, runId: string, jobNames: string[]): Promise<boolean> {
  if (jobNames.length === 0) return true;
  const rows = await db.prepare("SELECT DISTINCT name FROM jobs WHERE run_id = ?").bind(runId).all<{ name: string }>();
  const have = new Set(rows.results.map((r) => r.name));
  return jobNames.every((name) => have.has(name));
}

// Decide whether this webhook should skip because the commit already ran.
// Pass `jobNames` (this event's expanded job names) to apply the job-set guard.
export async function oneRunSkip(
  db: Db,
  opts: { enabledRaw: string | null; repo: string; sha: string; event: string; branch: string; defaultBranch?: string; jobNames?: string[] },
): Promise<{ id: string; event: string } | null> {
  if (opts.event !== "push" && opts.event !== "pull_request") return null;
  if (!oneRunEnabled(opts.enabledRaw, opts.repo)) return null;
  // Protected-branch pushes (merges to main, release branches) always run.
  if (opts.event === "push" && isProtectedRunBranch(opts.branch, opts.defaultBranch)) return null;
  const existing = await existingCommitRun(db, opts.repo, opts.sha);
  if (!existing || !opts.jobNames) return existing;
  return (await runCoversJobs(db, existing.id, opts.jobNames)) ? existing : null;
}
