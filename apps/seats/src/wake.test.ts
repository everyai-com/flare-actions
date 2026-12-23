import { describe, expect, it } from "vitest";
import { chainDecision, deliverWake, SEAT_UNCONFIGURED, type SeatStub } from "./wake.ts";

function stub(status: number, body: unknown = {}): SeatStub & { calls: number } {
  const s = {
    calls: 0,
    async fetch(): Promise<Response> {
      s.calls++;
      return Response.json(body, { status });
    },
  };
  return s;
}

describe("deliverWake", () => {
  it("acks a V2 success without touching V1", async () => {
    const v2 = stub(200, { ok: true });
    const v1 = stub(200);
    expect(await deliverWake("j", v2, v1)).toEqual({ action: "ack", via: "v2", status: 200 });
    expect(v1.calls).toBe(0);
  });

  it("falls back to V1 when V2 has no seat image", async () => {
    const v2 = stub(503, { code: SEAT_UNCONFIGURED });
    const v1 = stub(200, { ok: true });
    expect(await deliverWake("j", v2, v1)).toEqual({ action: "ack", via: "v1", status: 200 });
    expect(v1.calls).toBe(1);
  });

  it("retries (never acks) a seat 5xx", async () => {
    expect((await deliverWake("j", stub(500, { ok: false }), stub(200))).action).toBe("retry");
    expect((await deliverWake("j", stub(503, { code: SEAT_UNCONFIGURED }), stub(500))).action).toBe("retry");
  });

  it("acks 4xx (bad wake payloads never loop)", async () => {
    expect((await deliverWake("j", stub(400), stub(200))).action).toBe("ack");
  });

  it("hands off (acks) a seat still running the job after the hand-off window", async () => {
    const running: SeatStub = { fetch: () => new Promise<Response>(() => undefined) };
    expect(await deliverWake("j", running, stub(200), 10)).toEqual({ action: "ack", via: "v2", status: 202 });
  });

  it("still retries a seat that fails inside the window", async () => {
    expect((await deliverWake("j", stub(500), stub(200), 1000)).action).toBe("retry");
  });
});

describe("chainDecision", () => {
  const tok = () => "T";
  it("first plain wake starts the one chain", () => {
    expect(chainDecision(undefined, undefined, false, tok)).toEqual({ nudge: false, token: "T" });
  });
  it("the live chain's own wake keeps it", () => {
    expect(chainDecision("A", "A", false, tok)).toEqual({ nudge: false, token: "A" });
  });
  it("duplicate chains (other token or legacy untokened) run as nudges and die out", () => {
    expect(chainDecision("A", "B", false, tok)).toEqual({ nudge: true, token: null });
    expect(chainDecision("A", undefined, false, tok)).toEqual({ nudge: true, token: null });
  });
  it("nudges never touch the chain", () => {
    expect(chainDecision(undefined, undefined, true, tok)).toEqual({ nudge: true, token: null });
  });
});
