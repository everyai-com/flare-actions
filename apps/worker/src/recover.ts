// Lost-webhook recovery. GitHub occasionally drops or fails a push /
// pull_request delivery; the commit then never becomes a run and the PR
// shows no Flare status at all (sahadeva #214 and #218, Dec 2026). A
// bounded cron pass lists open PRs of opted-in repos and dispatches a
// normal run for any head that is old enough and has no run row at all.
//
// - Opt-in per repo (`recover_missed_webhooks`: JSON array of owner/name
//   or "*"), off by default; unset it to roll back.
// - Any existing run for the sha counts, cancelled or skipped included,
//   so superseded heads are never revived.
// - Draft and bot PRs are left alone unless their branch already had a
//   run (that is, they normally get runs).
// - Bounded: repos per pass, PRs per repo (one page), runs per pass.
// Pure logic with injected I/O so tests stay runtime-free.

export const RECOVER_SETTING = "recover_missed_webhooks";
export const RECOVER_CHECKED_AT = "recover_checked_at";
export const RECOVER_INTERVAL_MS = 10 * 60_000;
export const RECOVER_MIN_AGE_MS = 10 * 60_000;
export const RECOVER_MAX_REPOS = 10;
export const RECOVER_MAX_PER_PASS = 5;

export interface OpenPull {
  number: number;
  headSha: string;
  headRef: string;
  draft: boolean;
  bot: boolean;
  updatedAt: string;
}

export interface RecoverDeps {
  listOpenPulls(repo: string): Promise<OpenPull[] | null>;
  hasRunForSha(repo: string, sha: string): Promise<boolean>;
  hasRunForBranch(repo: string, branch: string): Promise<boolean>;
  dispatch(repo: string, pull: OpenPull): Promise<string | null>;
}

export interface Recovered {
  repo: string;
  pr: number;
  sha: string;
  runId: string;
}

export function recoverEnabledRepos(raw: string | null, candidates: string[]): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (trimmed === "*" || trimmed === '"*"') return candidates;
  let list: unknown;
  try {
    list = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const allowed = new Set(list.filter((r): r is string => typeof r === "string"));
  return candidates.filter((r) => allowed.has(r));
}

export function isBotLogin(login: string, type: string): boolean {
  return type === "Bot" || login.endsWith("[bot]");
}

// Maps one GitHub `GET /pulls` item; returns null for anything malformed.
export function toOpenPull(raw: unknown): OpenPull | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as {
    number?: unknown;
    draft?: unknown;
    updated_at?: unknown;
    head?: { sha?: unknown; ref?: unknown };
    user?: { login?: unknown; type?: unknown };
  };
  if (typeof p.number !== "number" || typeof p.updated_at !== "string") return null;
  const sha = p.head?.sha;
  const ref = p.head?.ref;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha) || typeof ref !== "string" || !ref) return null;
  const login = typeof p.user?.login === "string" ? p.user.login : "";
  const type = typeof p.user?.type === "string" ? p.user.type : "";
  return { number: p.number, headSha: sha, headRef: ref, draft: p.draft === true, bot: isBotLogin(login, type), updatedAt: p.updated_at };
}

export async function recoverMissedWebhooks(
  deps: RecoverDeps,
  repos: string[],
  now: number,
  opts: { minAgeMs?: number; maxRepos?: number; maxPerPass?: number } = {},
): Promise<Recovered[]> {
  const minAge = opts.minAgeMs ?? RECOVER_MIN_AGE_MS;
  const maxPerPass = opts.maxPerPass ?? RECOVER_MAX_PER_PASS;
  const out: Recovered[] = [];
  for (const repo of repos.slice(0, opts.maxRepos ?? RECOVER_MAX_REPOS)) {
    if (out.length >= maxPerPass) break;
    const pulls = await deps.listOpenPulls(repo);
    if (!pulls) continue;
    const seen = new Set<string>();
    for (const pull of pulls) {
      if (out.length >= maxPerPass) break;
      if (seen.has(pull.headSha)) continue;
      seen.add(pull.headSha);
      const updated = Date.parse(pull.updatedAt);
      if (!Number.isFinite(updated) || now - updated < minAge) continue;
      if (await deps.hasRunForSha(repo, pull.headSha)) continue;
      if ((pull.draft || pull.bot) && !(await deps.hasRunForBranch(repo, pull.headRef))) continue;
      // One bad head (pipeline missing, GitHub hiccup) must not stop the pass.
      const runId = await deps.dispatch(repo, pull).catch(() => null);
      if (runId) out.push({ repo, pr: pull.number, sha: pull.headSha, runId });
    }
  }
  return out;
}
