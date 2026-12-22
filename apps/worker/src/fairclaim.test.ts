import { describe, expect, it } from "vitest";
import { outranks } from "./db";

const at = (m: number) => new Date(Date.UTC(2026, 11, 22, 10, m)).toISOString();

describe("outranks (fair seat order)", () => {
  it("higher priority wins regardless of age", () => {
    expect(outranks({ priority: 9, created_at: at(50) }, { priority: 0, created_at: at(0) })).toBe(true);
    expect(outranks({ priority: 0, created_at: at(0) }, { priority: 9, created_at: at(50) })).toBe(false);
  });
  it("same priority: older by more than the grace wins", () => {
    expect(outranks({ priority: 0, created_at: at(0) }, { priority: 0, created_at: at(11) })).toBe(true);
    expect(outranks({ priority: 0, created_at: at(0) }, { priority: 0, created_at: at(9) })).toBe(false);
  });
  it("is asymmetric for every pair, so two jobs cannot yield to each other", () => {
    const jobs = [0, 5, 9].flatMap((p) => [0, 5, 15, 40].map((m) => ({ priority: p, created_at: at(m) })));
    for (const a of jobs) for (const b of jobs) expect(outranks(a, b) && outranks(b, a)).toBe(false);
  });
  it("unparseable timestamps never force a yield", () => {
    expect(outranks({ priority: 0, created_at: "x" }, { priority: 0, created_at: at(30) })).toBe(false);
  });
});
