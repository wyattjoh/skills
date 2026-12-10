import { describe, expect, it } from "vitest";
import {
  addItem,
  closeItem,
  editDecision,
  editItem,
  emptyBacklog,
  fileDelegate,
  promoteFinding,
  addFinding,
  requestStart,
  unfileDelegate,
  updateItem,
  type ItemUpdate,
} from "./backlog-store/ops.ts";
import { decisionKey, validateBacklog, type Backlog, type Item } from "./backlog-store/schema.ts";
import { itemUpdatedAtMs, staleSubscriptionIds, STALE_ITEM_MS } from "./item-staleness.ts";
import { pollDueAt, STALE_POLL_MS } from "./pr-batch.ts";

const T0 = "2026-12-10T08:00:00.000Z";
const T1 = "2026-12-10T09:30:00.000Z";
const T2 = "2026-12-10T10:00:00.000Z";
const ms = (iso: string) => Date.parse(iso);

const unwrap = <A>(
  result: { ok: true; backlog: Backlog; value: A } | { ok: false; reason: string },
) => {
  if (!result.ok) throw new Error(result.reason);
  return result;
};

const change = (id: string, patch: Partial<ItemUpdate>): ItemUpdate => ({
  id,
  status: undefined,
  outcome: undefined,
  decided: [],
  touch: [],
  untouch: [],
  due: undefined,
  ask: undefined,
  context: undefined,
  options: [],
  rec: undefined,
  why: undefined,
  answer: undefined,
  now: T1,
  ...patch,
});

const base = (): Backlog =>
  unwrap(addItem(emptyBacklog("app", null), { title: "one", now: T0 })).backlog;
const only = (backlog: Backlog): Item => backlog.items[0]!;

const ref = {
  name: "d1",
  session: "s1",
  branch: null,
  worktree: null,
  brief: "b",
  report: "r",
};

describe("item updatedAt stamping", () => {
  it("stamps a new item with its creation time", () => {
    expect(only(base()).updatedAt).toBe(T0);
  });

  it("stamps updates, asks, answers, decisions, status and PR link changes", () => {
    const pr = "github.com/o/r#1";
    const cases: Partial<ItemUpdate>[] = [
      { status: "building" },
      { decided: ["chose x"] },
      { touch: ["/repo"] },
      { pr: [pr] },
      { ask: "which?", options: ["a", "b"] },
    ];
    for (const patch of cases)
      expect(only(unwrap(updateItem(base(), change("i1", patch))).backlog).updatedAt).toBe(T1);
    const asked = unwrap(updateItem(base(), change("i1", { ask: "which?", options: ["a"] })));
    const answered = unwrap(updateItem(asked.backlog, change("i1", { answer: "a", now: T2 })));
    expect(only(answered.backlog).updatedAt).toBe(T2);
    const unlinked = unwrap(
      updateItem(unwrap(updateItem(base(), change("i1", { pr: [pr] }))).backlog, {
        ...change("i1", { now: T2 }),
        removePr: [pr],
      }),
    );
    expect(only(unlinked.backlog).updatedAt).toBe(T2);
  });

  it("stamps close and reopen", () => {
    const closed = unwrap(
      closeItem(base(), { id: "i1", outcome: "done", dismissed: false, now: T1 }),
    );
    expect(only(closed.backlog).updatedAt).toBe(T1);
    const reopened = unwrap(updateItem(closed.backlog, change("i1", { status: "open", now: T2 })));
    expect(only(reopened.backlog).updatedAt).toBe(T2);
  });

  it("stamps a new start request and leaves a repeated one alone", () => {
    const first = unwrap(requestStart(base(), { id: "i1", now: T1 }));
    expect(only(first.backlog).updatedAt).toBe(T1);
    const again = unwrap(requestStart(first.backlog, { id: "i1", now: T2 }));
    expect(only(again.backlog).updatedAt).toBe(T1);
  });

  it("stamps title and decision edits", () => {
    const titled = unwrap(editItem(base(), { id: "i1", field: "title", value: "two", now: T1 }));
    expect(only(titled.backlog).updatedAt).toBe(T1);
    const decidedBacklog = unwrap(
      updateItem(base(), change("i1", { decided: ["chose x"] })),
    ).backlog;
    const key = decisionKey(only(decidedBacklog).decided[0]!, 0);
    const edited = unwrap(
      editDecision(decidedBacklog, { id: "i1", key, markdown: "chose y", now: T2 }),
    );
    expect(only(edited.backlog).updatedAt).toBe(T2);
  });

  it("stamps filing and releasing a delegate", () => {
    const filed = unwrap(fileDelegate(base(), { id: "i1", ref, now: T1 }));
    expect(only(filed.backlog).updatedAt).toBe(T1);
    const released = unwrap(unfileDelegate(filed.backlog, { id: "i1", key: "s1", now: T2 }));
    expect(only(released.backlog).updatedAt).toBe(T2);
  });

  it("stamps an item promoted from a finding", () => {
    const found = unwrap(
      addFinding(base(), {
        kind: "issue",
        title: "f",
        detail: "d",
        path: undefined,
        from: undefined,
        source: undefined,
        now: T1,
      }),
    );
    const promoted = unwrap(
      promoteFinding(found.backlog, { id: found.value.id, title: undefined, now: T2 }),
    );
    expect(promoted.backlog.items.at(-1)!.updatedAt).toBe(T2);
  });

  it("validates updatedAt as a non-empty string", () => {
    const good = validateBacklog(base());
    expect(good.ok).toBe(true);
    const bad = validateBacklog({
      ...base(),
      items: [{ ...only(base()), updatedAt: "" }],
    });
    expect(bad.ok ? [] : bad.errors).toEqual(["i1.updatedAt must be a non-empty string"]);
  });
});

