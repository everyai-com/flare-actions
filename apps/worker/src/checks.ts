import type { JobRow } from "./db";
import { getInstallationToken, mintAppJwt, postCommitStatus } from "./github";

// GitHub Check Runs: per-job checks with a rich output summary, so
// failures surface on the PR/commit page with the failing command and
// its output tail (commit statuses only give a colored dot). Needs the
// `checks: write` App permission — requested by the Connect manifest;
// env-managed apps must grant it themselves. Best-effort like every
// GitHub call: failures log, never throw, never block a status update.

export type CheckConclusion = "success" | "failure" | "cancelled" | "skipped" | "timed_out" | "neutral";

function timedOut(result: string): boolean {
  try {
    const parsed = JSON.parse(result) as { timedOut?: unknown };
    return parsed?.timedOut === true;
  } catch {
    return false;
  }
}

export function checkConclusion(job: JobRow): CheckConclusion {
  if (job.status === "success") return "success";
  if (job.status === "cancelled") return "cancelled";
  if (job.status === "skipped") return "skipped";
  if (job.status === "failure" || job.status === "error") {
    return timedOut(job.result) ? "timed_out" : "failure";
  }
  return "neutral";
}

export interface CheckOutput {
  title: string;
  summary: string;
  annotations: CheckAnnotation[];
}

// GitHub renders annotations as inline PR comments. Compilers, linters,
// and test runners overwhelmingly print `path:line[:col]` or
// `path(line,col)`; we extract those bounded, well-formed matches and
// leave everything else alone — a guessed path is worse than none.
export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "failure";
  message: string;
}

