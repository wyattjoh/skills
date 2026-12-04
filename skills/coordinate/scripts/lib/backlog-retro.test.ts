import { describe, expect, it } from "bun:test";
import {
  addFinding,
  addItem,
  addRetro,
  closeItem,
  closeRetro,
  emptyBacklog,
  endRetro,
  fileDelegate,
  retroOf,
} from "./backlog-store/ops.ts";
import { joinDelegates, summarizeFleetAttention } from "./backlog-store/attention.ts";
import { renderBacklog, renderRetro } from "./backlog-store/render.ts";
import { type Backlog, type DelegateRef, validateBacklog } from "./backlog-store/schema.ts";
import { shapeBacklog } from "./backlog-view.ts";

const NOW = "2026-12-03T09:00:00.000Z";
const LATER = "2026-12-03T11:00:00.000Z";
const DETAIL = "**What**: a\n**Where**: b\n**Why it matters**: c\n**Suggested fix**: d";

const unwrap = <A>(
  result: { ok: true; backlog: Backlog; value: A } | { ok: false; reason: string },
) => {
  if (!result.ok) throw new Error(result.reason);
  return result;
};

const ref = (name: string, session: string): DelegateRef => ({
  name,
  session,
  branch: null,
  worktree: "/wiki",
  brief: "/wiki/.scratch/retro-fix-a/BRIEF.md",
  report: "/wiki/.scratch/retro-fix-a/REPORT.md",
});

// i1 "fix-a" done, with its implementer fix-a filed under it.
const reviewed = (): Backlog => {
  const added = unwrap(addItem(emptyBacklog("app", null), { title: "fix-a", now: NOW })).backlog;
  const filed = unwrap(fileDelegate(added, { id: "i1", ref: ref("fix-a", "s-impl") })).backlog;
  return unwrap(closeItem(filed, { id: "i1", outcome: "shipped", dismissed: false, now: NOW }))
    .backlog;
};

const withRetro = (): Backlog =>
  unwrap(
    addRetro(reviewed(), {
      item: "i1",
      session: "s-impl",
      reason: "problem",
      ref: ref("retro-fix-a", "s-retro"),
      now: NOW,
    }),
  ).backlog;

describe("addRetro", () => {
  it("files the retro delegate as r1 without touching the item, and raises the reader version", () => {
    const before = reviewed();
    const added = unwrap(
      addRetro(before, {
        item: "i1",
        session: "s-impl",
        reason: "problem",
        ref: ref("retro-fix-a", "s-retro"),
        now: NOW,
      }),
    );
    expect(added.value).toEqual({
      id: "r1",
      item: "i1",
      session: "s-impl",
      reason: "problem",
      status: "running",
      delegate: ref("retro-fix-a", "s-retro"),
      createdAt: NOW,
      closedAt: null,
      findings: [],
    });
    expect(added.backlog.items).toEqual(before.items);
    expect([
      before.minimumReaderVersion,
      added.backlog.minimumReaderVersion,
      added.backlog.nextRetroId,
    ]).toEqual([1, 2, 2]);
    expect(validateBacklog(added.backlog)).toEqual({ ok: true, backlog: added.backlog });
  });

  it("numbers retros from their own counter", () => {
    const second = unwrap(
      addRetro(withRetro(), {
        item: undefined,
        session: "s-other",
        reason: "manual",
        ref: ref("retro-other", "s-retro-2"),
        now: NOW,
      }),
    );
    expect([second.value.id, second.backlog.nextId, second.backlog.nextRetroId]).toEqual([
      "r2",
      2,
      3,
    ]);
  });

  it("refuses no subject, a malformed item id, and a session already filed", () => {
    const backlog = withRetro();
    const input = { reason: "manual" as const, now: NOW };
    expect([
      addRetro(backlog, { ...input, item: undefined, session: undefined, ref: ref("r", "s-x") }),
      addRetro(backlog, { ...input, item: "f1", session: undefined, ref: ref("r", "s-x") }),
      addRetro(backlog, { ...input, item: "i1", session: undefined, ref: ref("r", "s-retro") }),
      addRetro(backlog, { ...input, item: "i1", session: undefined, ref: ref("r", "s-impl") }),
    ]).toEqual([
      { ok: false, reason: "a retro needs a subject: an item id, a session, or both" },
      { ok: false, reason: "f1 is not an item id" },
      { ok: false, reason: "r is already filed under r1" },
      { ok: false, reason: "r is already filed under i1" },
    ]);
  });
});

