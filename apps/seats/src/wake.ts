// Seat wake routing, runtime-free so vitest can drive it with fakes.
//
// V2 (durable_object policy) serves new jobs. When V2 has no seat
// image (e.g. a seats deploy without Docker left the container app's
// image empty) it answers 503 `seat_unconfigured` before claiming the
// job; we then fall back to the V1 seat so jobs keep running instead of
// silently sitting in `queued`. Any other 5xx is a transient failure:
// the wake must be retried, never acked (acking dropped every wake
// from 2026-12-01 to 2026-12-19 — 4.9k jobs stuck in queued).

export type SeatStub = { fetch(req: Request): Promise<Response> };

export const SEAT_UNCONFIGURED = "seat_unconfigured";

// status 202 = handed off: the seat is still running the job.
export type WakeOutcome = { action: "ack" | "retry"; via: "v2" | "v1"; status: number };

// nudge: a one-shot wake (seat handoff, cron) that never starts its own
// re-wake chain when seats are saturated; the job's dispatch wake owns
// the single chain. Keeps re-wakes from multiplying under load.
// One re-wake chain per job. Before Dec 2026 every cron wake and yield
// started another self-sustaining 60s chain (24h horizon), so a waiting
// job carried ~10 chains: ~30k wakes and ~150 D1 queries/s at 150 queued.
// The job's seat DO stores the token of its one live chain; a plain wake
// carrying another token (or none, while a chain is live) is a duplicate
// and runs as a nudge: one claim attempt, no re-wake, so it dies out.
export function chainDecision(
  stored: string | undefined,
  incoming: string | undefined,
  nudge: boolean,
  newToken: () => string = () => crypto.randomUUID(),
): { nudge: boolean; token: string | null } {
  if (nudge) return { nudge: true, token: null };
  if (stored && incoming !== stored) return { nudge: true, token: null };
  return { nudge: false, token: stored ?? newToken() };
}

function runRequest(jobId: string, nudge: boolean, chain?: string): Request {
  return new Request("https://seat/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(nudge ? { jobId, nudge: true } : chain ? { jobId, chain } : { jobId }),
  });
}

async function unconfigured(res: Response): Promise<boolean> {
  if (res.status !== 503) return false;
  const body = (await res.clone().json().catch(() => ({}))) as { code?: unknown };
  return body.code === SEAT_UNCONFIGURED;
}

/** Run a job on V2, falling back to V1 when V2 has no image. Returns the response to relay. */
export async function runOnSeat(jobId: string, v2: SeatStub, v1: SeatStub, nudge = false, chain?: string): Promise<{ res: Response; via: "v2" | "v1" }> {
  const first = await v2.fetch(runRequest(jobId, nudge, chain));
  if (!(await unconfigured(first))) return { res: first, via: "v2" };
  console.log(JSON.stringify({ level: "warn", msg: "seat v2 unconfigured; falling back to v1", jobId }));
  return { res: await v1.fetch(runRequest(jobId, nudge, chain)), via: "v1" };
}

// How long a queue wake waits for the seat's answer before handing the
// job off. Seats answer fast when they refuse (unconfigured, ineligible,
// claim lost, saturated) and only stay open while a job RUNS; the DO
// keeps running after the caller lets go (pending I/O + its alarm keep
// it alive). Awaiting whole jobs pinned the consumer at concurrency 1,
// so ~10 jobs ran at once fleet-wide and the backlog crawled.
export const WAKE_HANDOFF_MS = 20_000;

/** Decide what a queue wake does with the seat's answer: 5xx retries, anything else acks. */
export async function deliverWake(
  jobId: string,
  v2: SeatStub,
  v1: SeatStub,
  handoffMs: number = WAKE_HANDOFF_MS,
  nudge = false,
  chain?: string,
): Promise<WakeOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const handedOff = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), handoffMs);
  });
  const answered = runOnSeat(jobId, v2, v1, nudge, chain);
  // The seat may still settle after the hand-off; never leave that rejection unhandled.
  answered.catch(() => undefined);
  try {
    const out = await Promise.race([answered, handedOff]);
    if (out === null) return { action: "ack", via: "v2", status: 202 };
    return { action: out.res.status >= 500 ? "retry" : "ack", via: out.via, status: out.res.status };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
