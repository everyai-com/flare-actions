import { describe, expect, it } from "vitest";
import { isBotLogin, recoverEnabledRepos, recoverMissedWebhooks, toOpenPull, type OpenPull, type RecoverDeps } from "./recover";

const NOW = Date.parse("2026-12-22T14:00:00Z");
const old = "2026-12-22T13:00:00Z";
const sha = (c: string) => c.repeat(40);
const pull = (n: number, c: string, extra: Partial<OpenPull> = {}): OpenPull => ({
  number: n, headSha: sha(c), headRef: `agent/b${n}`, draft: false, bot: false, updatedAt: old, ...extra,
});

function fake(pulls: Record<string, OpenPull[] | null>, runShas: string[] = [], runBranches: string[] = []) {
  const dispatched: string[] = [];
  const deps: RecoverDeps = {
    listOpenPulls: async (repo) => pulls[repo] ?? null,
    hasRunForSha: async (_r, s) => runShas.includes(s),
    hasRunForBranch: async (_r, b) => runBranches.includes(b),
    dispatch: async (repo, p) => {
      dispatched.push(`${repo}#${p.number}`);
      return `run-${p.number}`;
    },
  };
  return { deps, dispatched };
}

describe("recoverEnabledRepos", () => {
  it("is off by default and per repo", () => {
    expect(recoverEnabledRepos(null, ["a/b"])).toEqual([]);
    expect(recoverEnabledRepos("not json", ["a/b"])).toEqual([]);
    expect(recoverEnabledRepos('["a/b"]', ["a/b", "c/d"])).toEqual(["a/b"]);
    expect(recoverEnabledRepos("*", ["a/b", "c/d"])).toEqual(["a/b", "c/d"]);
  });
});

describe("recoverMissedWebhooks", () => {
  it("dispatches an open PR head with no run once it is 10 minutes old", async () => {
    const { deps, dispatched } = fake({ "o/r": [pull(214, "a")] });
    const out = await recoverMissedWebhooks(deps, ["o/r"], NOW);
    expect(dispatched).toEqual(["o/r#214"]);
    expect(out).toEqual([{ repo: "o/r", pr: 214, sha: sha("a"), runId: "run-214" }]);
  });

  it("leaves heads that already have any run (cancelled or skipped too)", async () => {
    const { deps, dispatched } = fake({ "o/r": [pull(1, "a")] }, [sha("a")]);
    await recoverMissedWebhooks(deps, ["o/r"], NOW);
    expect(dispatched).toEqual([]);
  });

  it("waits while the webhook may still arrive (younger than 10 min)", async () => {
    const { deps, dispatched } = fake({ "o/r": [pull(1, "a", { updatedAt: "2026-12-22T13:55:00Z" })] });
    await recoverMissedWebhooks(deps, ["o/r"], NOW);
    expect(dispatched).toEqual([]);
  });

  it("skips draft and bot PRs unless their branch normally gets runs", async () => {
    const draft = pull(2, "b", { draft: true });
    const bot = pull(3, "c", { bot: true });
    const usual = pull(4, "d", { draft: true });
    const { deps, dispatched } = fake({ "o/r": [draft, bot, usual] }, [], [usual.headRef]);
    await recoverMissedWebhooks(deps, ["o/r"], NOW);
    expect(dispatched).toEqual(["o/r#4"]);
  });

  it("caps runs per pass and repos per pass; a failed listing is skipped", async () => {
    const many = Array.from({ length: 8 }, (_, i) => pull(i + 1, "0123456789abcdef"[i]));
    const { deps, dispatched } = fake({ "x/y": null, "o/r": many, "p/q": [pull(99, "f")] });
    await recoverMissedWebhooks(deps, ["x/y", "o/r", "p/q"], NOW, { maxPerPass: 5 });
    expect(dispatched).toHaveLength(5);
    const two = fake({ "a/a": [pull(1, "a")], "b/b": [pull(2, "b")] });
    await recoverMissedWebhooks(two.deps, ["a/a", "b/b"], NOW, { maxRepos: 1 });
    expect(two.dispatched).toEqual(["a/a#1"]);
  });

  it("dispatches a shared head once", async () => {
    const { deps, dispatched } = fake({ "o/r": [pull(1, "a"), pull(2, "a")] });
    await recoverMissedWebhooks(deps, ["o/r"], NOW);
    expect(dispatched).toEqual(["o/r#1"]);
  });
});

describe("toOpenPull", () => {
  it("maps GitHub items and rejects malformed ones", () => {
    const p = toOpenPull({ number: 5, draft: true, updated_at: old, head: { sha: sha("a"), ref: "x" }, user: { login: "coderabbitai[bot]", type: "Bot" } });
    expect(p).toEqual({ number: 5, headSha: sha("a"), headRef: "x", draft: true, bot: true, updatedAt: old });
    expect(toOpenPull({ number: 5, updated_at: old, head: { sha: "zz", ref: "x" } })).toBeNull();
    expect(toOpenPull(null)).toBeNull();
    expect(isBotLogin("dependabot[bot]", "User")).toBe(true);
    expect(isBotLogin("phani", "User")).toBe(false);
  });
});