const ANNOTATION_COLON_RE = /(^|[\s([])([\w][\w./-]*\.\w{1,10}):(\d{1,6})(?::(\d{1,6}))?/;
const ANNOTATION_PAREN_RE = /(^|[\s([])([\w][\w./-]*\.\w{1,10})\((\d{1,6}),\d{1,6}\)/;

export function checkAnnotations(output: string, limit = 10): CheckAnnotation[] {
  const out: CheckAnnotation[] = [];
  const seen = new Set<string>();
  for (const line of output.split("\n")) {
    if (out.length >= limit) break;
    const beforeMatch = line.indexOf("://");
    const match = ANNOTATION_COLON_RE.exec(line) ?? ANNOTATION_PAREN_RE.exec(line);
    if (!match || match.index === undefined) continue;
    if (beforeMatch !== -1 && beforeMatch < match.index) continue; // URL, not a file
    const path = match[2];
    const lineNo = Number(match[3]);
    if (!path || !Number.isInteger(lineNo) || lineNo < 1) continue;
    if (path.startsWith("/") || path.includes("..")) continue; // repo-relative only
    const key = `${path}:${lineNo}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path,
      start_line: lineNo,
      end_line: lineNo,
      annotation_level: "failure",
      message: line.trim().slice(0, 300),
    });
  }
  return out;
}

// The check output agents and humans both want: which command failed,
// its exit code, and a bounded tail — plus the AI triage when present.
export function checkOutput(job: JobRow): CheckOutput {
  let failing: { command: string; exitCode: number; output: string } | null = null;
  try {
    const parsed = JSON.parse(job.result) as { steps?: unknown };
    if (parsed && Array.isArray(parsed.steps)) {
      for (const s of parsed.steps) {
        if (typeof s !== "object" || s === null) continue;
        const rec = s as Record<string, unknown>;
        if (typeof rec.exitCode === "number" && rec.exitCode !== 0 && typeof rec.command === "string") {
          failing = {
            command: rec.command,
            exitCode: rec.exitCode,
            output: typeof rec.output === "string" ? rec.output : "",
          };
          break;
        }
      }
    }
  } catch {
    // Legacy or missing structured result: fall back to the triage/status.
  }
  const name = job.name || job.id.slice(0, 8);
  if (!failing) {
    return {
      title: `${name}: ${job.status}`.slice(0, 255),
      summary: (job.triage || `job ${job.status}`).slice(0, 60000),
      annotations: [],
    };
  }
  const lines: string[] = [`\`${failing.command}\` exited ${failing.exitCode}`];
  if (job.triage) lines.push("", job.triage.slice(0, 1200));
  lines.push("", "```", failing.output.slice(-3000), "```");
  return {
    title: `${name}: \`${failing.command.trim().slice(0, 60)}\` failed (exit ${failing.exitCode})`.slice(0, 255),
    summary: lines.join("\n").slice(0, 60000),
    annotations: checkAnnotations(failing.output),
  };
}

// Per-job commit status: one `flare/<job>` context per job, so a red
// commit says WHICH job failed and why without opening anything. The
// Statuses API needs only statuses:write — check runs (checks:write)
// are refused on installs that never re-ran Connect, which left
// commits with a single context-free "flare-actions" status.
export function jobStatusContext(job: JobRow): string {
  const slug = (job.name || job.id.slice(0, 8))
    .toLowerCase()
    .replace(/\(shard=(\d+)\/\d+\)/g, "$1")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `flare/${slug || job.id.slice(0, 8)}`.slice(0, 100);
}

export function jobStatusState(job: JobRow): "success" | "failure" | "error" {
  if (job.status === "success" || job.status === "skipped") return "success";
  if (job.status === "error") return "error";
  return "failure";
}

export function jobStatusDescription(job: JobRow): string {
  const mins = job.started_at && job.finished_at ? (Date.parse(job.finished_at) - Date.parse(job.started_at)) / 60000 : NaN;
  const took = Number.isFinite(mins) && mins >= 0 ? ` in ${mins < 1 ? "<1" : Math.round(mins)}m` : "";
  if (job.status === "success") return `Passed${took}`;
  if (job.status === "skipped") return "Skipped";
  if (job.status === "cancelled") return "Cancelled";
  const title = checkOutput(job).title;
  const name = job.name || job.id.slice(0, 8);
  const reason = title.startsWith(`${name}: `) ? title.slice(name.length + 2) : title;
  return `${checkConclusion(job) === "timed_out" ? "Timed out" : "Failed"}${took}: ${reason}`.replace(/\s+/g, " ").slice(0, 140);
}

// app_settings key holding the main worker's public origin, recorded
// from verified webhooks so the seats worker (no request) can link too.
export const PUBLIC_ORIGIN_KEY = "public_origin";

export function jobRunUrl(origin: string | undefined, runId: string): string | undefined {
  if (!origin) return undefined;
  return `${origin.replace(/\/$/, "")}/dashboard#/runs/${encodeURIComponent(runId)}`;
}

export interface CheckEnv {
  appId?: string;
  privateKey?: string;
  installationId: number | null;
  repo: string;
  sha: string;
  // Dashboard origin for the details link; "" omits it (seats have none).
  origin?: string;
}

export async function reportJobCheck(env: CheckEnv, job: JobRow): Promise<boolean> {
  try {
    if (!env.installationId || !env.appId || !env.privateKey) return false;
    const jwt = await mintAppJwt(env.appId, env.privateKey);
    const token = await getInstallationToken(jwt, env.installationId);
    if (!token) return false;
    const statusOk = await postCommitStatus(token, env.repo, env.sha, jobStatusState(job), jobRunUrl(env.origin, job.run_id), {
      context: jobStatusContext(job),
      description: jobStatusDescription(job),
    }).catch(() => false);
    console.log(JSON.stringify({ level: statusOk ? "info" : "warn", msg: "github job status posted", ok: statusOk, repo: env.repo, job: job.id }));
    const output = checkOutput(job);
    const res = await fetch(`https://api.github.com/repos/${env.repo}/check-runs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "flare-actions",
      },
      body: JSON.stringify({
        name: `flare / ${job.name || job.id.slice(0, 8)}`,
        head_sha: env.sha,
        status: "completed",
        conclusion: checkConclusion(job),
        ...(job.started_at ? { started_at: job.started_at } : {}),
        ...(job.finished_at ? { completed_at: job.finished_at } : {}),
        ...(env.origin ? { details_url: jobRunUrl(env.origin, job.run_id) } : {}),
        output: {
          title: output.title,
          summary: output.summary,
          ...(output.annotations.length > 0 ? { annotations: output.annotations } : {}),
        },
      }),
    });
    console.log(JSON.stringify({ level: res.ok ? "info" : "warn", msg: "github check posted", ok: res.ok, repo: env.repo, job: job.id }));
    return res.ok;
  } catch (err) {
    console.log(JSON.stringify({ level: "warn", msg: "github check failed", job: job.id, error: String(err) }));
    return false;
  }
}
