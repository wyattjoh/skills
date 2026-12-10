import { describe, expect, it } from "vitest";
import { addItem, emptyBacklog } from "./backlog-store/ops.ts";
import { claimPrSubscription, prLinkNeeds, reconcilePrLinks } from "./backlog-store/pr-links.ts";
import { validateBacklog, type Backlog, type PrSubscription } from "./backlog-store/schema.ts";

const NOW = "2026-12-09T00:00:00.000Z";
const PR = "github.com/a/b#7";
const isGithub = (host: string): boolean => host === "github.com";

const subscription = (pr: string, linked: boolean): PrSubscription => ({
  id: "11111111-1111-4111-8111-111111111111",
  pr,
  ...(linked ? { linked: true as const } : {}),
  baseline: { status: { state: "open", checks: "none", review: "none", url: "u" }, ids: [] },
});

const withItem = (prs: string[] | undefined, status: "open" | "done" = "open"): Backlog => {
  const added = addItem(emptyBacklog("app", null), { title: "work", now: NOW });
  if (!added.ok) throw new Error(added.reason);
  const [item] = added.backlog.items;
  return {
    ...added.backlog,
    items: [
      {
        ...item!,
        ...(prs === undefined ? {} : { prs }),
        ...(status === "done" ? { status, closedAt: NOW, outcome: "x" } : {}),
      },
    ],
  };
};

describe("item PR links", () => {
  it("accepts canonical links and a linked flag, and refuses anything else", () => {
    const ok = { ...withItem([PR]), prSubscriptions: [subscription(PR, true)] };
    expect(validateBacklog(ok).ok).toBe(true);
    const bad = validateBacklog({
      ...withItem(["nope", "nope"]),
      prSubscriptions: [{ ...subscription(PR, false), linked: false }],
    });
    expect(bad.ok ? [] : bad.errors).toEqual([
      "prSubscriptions[0].linked must be true when present",
      "i1.prs[0] must be a canonical host/owner/repo#number",
      "i1.prs[1] must be a canonical host/owner/repo#number",
      "i1.prs has a repeated ref",
    ]);
  });

  it("needs a baseline for a newly linked PR only", () => {
    const before = withItem(undefined);
    const after = withItem([PR]);
    expect(prLinkNeeds(before, after, isGithub)).toEqual([PR]);
    expect(prLinkNeeds(after, after, isGithub)).toEqual([]);
    expect(prLinkNeeds(after, after, isGithub, [PR])).toEqual([PR]);
    expect(
      prLinkNeeds(after, { ...after, prSubscriptions: [subscription(PR, false)] }, isGithub),
    ).toEqual([]);
  });

  it("subscribes a linked PR, removes it with its last open item, and keeps a manual one", () => {
    const linked = reconcilePrLinks(
      withItem(undefined),
      withItem([PR]),
      new Map([[PR, subscription(PR, false)]]),
      isGithub,
    );
    expect(linked.backlog.prSubscriptions?.map((entry) => [entry.pr, entry.linked])).toEqual([
      [PR, true],
    ]);
    const closed = reconcilePrLinks(
      { ...withItem([PR]), prSubscriptions: linked.backlog.prSubscriptions! },
      { ...withItem([PR], "done"), prSubscriptions: linked.backlog.prSubscriptions! },
      new Map(),
      isGithub,
    );
    expect(closed.backlog.prSubscriptions).toEqual([]);
    const manual = reconcilePrLinks(
      { ...withItem([PR]), prSubscriptions: [subscription(PR, false)] },
      { ...withItem([PR], "done"), prSubscriptions: [subscription(PR, false)] },
      new Map(),
      isGithub,
    );
    expect(manual.backlog.prSubscriptions?.length).toBe(1);
  });

  it("reports a link with no baseline as unconfirmed and claims a subscription by hand", () => {
    expect(
      reconcilePrLinks(withItem(undefined), withItem([PR]), new Map(), isGithub).unconfirmed,
    ).toEqual([PR]);
    const claimed = claimPrSubscription(
      { ...withItem([PR]), prSubscriptions: [subscription(PR, true)] },
      "11111111-1111-4111-8111-111111111111",
    );
    expect(claimed.ok && claimed.backlog.prSubscriptions?.[0]?.linked).toBe(undefined);
  });
});