describe("retro findings", () => {
  it("links to the newest retro under that name when none is running", () => {
    const ended = unwrap(endRetro(withRetro(), { session: "s-retro", now: LATER })).backlog;
    const linked = unwrap(
      addFinding(ended, {
        kind: "issue",
        title: "late",
        detail: "x",
        path: undefined,
        from: undefined,
        source: "retro:retro-fix-a",
        now: LATER,
      }),
    );
    expect(linked.backlog.retros?.map((retro) => [retro.id, retro.findings])).toEqual([
      ["r1", ["f2"]],
    ]);
  });

  it("links a finding whose source names the running retro's delegate", () => {
    const linked = unwrap(
      addFinding(withRetro(), {
        kind: "opportunity",
        title: "brief the stop point",
        detail: undefined,
        detailMarkdown: DETAIL,
        path: undefined,
        from: undefined,
        source: "retro:retro-fix-a",
        now: NOW,
      }),
    );
    const other = unwrap(
      addFinding(linked.backlog, {
        kind: "issue",
        title: "unrelated",
        detail: "x",
        path: undefined,
        from: undefined,
        source: "retro:someone-else",
        now: NOW,
      }),
    );
    expect(other.backlog.retros?.map((retro) => [retro.id, retro.findings])).toEqual([
      ["r1", ["f2"]],
    ]);
  });
});

describe("closeRetro and endRetro", () => {
  it("closes a running retro with its outcome and wiki page", () => {
    const closed = unwrap(
      closeRetro(withRetro(), {
        id: "r1",
        outcomeMarkdown: "Filed **one** finding\n",
        dismissed: false,
        wiki: "retro-fix-a",
        now: LATER,
      }),
    );
    expect(closed.value).toMatchObject({
      id: "r1",
      status: "done",
      closedAt: LATER,
      wiki: "retro-fix-a",
      outcomeMarkdown: "Filed **one** finding",
    });
    expect(
      closeRetro(closed.backlog, {
        id: "r1",
        outcomeMarkdown: "again",
        dismissed: true,
        wiki: undefined,
        now: LATER,
      }),
    ).toEqual({ ok: false, reason: "r1 is already done" });
    expect(
      closeRetro(closed.backlog, {
        id: "r9",
        outcomeMarkdown: "x",
        dismissed: false,
        wiki: undefined,
        now: LATER,
      }),
    ).toEqual({ ok: false, reason: "no retro r9 in app" });
  });

  it("still takes the outcome and page of a retro its delegate's end marked done", () => {
    const ended = unwrap(endRetro(withRetro(), { session: "s-retro", now: NOW })).backlog;
    const closed = unwrap(
      closeRetro(ended, {
        id: "r1",
        outcomeMarkdown: "late page",
        dismissed: false,
        wiki: "retro-fix-a",
        now: LATER,
      }),
    );
    expect([
      closed.value.status,
      closed.value.closedAt,
      closed.value.wiki,
      closed.value.outcomeMarkdown,
    ]).toEqual(["done", NOW, "retro-fix-a", "late page"]);
  });

  it("marks the retro done when its delegate ends, leaving items alone", () => {
    const before = withRetro();
    const ended = unwrap(endRetro(before, { session: "s-retro", now: LATER }));
    expect([ended.value.status, ended.value.closedAt]).toEqual(["done", LATER]);
    expect(ended.backlog.items).toEqual(before.items);
    expect(retroOf(ended.backlog, "s-retro")?.id).toBe("r1");
    expect(endRetro(ended.backlog, { session: "s-retro", now: LATER })).toEqual({
      ok: false,
      reason: "r1 is already done",
    });
  });
});

describe("retro sessions", () => {
  it("refuses to file a retro delegate's session under an item", () => {
    expect(
      fileDelegate(withRetro(), {
        id: "i1",
        ref: ref("retro-fix-a", "s-retro"),
        allowClosed: true,
      }),
    ).toEqual({
      ok: false,
      reason: "retro-fix-a is already filed under retro r1",
    });
  });

  it("refuses a document that files one session under both a retro and an item", () => {
    const backlog = withRetro();
    const [item] = backlog.items;
    const [retro] = backlog.retros ?? [];
    expect(
      validateBacklog({
        ...backlog,
        retros: [{ ...retro, delegate: ref("fix-a", "s-impl") }],
        items: [item],
      }),
    ).toEqual({
      ok: false,
      errors: ["retros[0].delegate session s-impl is also filed under an item"],
    });
  });
});

const live = (address: string, session: string) => ({
  address,
  name: `agent-${address}`,
  state: "live",
  status: "idle",
  labels: { "fleet.domain": "app", "fleet.session": session },
});