describe("itemUpdatedAtMs", () => {
  it("prefers the stamp over the creation time", () => {
    expect(itemUpdatedAtMs({ createdAt: T0, updatedAt: T1 })).toBe(ms(T1));
  });

  it("falls back to the newest of creation, decisions, answers and discussion requests", () => {
    const legacy = {
      createdAt: "2026-12-01T00:00:00.000Z",
      decided: [{ at: "2026-12-05" }, { at: "2026-12-03" }],
      answered: [{ answeredAt: "2026-12-08", discuss: null }],
      asks: [{ discuss: { at: "2026-12-09" } }],
    };
    expect(itemUpdatedAtMs(legacy)).toBe(ms("2026-12-09"));
    expect(itemUpdatedAtMs({ createdAt: "2026-12-01T00:00:00.000Z" })).toBe(
      ms("2026-12-01T00:00:00.000Z"),
    );
  });

  it("reads an item with nothing parseable as infinitely old", () => {
    expect(itemUpdatedAtMs({})).toBe(Number.NEGATIVE_INFINITY);
  });
});

const github = (host: string) => host === "github.com";

describe("staleSubscriptionIds", () => {
  const subs = [
    { id: "s1", pr: "github.com/o/r#1" },
    { id: "s2", pr: "github.com/o/r#2" },
    { id: "s3", pr: "github.com/o/r#3" },
  ];
  const now = ms(T0) + STALE_ITEM_MS;
  const item = (status: string, prs: string[], updatedAt: string) => ({
    status,
    prs,
    createdAt: T0,
    updatedAt,
  });

  it("marks a PR stale only when every open item linking it is an hour old", () => {
    const stale = staleSubscriptionIds(
      {
        prSubscriptions: subs,
        items: [
          item("open", ["github.com/o/r#1"], T0),
          item("open", ["github.com/o/r#2"], T0),
          item("building", ["github.com/o/r#2"], new Date(now - 1000).toISOString()),
        ],
      },
      now,
      github,
    );
    expect([...stale]).toEqual(["s1"]);
  });

  it("is stale at exactly an hour and fresh one millisecond short", () => {
    const source = { prSubscriptions: subs, items: [item("open", ["github.com/o/r#1"], T0)] };
    expect([...staleSubscriptionIds(source, now, github)]).toEqual(["s1"]);
    expect([...staleSubscriptionIds(source, now - 1, github)]).toEqual([]);
  });

  it("leaves manual subscriptions and closed items' PRs on normal pacing", () => {
    const stale = staleSubscriptionIds(
      {
        prSubscriptions: subs,
        items: [
          item("done", ["github.com/o/r#1"], T0),
          item("dismissed", ["github.com/o/r#2"], T0),
        ],
      },
      now + 1e9,
      github,
    );
    expect([...stale]).toEqual([]);
  });

  it("matches GitHub refs case-insensitively", () => {
    const stale = staleSubscriptionIds(
      {
        prSubscriptions: [{ id: "s1", pr: "github.com/O/R#1" }],
        items: [item("open", ["github.com/o/r#1"], T0)],
      },
      now,
      github,
    );
    expect([...stale]).toEqual(["s1"]);
  });

  it("falls back to creation time for an item without updatedAt", () => {
    const stale = staleSubscriptionIds(
      {
        prSubscriptions: subs,
        items: [{ status: "open", prs: ["github.com/o/r#3"], createdAt: T0 }],
      },
      now,
      github,
    );
    expect([...stale]).toEqual(["s3"]);
  });
});

describe("pollDueAt", () => {
  const cursor = { nextAt: 1_000, polledAt: 500 };

  it("is the pacing time for a fresh subscription", () => {
    expect(pollDueAt(cursor, false)).toBe(1_000);
  });

  it("waits an hour after the last poll for a stale one, whatever the pacing says", () => {
    expect(pollDueAt(cursor, true)).toBe(500 + STALE_POLL_MS);
    expect(pollDueAt({ nextAt: 9 * STALE_POLL_MS, polledAt: 500 }, true)).toBe(9 * STALE_POLL_MS);
  });

  it("is due at once with no cursor, and on pacing alone without a poll time", () => {
    expect(pollDueAt(undefined, true)).toBe(Number.NEGATIVE_INFINITY);
    expect(pollDueAt({ nextAt: 1_000 }, true)).toBe(1_000);
  });

  it("re-evaluates on the next read once the item is updated", () => {
    expect(pollDueAt(cursor, true)).toBe(500 + STALE_POLL_MS);
    expect(pollDueAt(cursor, false)).toBe(1_000);
  });
});
