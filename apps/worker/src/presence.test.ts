import { describe, expect, it } from "vitest";
import { evaluatePresence, HOST_DOWN_MS, parsePresenceBody, SEAT_QUIET_MS, type PresenceRow } from "./presence";

const NOW = Date.parse("2026-12-20T12:00:00Z");
function seat(seatId: string, ageMs: number, extra: Partial<PresenceRow> = {}): PresenceRow {
  return {
    id: `vm/${seatId}`, host: "vm", seat: seatId, version: "1", labels: "[]", busy: 0, disk_low: "[]",
    last_seen_at: new Date(NOW - ageMs).toISOString(), state: "up", disk_state: "ok", ...extra,
  };
}

describe("evaluatePresence", () => {
  it("is silent when everything is fresh", () => {
    const out = evaluatePresence([seat("1", 60_000), seat("2", 60_000)], [{ host: "vm", state: "up" }], NOW);
    expect(out.alerts).toEqual([]);
    expect(out.seatStates).toEqual([]);
  });

  it("alerts once when a seat goes quiet, not again on the next tick", () => {
    const out = evaluatePresence([seat("1", SEAT_QUIET_MS + 1), seat("2", 60_000)], [{ host: "vm", state: "up" }], NOW);
    expect(out.alerts.map((a) => a.kind)).toEqual(["seat_quiet"]);
    expect(out.seatStates).toEqual([{ id: "vm/1", state: "quiet", disk_state: "ok" }]);
    const again = evaluatePresence([seat("1", SEAT_QUIET_MS + 60_000, { state: "quiet" }), seat("2", 60_000)], [{ host: "vm", state: "up" }], NOW);
    expect(again.alerts).toEqual([]);
  });

  it("alerts host down only when every seat is quiet past 16 minutes", () => {
    const partial = evaluatePresence([seat("1", HOST_DOWN_MS + 1, { state: "quiet" }), seat("2", HOST_DOWN_MS - 60_000, { state: "quiet" })], [{ host: "vm", state: "up" }], NOW);
    expect(partial.alerts).toEqual([]);
    const down = evaluatePresence([seat("1", HOST_DOWN_MS + 1, { state: "quiet" }), seat("2", HOST_DOWN_MS + 1, { state: "quiet" })], [{ host: "vm", state: "up" }], NOW);
    expect(down.alerts.map((a) => a.kind)).toEqual(["host_down"]);
    expect(down.hostStates).toEqual([{ host: "vm", state: "down" }]);
  });

  it("alerts recovery for seat and host", () => {
    const out = evaluatePresence([seat("1", 1000, { state: "quiet" })], [{ host: "vm", state: "down" }], NOW);
    expect(out.alerts.map((a) => a.kind)).toEqual(["seat_back", "host_back"]);
  });

  it("alerts low disk with paths, then recovery", () => {
    const low = evaluatePresence([seat("1", 1000, { disk_low: JSON.stringify([{ path: "/var/lib/docker", freeGb: 3.2 }]) })], [], NOW);
    expect(low.alerts.map((a) => a.kind)).toEqual(["disk_low"]);
    expect(low.alerts[0]?.text).toContain("/var/lib/docker 3.2 GB");
    expect(low.hostStates).toEqual([{ host: "vm", state: "up" }]);
    const ok = evaluatePresence([seat("1", 1000, { disk_state: "low" })], [{ host: "vm", state: "up" }], NOW);
    expect(ok.alerts.map((a) => a.kind)).toEqual(["disk_ok"]);
  });

  it("keeps a quiet seat's disk state", () => {
    const out = evaluatePresence([seat("1", SEAT_QUIET_MS + 1, { state: "quiet", disk_state: "low" })], [{ host: "vm", state: "up" }], NOW);
    expect(out.alerts).toEqual([]);
  });
});

describe("parsePresenceBody", () => {
  it("validates names and bounds fields", () => {
    expect(parsePresenceBody({ host: "bad host", seat: "1" })).toBeTypeOf("string");
    expect(parsePresenceBody(null)).toBeTypeOf("string");
    const ok = parsePresenceBody({ host: "srv1", seat: "2", labels: ["linux", 3], busy: true, diskLow: [{ path: "/", freeGb: 1 }, "x"] });
    expect(ok).toEqual({ host: "srv1", seat: "2", version: "", labels: ["linux"], busy: true, diskLow: [{ path: "/", freeGb: 1 }] });
  });
});