describe("retro delegates in the join", () => {
  it("files a live retro delegate under its retro, not unfiled, and counts no attention for it", () => {
    const backlog = withRetro();
    const terminals = [live("t2", "s-retro")];
    expect(joinDelegates(backlog, terminals, new Map(), "app")).toEqual({
      byItem: new Map([
        [
          "i1",
          [{ source: "ref", key: "s-impl", name: "fix-a", depth: 0, state: { kind: "gone" } }],
        ],
      ]),
      byRetro: new Map([
        [
          "r1",
          [
            {
              source: "ref",
              key: "s-retro",
              name: "retro-fix-a",
              depth: 0,
              state: { kind: "live", status: "idle" },
            },
          ],
        ],
      ]),
      unfiled: [],
    });
    const summary = summarizeFleetAttention(
      [{ domain: "app", backlog, queued: [], ended: new Map(), unreachable: [] }],
      terminals,
    );
    expect(summary.counts).toEqual({ asks: 0, delegates: 0, queued: 0, unreachable: 0 });
  });

  it("still counts the same idle terminal as an unfiled delegate when no retro files it", () => {
    const summary = summarizeFleetAttention(
      [{ domain: "app", backlog: reviewed(), queued: [], ended: new Map(), unreachable: [] }],
      [live("t2", "s-retro")],
    );
    expect(summary.counts.delegates).toBe(1);
  });
});

describe("retro validation", () => {
  it("reads a document without retros unchanged", () => {
    const backlog = reviewed();
    expect(validateBacklog(backlog)).toEqual({ ok: true, backlog });
  });

  it("derives a missing retro counter from the ids", () => {
    const { nextRetroId: _counter, ...rest } = withRetro();
    const checked = validateBacklog(rest);
    expect(checked.ok ? checked.backlog.nextRetroId : undefined).toBe(2);
  });

  it("refuses retros on a document marked for reader version 1 and a running retro with a close time", () => {
    const backlog = withRetro();
    const [retro] = backlog.retros ?? [];
    expect(
      validateBacklog({
        ...backlog,
        minimumReaderVersion: 1,
        retros: [{ ...retro, closedAt: LATER, reason: "bored" }],
      }),
    ).toEqual({
      ok: false,
      errors: [
        "a document with retros needs minimumReaderVersion 2",
        "retros[0].reason must be one of problem, resumes, every-5th, manual",
        "retros[0].closedAt must be null while running",
      ],
    });
  });
});

const closedToo = (): Backlog => {
  const closed = unwrap(
    closeRetro(withRetro(), {
      id: "r1",
      outcomeMarkdown: "nothing new",
      dismissed: true,
      wiki: undefined,
      now: LATER,
    }),
  ).backlog;
  return unwrap(
    addRetro(closed, {
      item: undefined,
      session: "s-other",
      reason: "every-5th",
      ref: ref("retro-other", "s-retro-2"),
      now: NOW,
    }),
  ).backlog;
};

const section = (text: string): string[] => {
  const lines = text.split("\n");
  const start = lines.indexOf("## Retros");
  return lines.slice(start, lines.indexOf("## Done"));
};

describe("retro rendering", () => {
  it("lists running retros, hiding closed ones unless --done", () => {
    const backlog = closedToo();
    expect(section(renderBacklog(backlog))).toEqual([
      "## Retros",
      "",
      "- r2 [running] retro-other · reviews session s-other · reason every-5th",
      "1 closed retros hidden (coordinate backlog show --done)",
      "",
    ]);
    expect(section(renderBacklog(backlog, new Set(), true))).toEqual([
      "## Retros",
      "",
      "- r1 [dismissed 2026-12-03] retro-fix-a · reviews i1, session s-impl · reason problem",
      "- r2 [running] retro-other · reviews session s-other · reason every-5th",
      "",
    ]);
  });

  it("leaves the section out of a document with no retros", () => {
    expect(renderBacklog(reviewed()).includes("## Retros")).toBe(false);
  });

  it("renders one retro in full", () => {
    const [retro] = closedToo().retros ?? [];
    expect(retro === undefined ? "" : renderRetro(retro)).toBe(
      [
        "- r1 [dismissed 2026-12-03] retro-fix-a · reviews i1, session s-impl · reason problem",
        "  - delegate retro-fix-a session s-retro worktree /wiki brief /wiki/.scratch/retro-fix-a/BRIEF.md report /wiki/.scratch/retro-fix-a/REPORT.md",
        `  - started: ${NOW}`,
        "  - outcome: nothing new",
        `  - closed: ${LATER}`,
      ].join("\n"),
    );
  });

  it("adds running retros to the agent view, and every retro with done", () => {
    const backlog = closedToo();
    const view = (done: boolean) =>
      shapeBacklog(backlog, { done, id: undefined, policies: false, verbose: false });
    const ids = (shaped: ReturnType<typeof view>) =>
      typeof shaped === "string"
        ? []
        : (shaped.retros as { id: string; status: string }[]).map((retro) => [
            retro.id,
            retro.status,
          ]);
    expect([ids(view(false)), ids(view(true))]).toEqual([
      [["r2", "running"]],
      [
        ["r1", "dismissed"],
        ["r2", "running"],
      ],
    ]);
    expect(
      Object.keys(
        shapeBacklog(reviewed(), { done: true, id: undefined, policies: false, verbose: false }),
      ),
    ).toEqual(["domain", "focus", "items", "findings", "asks"]);
  });
});
