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

export type WakeOutcome = { action: "ack" | "retry"; via: "v2" | "v1"; status: number };

function runRequest(jobId: string): Request {
  return new Request("https://seat/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId }),
  });
}

async function unconfigured(res: Response): Promise<boolean> {
  if (res.status !== 503) return false;
  const body = (await res.clone().json().catch(() => ({}))) as { code?: unknown };
  return body.code === SEAT_UNCONFIGURED;
}

/** Run a job on V2, falling back to V1 when V2 has no image. Returns the response to relay. */
export async function runOnSeat(jobId: string, v2: SeatStub, v1: SeatStub): Promise<{ res: Response; via: "v2" | "v1" }> {
  const first = await v2.fetch(runRequest(jobId));
  if (!(await unconfigured(first))) return { res: first, via: "v2" };
  console.log(JSON.stringify({ level: "warn", msg: "seat v2 unconfigured; falling back to v1", jobId }));
  return { res: await v1.fetch(runRequest(jobId)), via: "v1" };
}

/** Decide what a queue wake does with the seat's answer: 5xx retries, anything else acks. */
export async function deliverWake(jobId: string, v2: SeatStub, v1: SeatStub): Promise<WakeOutcome> {
  const { res, via } = await runOnSeat(jobId, v2, v1);
  return { action: res.status >= 500 ? "retry" : "ack", via, status: res.status };
}
