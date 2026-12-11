import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { addItem, emptyBacklog, LEASE_TTL_MS } from "../../lib/store.ts";
import type { Backlog } from "../../lib/store.ts";
import type { Finding } from "../../lib/store.ts";
import {
  domainActivityAge,
  spaceDomain,
  summarize,
  answerCommand,
  attentionCommand,
  backlogListCommand,
  boundaryOutput,
  canDismissItem,
  dismissCommand,
  dismissFindingCommand,
  promoteFindingCommand,
  canTriageFinding,
  statusCommand,
  statusTargets,
  cachedDocument,
  changedBacklogDocuments,
  chosenAnswer,
  delegateLabel,
  delegateLine,
  attentionForDomain,
  delegateUrgency,
  draftFor,
  findingStatusLabel,
  formatFindingCounts,
  groupFindings,
  groupItems,
  waitingAsks,
  promotedItemId,
  retroList,
  retroSubjectText,
  mergeEnded,
  outboxOutput,
  unreachableOutput,
  outboxShowCommand,
  queueOutput,
  queueShowCommand,
  overridingDomains,
  domainOverrides,
  harnessPolicyNotices,
  harnessModelCatalogCommand,
  harnessModelCatalogOutput,
  machineChoices,
  machinesWithAny,
  machinesWithDefault,
  machinesWithToggle,
  machinesWithin,
  modelChoices,
  roleWithAdded,
  roleWithModel,
  roleWithRemoved,
  roleWithEdited,
  validRoleDescription,
  sameHarnessSelection,
  backlogIds,
  idLinkTarget,
  inlineMarkdown,
  isWebUrl,
  itemPrLinks,
  prListCommand,
  prListOutput,
  prWatchLine,
  prUrl,
  linkIds,
  linkProse,
  markdownPlain,
  rebaseHarnessPolicyDraft,
  tildePath,
  policyDialogProps,
  policyDialogSpec,
  readDocument,
  trailOf,
  wikiListCommand,
  wikiListOutput,
  wikiShowCommand,
  wikiShowOutput,
} from "./model.ts";
import type {
  DelegateRow,
  DelegateState,
  DocumentState,
  HarnessPolicyDraft,
  HarnessPolicyState,
  HarnessPolicyView,
  HarnessSelection,
} from "./model.ts";

test("uses the lease heartbeat rather than the expiry for domain activity", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const heartbeat = now - 7 * 60_000;
  const backlog = emptyBacklog("alpha", null);
  const row = summarize("alpha", {
    kind: "loaded",
    backlog: {
      ...backlog,
      lease: {
        machine: "local",
        address: "t1",
        expiry: new Date(heartbeat + LEASE_TTL_MS).toISOString(),
      },
    },
  });
  expect(row?.lastActive).toBe(heartbeat);
  expect(domainActivityAge(row?.lastActive, now)).toBe("7m ago");
  expect(domainActivityAge(now, now)).toBe("Just now");
  expect(domainActivityAge(now - 3_600_000, now)).toBe("1h ago");
  expect(domainActivityAge(now - 86_400_000, now)).toBe("1d ago");
});

const loaded: DocumentState = { kind: "loaded", backlog: emptyBacklog("alpha", null) };
const invalid: DocumentState = { kind: "invalid", reason: "items must be a list" };
const makeAsk = (id: string) => ({
  id,
  question: `Question ${id}?`,
  context: null,
  options: [],
  rec: null,
  recReason: null,
  discuss: null,
});
const shown = new Map<string, DocumentState>([
  ["alpha", loaded],
  ["beta", invalid],
]);

const finding = (id: string, kind: Finding["kind"]): Finding => ({
  id,
  kind,
  title: id,
  detail: null,
  path: null,
  from: null,
  status: "open",
  closedAt: null,
  outcome: null,
});

test("draftFor and chosenAnswer encode an optional Discuss note without changing real answers", () => {
  const ask = {
    question: "Which store?",
    context: null,
    options: ["A"],
    rec: null,
    recReason: null,
    discuss: null,
  };
  const draft = draftFor("alpha\\0i1\\0Which store?", ask, undefined);
  expect(draft).toEqual({
    key: "alpha\\0i1\\0Which store?",
    choice: undefined,
    discuss: false,
    text: "",
    note: "",
    busy: false,
    error: undefined,
  });
  expect(chosenAnswer({ ...draft, discuss: true })).toBe("Discuss");
  expect(chosenAnswer({ ...draft, discuss: true, text: "  compare migrations  " })).toBe("Discuss");
  expect(chosenAnswer({ ...draft, choice: "A", text: "note" })).toBe("A");
  expect(chosenAnswer({ ...draft, text: "custom answer" })).toBe("custom answer");
  expect(chosenAnswer({ ...draft, choice: "A" })).toBe("A");
});

test("boundaryOutput accepts the CLI's Boundary JSON and rejects malformed output", () => {
  expect(boundaryOutput('{"owned":["/repo"],"adjacent":["/nearby"]}')).toEqual({
    owned: ["/repo"],
    adjacent: ["/nearby"],
  });
  expect(
    boundaryOutput(
      '{"owned":["/repo"],"adjacent":[],"checkouts":{"/repo":{"strix":"/home/me/repo"}}}',
    ),
  ).toEqual({ owned: ["/repo"], adjacent: [], checkouts: { "/repo": { strix: "/home/me/repo" } } });
  expect(
    boundaryOutput('{"owned":["/repo"],"adjacent":[],"checkouts":{"/repo":{"strix":1}}}'),
  ).toBeUndefined();
  expect(boundaryOutput('{"owned":[1],"adjacent":[]}')).toBeUndefined();
  expect(boundaryOutput("refused: duplicate path")).toBeUndefined();
});

test("cachedDocument draws a domain's last read state, whatever its kind", () => {
  expect(cachedDocument(shown, "alpha")).toEqual(loaded);
  expect(cachedDocument(shown, "beta")).toEqual(invalid);
});

test("cachedDocument draws loading for a domain not read yet and for the listing", () => {
  expect(cachedDocument(shown, "gamma")).toEqual({ kind: "loading" });
  expect(cachedDocument(shown, undefined)).toEqual({ kind: "loading" });
});

test("changedBacklogDocuments selects direct JSON files and recognizes a full-refresh path", () => {
  expect(
    changedBacklogDocuments(
      [
        "/state/backlogs/alpha.json",
        "/state/backlogs/alpha.archive.jsonl",
        "/state/backlogs/nested/beta.json",
        "/else/gamma.json",
      ],
      "/state/backlogs",
    ),
  ).toEqual({ all: false, domains: ["alpha"] });
  expect(changedBacklogDocuments(["/state/backlogs"], "/state/backlogs")).toEqual({
    all: true,
    domains: [],
  });
  expect(
    changedBacklogDocuments(["C:\\state\\backlogs\\beta.json"], "C:\\state\\backlogs"),
  ).toEqual({ all: false, domains: ["beta"] });
});

test("readDocument migrates legacy standing approvals to ordered policy ids", () => {
  const legacy = {
    schemaVersion: 1,
    domain: "alpha",
    focus: null,
    legacy: null,
    boundary: { owned: [], adjacent: [] },
    standingYes: [
      { text: "merge docs", at: "2026-11-17" },
      { text: "keep branches local", at: "2026-11-18T08:00:00.000Z" },
    ],
    items: [],
    findings: [],
    nextId: 1,
  };
  expect(readDocument(JSON.stringify(legacy))).toEqual({
    kind: "loaded",
    backlog: {
      ...emptyBacklog("alpha", null),
      policies: [
        { id: "p1", text: "merge docs", at: "2026-11-17" },
        { id: "p2", text: "keep branches local", at: "2026-11-18T08:00:00.000Z" },
      ],
      nextPolicyId: 3,
    },
  });
});

test("trailOf links the home icon and domain, then leaves the current page or record inert", () => {
  const domains = { kind: "domains" } as const;
  const lists = { kind: "domain", domain: "skills" } as const;
  const findings = { kind: "findings", domain: "skills" } as const;
  const home = { id: "crumb-home", label: "", to: domains, icon: "home" };
  expect(trailOf(domains)).toEqual([{ ...home, to: undefined }]);
  expect(trailOf(lists)).toEqual([
    home,
    { id: "crumb-domain-skills", label: "skills", to: undefined, icon: undefined },
  ]);
  expect(
    [{ kind: "policies", domain: "skills" }, findings, { kind: "boundary", domain: "skills" }].map(
      (screen) => trailOf(screen),
    ),
  ).toEqual([
    [
      home,
      { id: "crumb-domain-skills", label: "skills", to: lists, icon: undefined },
      { id: "crumb-policies", label: "Policies", to: undefined, icon: undefined },
    ],
    [
      home,
      { id: "crumb-domain-skills", label: "skills", to: lists, icon: undefined },
      { id: "crumb-findings", label: "Findings", to: undefined, icon: undefined },
    ],
    [
      home,
      { id: "crumb-domain-skills", label: "skills", to: lists, icon: undefined },
      { id: "crumb-boundary", label: "Boundary", to: undefined, icon: undefined },
    ],
  ]);
  expect(trailOf({ kind: "item", domain: "skills", id: "i4" })).toEqual([
    home,
    { id: "crumb-domain-skills", label: "skills", to: lists, icon: undefined },
    { id: "crumb-item-i4", label: "i4", to: undefined, icon: undefined },
  ]);
  expect(trailOf({ kind: "finding", domain: "skills", id: "f5" })).toEqual([
    home,
    { id: "crumb-domain-skills", label: "skills", to: lists, icon: undefined },
    {
      id: "crumb-findings",
      label: "Findings",
      to: { kind: "findings", domain: "skills" },
      icon: undefined,
    },
    { id: "crumb-finding-f5", label: "f5", to: undefined, icon: undefined },
  ]);
});

const retroRef = (session: string) => ({
  name: `retro-${session}`,
  session,
  branch: null,
  worktree: null,
  brief: "",
  report: "",
});

test("retroList lists retros newest first and counts the running ones", () => {
  const backlog: Backlog = {
    ...emptyBacklog("skills", null),
    minimumReaderVersion: 2,
    retros: [
      {
        id: "r1",
        item: "i3",
        reason: "manual",
        status: "done",
        delegate: retroRef("a"),
        createdAt: "2026-12-01T00:00:00.000Z",
        closedAt: "2026-12-01T01:00:00.000Z",
        findings: [],
      },
      {
        id: "r2",
        item: "i4",
        session: "s-4",
        reason: "resumes",
        status: "running",
        delegate: retroRef("b"),
        createdAt: "2026-12-02T00:00:00.000Z",
        closedAt: null,
        findings: [],
      },
    ],
    nextRetroId: 3,
  };
  const listed = retroList(backlog);
  expect([listed.retros.map((retro) => retro.id), listed.running]).toEqual([["r2", "r1"], 1]);
  expect(listed.retros.map(retroSubjectText)).toEqual(["Reviews i4, session s-4", "Reviews i3"]);
  expect(retroList(emptyBacklog("skills", null))).toEqual({ retros: [], running: 0 });
});

test("collects pending asks from items and findings in record order", () => {
  const backlog = emptyBacklog("alpha", null);
  const item = addItem(backlog, { title: "Item", now: "2026-11-23T00:00:00.000Z" }).value;
  const itemWithAsks = { ...item, ask: null, asks: [makeAsk("a1"), makeAsk("a2")] };
  const record = { ...finding("f1", "issue"), asks: [makeAsk("a3")] };
  const actual = waitingAsks({ ...backlog, items: [itemWithAsks], findings: [record] });
  expect(
    actual.map(({ recordKind, record: owner, ask: pending }) => [recordKind, owner.id, pending.id]),
  ).toEqual([
    ["item", "i1", "a1"],
    ["item", "i1", "a2"],
    ["finding", "f1", "a3"],
  ]);
  expect(groupItems({ ...backlog, items: [itemWithAsks] })).toEqual([]);
});

test("groups open findings by kind and formats singular and plural counts", () => {
  const findings = [
    ...Array.from({ length: 5 }, (_, index) => finding(`i${index + 1}`, "issue")),
    ...Array.from({ length: 2 }, (_, index) => finding(`o${index + 1}`, "opportunity")),
  ];
  expect(
    groupFindings(findings).map((group) => [
      group.kind,
      group.label,
      group.findings.map((record) => record.id),
    ]),
  ).toEqual([
    ["issue", "Issues", ["i1", "i2", "i3", "i4", "i5"]],
    ["opportunity", "Opportunities", ["o1", "o2"]],
  ]);
  expect(groupFindings([finding("i1", "issue")])).toEqual([
    { kind: "issue", label: "Issues", findings: [finding("i1", "issue")] },
  ]);
  expect(formatFindingCounts(findings)).toBe("5 issues · 2 opportunities");
  expect(formatFindingCounts([finding("i1", "issue"), finding("o1", "opportunity")])).toBe(
    "1 issue · 1 opportunity",
  );
  expect(formatFindingCounts([])).toBe("0 issues · 0 opportunities");
});

test("mergeEnded keeps known records, lays each lookup over them and drops a vanished one", () => {
  const known = new Map<string, string | null>([
    ["s-a", "2026-11-16"],
    ["s-b", null],
    ["s-c", "2026-11-14"],
  ]);
  const merged = mergeEnded(known, [
    ["s-b", "2026-11-17"],
    ["s-c", undefined],
    ["s-d", null],
  ]);
  expect([...merged]).toEqual([
    ["s-a", "2026-11-16"],
    ["s-b", "2026-11-17"],
    ["s-d", null],
  ]);
  expect([...known]).toEqual([
    ["s-a", "2026-11-16"],
    ["s-b", null],
    ["s-c", "2026-11-14"],
  ]);
});

const live = (status: "working" | "idle" | "blocked" | "done" | "error" | "unknown") =>
  ({ kind: "live", status }) as const;

test("attentionForDomain counts open asks, queued launches, and deduplicated done/idle delegates", () => {
  let backlog = emptyBacklog("alpha", null);
  for (const title of ["Question", "Finished", "Closed"]) {
    const added = addItem(backlog, { title, now: "2026-11-23T00:00:00.000Z" });
    if (!added.ok) throw new Error(added.reason);
    backlog = added.backlog;
  }
  backlog = {
    ...backlog,
    items: backlog.items.map((item) =>
      item.id === "i1"
        ? {
            ...item,
            status: "waiting-user" as const,
            ask: {
              question: "Which option?",
              context: null,
              options: ["A"],
              rec: "A",
              recReason: null,
              discuss: null,
            },
          }
        : item.id === "i3"
          ? { ...item, status: "done" as const }
          : item,
    ),
  };
  const join = {
    byItem: new Map([
      ["i1", [row("question", live("idle"))]],
      ["i2", [row("finished", live("done"))]],
      ["i3", [row("closed", live("done"))]],
    ]),
    byRetro: new Map(),
    unfiled: [row("finished", live("idle"), "terminal")],
  };
  expect(
    attentionForDomain(
      "alpha",
      backlog,
      [{ item: "i1", machine: "local", order: 1, position: 1 }],
      join,
      ["nuc", "nuc"],
    ),
  ).toEqual({
    domain: "alpha",
    counts: { asks: 1, delegates: 2, queued: 1, unreachable: 1 },
  });
});

test("delegateUrgency ranks asking, failed, working, resting, gone, then ended", () => {
  const states: DelegateState[] = [
    live("blocked"),
    live("error"),
    live("working"),
    live("idle"),
    live("done"),
    live("unknown"),
    { kind: "gone" },
    { kind: "ended", at: "2026-11-16" },
  ];
  expect(states.map(delegateUrgency)).toEqual([0, 1, 2, 3, 3, 3, 4, 5]);
});

test("delegateLabel names a live status, gone, and ended with or without its date", () => {
  expect(
    [
      live("working"),
      { kind: "gone" } as const,
      { kind: "ended", at: "2026-11-16" } as const,
      { kind: "ended", at: null } as const,
    ].map(delegateLabel),
  ).toEqual(["working", "gone", "ended 2026-11-16", "ended"]);
});

const row = (
  name: string,
  state: DelegateState,
  source: "ref" | "terminal" = "ref",
): DelegateRow => ({
  source,
  key: name,
  name,
  depth: source === "ref" ? 0 : 1,
  state,
});

test("delegateLine shows one state without a count, or counts refs by the most urgent state", () => {
  expect(delegateLine([])).toBe(undefined);
  expect(
    delegateLine([row("impl", live("working")), row("review", live("blocked"), "terminal")]),
  ).toEqual({
    text: "working",
    state: live("working"),
  });
  expect(delegateLine([row("a", live("blocked"))])).toEqual({
    text: "blocked",
    state: live("blocked"),
  });
  expect(delegateLine([row("a", { kind: "ended", at: "2026-11-16" })])).toEqual({
    text: "ended",
    state: { kind: "ended", at: "2026-11-16" },
  });
  expect(
    delegateLine([row("a", live("idle")), row("b", live("error")), row("c", live("working"))]),
  ).toEqual({ text: "error ×3", state: live("error") });
  expect(
    delegateLine([row("a", { kind: "ended", at: "2026-11-16" }), row("b", { kind: "gone" })]),
  ).toEqual({ text: "gone ×2", state: { kind: "gone" } });
  expect(
    delegateLine([
      row("a", { kind: "ended", at: null }),
      row("b", { kind: "ended", at: "2026-11-15" }),
    ]),
  ).toEqual({
    text: "ended ×2",
    state: { kind: "ended", at: null },
  });
});

test("reads the harness policy dialog's props and rejects everything else", () => {
  expect(policyDialogProps({ harnessPolicy: { domain: null }, overlay: "o1" })).toEqual({
    domain: undefined,
    overlay: "o1",
  });
  expect(policyDialogProps({ harnessPolicy: { domain: "alpha" }, overlay: "o1" })).toEqual({
    domain: "alpha",
    overlay: "o1",
  });
  const rejected = [
    undefined,
    null,
    "alpha",
    {},
    { overlay: "o1" },
    { harnessPolicy: { domain: null } },
    { harnessPolicy: { domain: null }, overlay: "" },
    { harnessPolicy: { domain: null }, overlay: 3 },
    { harnessPolicy: { domain: "../escape" }, overlay: "o1" },
    { harnessPolicy: { domain: 7 }, overlay: "o1" },
    { harnessPolicy: { domain: undefined }, overlay: "o1" },
  ].map((props) => policyDialogProps(props));
  expect(rejected).toEqual(Array.from({ length: 11 }, () => undefined));
});

test("opens the harness policy editor as a frameless, full-window dialog of this mod", () => {
  expect(policyDialogSpec(undefined)).toEqual({
    mod: "coordinate-panel",
    kind: "dialog",
    modal: true,
    frame: "none",
    width: 1,
    height: 1,
    props: { harnessPolicy: { domain: null } },
  });
  expect(policyDialogSpec("alpha").props).toEqual({ harnessPolicy: { domain: "alpha" } });
});

const emptyItem = { id: "i1", title: "t" };

test("builds the dismiss call and says which items can be dismissed", () => {
  expect(dismissCommand("/Users/test", "alpha", "i3")).toEqual({
    command: "/usr/bin/env",
    args: [
      "-u",
      "HC_TERMINAL_ID",
      "bun",
      "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
      "item",
      "close",
      "--domain",
      "alpha",
      "--dismissed",
      "--outcome",
      "Dismissed from the answer flow",
      "--",
      "i3",
    ],
  });
  const statuses = [
    "waiting-user",
    "building",
    "delegated",
    "in-review",
    "open",
    "parked",
    "done",
    "dismissed",
  ] as const;
  expect(
    statuses.map((status) =>
      canDismissItem({ ...emptyItem, status } as Parameters<typeof canDismissItem>[0]),
    ),
  ).toEqual([true, true, true, true, true, true, false, false]);
});

test("offers the supported updates and Dismissed, minus the current status, only for unclosed items", () => {
  const statuses = [
    "waiting-user",
    "building",
    "delegated",
    "in-review",
    "open",
    "parked",
    "done",
    "dismissed",
  ] as const;
  expect(
    statuses.map((status) =>
      statusTargets({ ...emptyItem, status } as Parameters<typeof statusTargets>[0]),
    ),
  ).toEqual([
    ["open", "building", "in-review", "parked", "dismissed"],
    ["open", "in-review", "parked", "dismissed"],
    ["open", "building", "in-review", "parked", "dismissed"],
    ["open", "building", "parked", "dismissed"],
    ["building", "in-review", "parked", "dismissed"],
    ["open", "building", "in-review", "dismissed"],
    [],
    [],
  ]);
});

test("builds the status change call", () => {
  expect(statusCommand("/Users/test", "alpha", "i6", "open")).toEqual({
    command: "/usr/bin/env",
    args: [
      "-u",
      "HC_TERMINAL_ID",
      "bun",
      "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
      "item",
      "update",
      "--domain",
      "alpha",
      "--status",
      "open",
      "--",
      "i6",
    ],
  });
});

test("builds the finding promote and dismiss calls and says which findings can be triaged", () => {
  const cli = [
    "-u",
    "HC_TERMINAL_ID",
    "bun",
    "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
  ];
  expect(promoteFindingCommand("/Users/test", "alpha", "f3")).toEqual({
    command: "/usr/bin/env",
    args: [...cli, "finding", "promote", "--domain", "alpha", "--", "f3"],
  });
  expect(dismissFindingCommand("/Users/test", "alpha", "f3")).toEqual({
    command: "/usr/bin/env",
    args: [
      ...cli,
      "finding",
      "close",
      "--domain",
      "alpha",
      "--dismissed",
      "--outcome",
      "Dismissed from the Backlog panel",
      "--",
      "f3",
    ],
  });
  const statuses = ["open", "acted", "dismissed"] as const;
  expect(
    statuses.map((status) =>
      canTriageFinding({ id: "f1", status } as Parameters<typeof canTriageFinding>[0]),
    ),
  ).toEqual([true, false, false]);
});

const closed = (status: Finding["status"], outcome: string | null): Finding => ({
  ...finding("f1", "issue"),
  status,
  outcome,
});

test("a finding acted on with the CLI's promote outcome is Promoted into that item; others keep their label", () => {
  const findings = [
    closed("acted", "promoted to i5"),
    closed("acted", "fixed"),
    closed("acted", "promoted to i5 and fixed"),
    closed("acted", null),
    closed("dismissed", "promoted to i5"),
    closed("open", null),
  ];
  expect(findings.map(promotedItemId)).toEqual([
    "i5",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(findings.map(findingStatusLabel)).toEqual([
    "Promoted",
    "Acted on",
    "Acted on",
    "Acted on",
    "Dismissed",
    "Open",
  ]);
});

const ANY_MACHINE: HarnessSelection["machines"] = { enabled: "any", default: null };
const KNOWN_MACHINES: HarnessPolicyView["machines"] = { local: null, others: [] };
const LEGACY: HarnessSelection = {
  enabled: ["pi", "claude"],
  default: null,
  machines: ANY_MACHINE,
  roles: ["implementer", "reviewer", "researcher", "retro"].map((name) => ({
    name,
    models: { pi: undefined, claude: undefined },
  })),
};

test("overridingDomains keeps the domains read as replace, in order, and drops failed reads", () => {
  const reads: [string, HarnessPolicyState][] = [
    [
      "alpha",
      {
        kind: "loaded",
        view: {
          schemaVersion: 3,
          machines: KNOWN_MACHINES,
          revision: 1,
          path: "/s/delegate-harness-policy.json",
          global: { source: "legacy", policy: LEGACY },
          domain: {
            name: "alpha",
            mode: "replace",
            override: LEGACY,
            effective: LEGACY,
          },
        },
      },
    ],
    [
      "beta",
      {
        kind: "loaded",
        view: {
          schemaVersion: 3,
          machines: KNOWN_MACHINES,
          revision: 1,
          path: "/s/delegate-harness-policy.json",
          global: { source: "legacy", policy: LEGACY },
          domain: {
            name: "beta",
            mode: "inherit",
            override: null,
            effective: LEGACY,
          },
        },
      },
    ],
    ["gamma", { kind: "error", message: "could not run coordinate" }],
    [
      "delta",
      {
        kind: "loaded",
        view: {
          schemaVersion: 3,
          machines: KNOWN_MACHINES,
          revision: 1,
          path: "/s/delegate-harness-policy.json",
          global: { source: "legacy", policy: LEGACY },
          domain: {
            name: "delta",
            mode: "replace",
            override: LEGACY,
            effective: LEGACY,
          },
        },
      },
    ],
  ];
  expect(overridingDomains(reads)).toEqual(["alpha", "delta"]);
  expect(domainOverrides(reads)).toEqual([
    ["alpha", LEGACY],
    ["delta", LEGACY],
  ]);
});

const domainDraft = (selection: HarnessSelection, inherit = false): HarnessPolicyDraft => ({
  domain: "alpha",
  revision: 4,
  inherit,
  selection,
});

test("harnessPolicyNotices warns on a re-enable, notes a frozen copy of global, and lists kept harnesses on global", () => {
  const claudeOnly: HarnessSelection = {
    enabled: ["claude"],
    default: "claude",
    machines: ANY_MACHINE,
    roles: LEGACY.roles,
  };
  const view: HarnessPolicyView = {
    schemaVersion: 3,
    machines: KNOWN_MACHINES,
    revision: 4,
    path: "/s/delegate-harness-policy.json",
    global: { source: "configured", policy: claudeOnly },
    domain: { name: "alpha", mode: "replace", override: LEGACY, effective: LEGACY },
  };
  expect(harnessPolicyNotices(view, domainDraft(LEGACY), [])).toEqual([
    { kind: "reenabled", harnesses: ["pi"], machines: [] },
  ]);
  expect(harnessPolicyNotices(view, domainDraft(claudeOnly), [])).toEqual([{ kind: "frozen" }]);
  expect(
    harnessPolicyNotices(
      view,
      domainDraft({
        enabled: ["claude"],
        default: null,
        machines: ANY_MACHINE,
        roles: LEGACY.roles,
      }),
      [],
    ),
  ).toEqual([]);
  expect(harnessPolicyNotices(view, domainDraft(LEGACY, true), [])).toEqual([]);

  const globalDraft: HarnessPolicyDraft = {
    domain: undefined,
    revision: 4,
    inherit: false,
    selection: claudeOnly,
  };
  expect(
    harnessPolicyNotices({ ...view, domain: null }, globalDraft, [
      ["alpha", LEGACY],
      ["beta", claudeOnly],
    ]),
  ).toEqual([{ kind: "kept", domain: "alpha", harnesses: ["pi"], machines: [] }]);
  expect(
    harnessPolicyNotices({ ...view, domain: null }, { ...globalDraft, selection: LEGACY }, [
      ["alpha", LEGACY],
    ]),
  ).toEqual([]);
});

test("machine notices name the machines an override keeps that global disables", () => {
  const nucOnly: HarnessSelection = { ...LEGACY, machines: { enabled: ["nuc"], default: null } };
  const view: HarnessPolicyView = {
    schemaVersion: 3,
    machines: KNOWN_MACHINES,
    revision: 4,
    path: "/s/delegate-harness-policy.json",
    global: { source: "configured", policy: nucOnly },
    domain: { name: "alpha", mode: "replace", override: LEGACY, effective: LEGACY },
  };
  expect(harnessPolicyNotices(view, domainDraft(LEGACY), [])).toEqual([
    { kind: "reenabled", harnesses: [], machines: "any" },
  ]);
  const pi5 = { ...LEGACY, machines: { enabled: ["nuc", "pi5"], default: null } };
  expect(
    harnessPolicyNotices(
      { ...view, domain: null },
      { domain: undefined, revision: 4, inherit: false, selection: nucOnly },
      [["alpha", pi5]],
    ),
  ).toEqual([{ kind: "kept", domain: "alpha", harnesses: [], machines: ["pi5"] }]);
});

test("machine draft edits keep the default enabled and list every offered machine", () => {
  const any = { enabled: "any", default: "nuc" } as const;
  expect(machinesWithAny(any, false, ["here", "nuc"])).toEqual({
    enabled: ["here", "nuc"],
    default: "nuc",
  });
  expect(machinesWithToggle({ enabled: ["here", "nuc"], default: "nuc" }, "nuc")).toEqual({
    enabled: ["here"],
    default: null,
  });
  expect(machinesWithDefault({ enabled: ["here"], default: null }, "nuc")).toEqual({
    enabled: ["here"],
    default: null,
  });
  expect(machineChoices({ local: "here", others: ["nuc", "here", "amp"] })).toEqual([
    "here",
    "amp",
    "nuc",
  ]);
});

test("machinesWithin drops machines Herdr no longer lists, unless none are known", () => {
  const kept = { enabled: ["here", "nuc"], default: "nuc" };
  expect(machinesWithin(kept, ["here", "nuc"])).toBe(kept);
  expect(machinesWithin({ enabled: ["here", "gone"], default: "gone" }, ["here", "nuc"])).toEqual({
    enabled: ["here"],
    default: null,
  });
  expect(machinesWithin({ enabled: "any", default: "gone" }, ["here"])).toEqual({
    enabled: "any",
    default: null,
  });
  const stale = { enabled: ["gone"], default: null };
  expect(machinesWithin(stale, [])).toBe(stale);
});

test("modelChoices filters model IDs by a case-insensitive substring and sorts them", () => {
  const models = ["openai/gpt-6.2-sol", "anthropic/opus", "openai/gpt-6.1-terra"];
  expect(modelChoices(models, "")).toEqual([
    "anthropic/opus",
    "openai/gpt-6.1-terra",
    "openai/gpt-6.2-sol",
  ]);
  expect(modelChoices(models, " GPT-6 ")).toEqual(["openai/gpt-6.1-terra", "openai/gpt-6.2-sol"]);
  expect(modelChoices(models, "gemini")).toEqual([]);
});

test("role edits preserve model assignments, require a new role's description and reject bad names", () => {
  const added = roleWithAdded(LEGACY, "security-reviewer", "Reviews changes for security risks.");
  expect(added?.roles.at(-1)).toEqual({
    name: "security-reviewer",
    description: "Reviews changes for security risks.",
    models: { pi: undefined, claude: undefined },
  });
  expect(roleWithAdded(LEGACY, "security-reviewer", "")).toBeUndefined();
  expect(roleWithAdded(LEGACY, "security-reviewer", " padded")).toBeUndefined();
  expect(roleWithAdded(LEGACY, "reviewer", "Reviews.")).toBeUndefined();
  expect(roleWithAdded(LEGACY, "Bad Role", "Reviews.")).toBeUndefined();
  const mapped = roleWithModel(added!, "security-reviewer", "pi", "openai/gpt-5");
  expect(mapped.roles.at(-1)?.models).toEqual({ pi: "openai/gpt-5", claude: undefined });
  const renamed = roleWithEdited(mapped, "security-reviewer", "security", undefined);
  expect(renamed?.roles.at(-1)).toEqual({
    name: "security",
    description: undefined,
    models: { pi: "openai/gpt-5", claude: undefined },
  });
  expect(
    roleWithEdited(renamed!, "security", "security", "Audits.")?.roles.at(-1)?.description,
  ).toBe("Audits.");
  expect(roleWithEdited(renamed!, "security", "reviewer", undefined)).toBeUndefined();
  expect([validRoleDescription("One line."), validRoleDescription("x".repeat(401))]).toEqual([
    true,
    false,
  ]);
  expect(roleWithRemoved(renamed!, "security").roles.map((role) => role.name)).toEqual(
    LEGACY.roles.map((role) => role.name),
  );
  expect(
    sameHarnessSelection(LEGACY, { ...LEGACY, roles: roleWithRemoved(LEGACY, "retro").roles }),
  ).toBe(false);
  expect(
    sameHarnessSelection(
      added!,
      roleWithEdited(added!, "security-reviewer", "security-reviewer", "Other.")!,
    ),
  ).toBe(false);
});

test("reads a cached model catalog only from the Coordinate CLI", () => {
  const catalog = {
    schemaVersion: 1,
    harnesses: {
      pi: {
        models: ["openai/gpt-5", "anthropic/claude-sonnet-4"],
        allowCustom: false,
        error: null,
      },
      claude: { models: ["opus", "sonnet", "haiku", "fable"], allowCustom: true, error: null },
    },
  };
  expect(harnessModelCatalogCommand("/Users/test").args.slice(4)).toEqual([
    "harness-policy",
    "models",
    "--cwd",
    "/Users/test",
    "--json",
  ]);
  expect(harnessModelCatalogCommand("/Users/test", "/repo/owned").args.slice(4)).toEqual([
    "harness-policy",
    "models",
    "--cwd",
    "/repo/owned",
    "--json",
  ]);
  expect(harnessModelCatalogOutput(JSON.stringify(catalog))).toEqual(catalog);
  expect(
    harnessModelCatalogOutput(
      JSON.stringify({
        ...catalog,
        harnesses: {
          ...catalog.harnesses,
          pi: { models: ["bad id"], allowCustom: false, error: null },
        },
      }),
    ),
  ).toBeUndefined();
  expect(
    harnessModelCatalogOutput(
      JSON.stringify({
        ...catalog,
        harnesses: {
          ...catalog.harnesses,
          pi: { models: ["bad\u0000id"], allowCustom: false, error: null },
        },
      }),
    ),
  ).toBeUndefined();
});

const globalView = (revision: number, policy: HarnessSelection): HarnessPolicyView => ({
  schemaVersion: 3,
  machines: KNOWN_MACHINES,
  revision,
  path: "/s/delegate-harness-policy.json",
  global: { source: "configured", policy },
  domain: null,
});

test("rebaseHarnessPolicyDraft carries a draft onto a newer revision only when its scope is unchanged", () => {
  const base = globalView(2, LEGACY);
  const draft = {
    domain: undefined,
    revision: 2,
    inherit: false,
    selection: {
      enabled: ["claude"],
      default: null,
      machines: ANY_MACHINE,
      roles: LEGACY.roles,
    },
  } satisfies HarnessPolicyDraft;
  const moved = globalView(3, LEGACY);
  expect(rebaseHarnessPolicyDraft({ base, draft }, moved)).toEqual({
    base: moved,
    draft: { ...draft, revision: 3 },
  });
  const changed = globalView(3, {
    enabled: ["pi"],
    default: null,
    machines: ANY_MACHINE,
    roles: LEGACY.roles,
  });
  expect(rebaseHarnessPolicyDraft({ base, draft }, changed)).toEqual({ base, draft });
});

test("readDocument keeps a policy's wiki citation and rejects an empty one", () => {
  const cited = {
    ...emptyBacklog("alpha", null),
    policies: [
      { id: "p1", text: "poll every 5s", at: "2026-11-23", wiki: "poll-interval" },
      { id: "p2", text: "plain", at: "2026-11-23" },
    ],
    nextPolicyId: 3,
  };
  expect(readDocument(JSON.stringify(cited))).toEqual({ kind: "loaded", backlog: cited });
  const empty = { ...cited, policies: [{ id: "p1", text: "rule", at: "2026-11-23", wiki: "" }] };
  expect(readDocument(JSON.stringify(empty))).toEqual({
    kind: "invalid",
    reason: "policies[0].wiki must be a non-empty string",
  });
});

test("builds the fleet attention, queue and outbox reads outside a Herdr terminal", () => {
  const prefix = [
    "-u",
    "HC_TERMINAL_ID",
    "bun",
    "/home/me/.claude/skills/coordinate/scripts/coordinate.ts",
  ];
  expect([
    attentionCommand("/home/me"),
    queueShowCommand("/home/me", "alpha"),
    outboxShowCommand("/home/me", "alpha"),
  ]).toEqual([
    { command: "/usr/bin/env", args: [...prefix, "attention", "--json"] },
    { command: "/usr/bin/env", args: [...prefix, "queue", "show", "--domain", "alpha", "--json"] },
    {
      command: "/usr/bin/env",
      args: [...prefix, "watch", "outbox", "--domain", "alpha", "--json"],
    },
  ]);
});

const json = (value: unknown) => JSON.stringify(value);

test("queueOutput accepts the CLI's queue JSON for the asked domain and rejects anything else", () => {
  const entry = { item: "i2", machine: "local", order: 1, position: 1 };
  expect(queueOutput(json({ domain: "alpha", entries: [entry] }), "alpha")).toEqual([entry]);
  expect(
    [
      json({ domain: "beta", entries: [entry] }),
      json({ domain: "alpha", events: [] }),
      json({ domain: "alpha", entries: [{ ...entry, item: "f1" }] }),
      json({ domain: "alpha", entries: [{ ...entry, position: 0 }] }),
      json({ schemaVersion: 1, revision: 1 }),
      "not json",
    ].map((text) => queueOutput(text, "alpha")),
  ).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
});

test("unreachableOutput accepts only a domain's string machine names and removes duplicates", () => {
  expect(
    unreachableOutput(
      JSON.stringify({ domain: "alpha", events: [], unreachable: ["nuc", "nuc"] }),
      "alpha",
    ),
  ).toEqual(["nuc"]);
  expect(
    [
      JSON.stringify({ domain: "beta", unreachable: ["nuc"] }),
      JSON.stringify({ domain: "alpha", unreachable: ["nuc", 1] }),
      "not json",
    ].map((text) => unreachableOutput(text, "alpha")),
  ).toEqual([undefined, undefined, undefined]);
});

test("outboxOutput keeps each event's attrs, string and list fields, and text", () => {
  const event = {
    id: "4",
    kind: "settled",
    attrs: { delegate: "fix" },
    fields: { title: "Fix it", wiki: ["a", "b"] },
    text: "verify",
  };
  expect(outboxOutput(json({ domain: "alpha", events: [event] }), "alpha")).toEqual([event]);
  expect(
    [
      json({ domain: "beta", events: [event] }),
      json({ domain: "alpha", events: [{ ...event, attrs: { n: 1 } }] }),
      json({ domain: "alpha", events: [{ ...event, fields: { wiki: [1] } }] }),
      json({ domain: "alpha", events: [{ ...event, kind: "" }] }),
    ].map((text) => outboxOutput(text, "alpha")),
  ).toEqual([undefined, undefined, undefined, undefined]);
});

test("groupItems moves open queued items into Queued, right after Delegated", () => {
  let backlog: Backlog = emptyBacklog("alpha", null);
  for (const title of ["One", "Two", "Three"]) {
    const added = addItem(backlog, { title, now: "2026-11-23T00:00:00.000Z" });
    if (!added.ok) throw new Error(added.reason);
    backlog = added.backlog;
  }
  const queued = [
    { item: "i3", machine: "local", order: 1, position: 1 },
    { item: "i1", machine: "box", order: 2, position: 1 },
    { item: "i7", machine: "local", order: 3, position: 2 },
  ];
  expect(
    groupItems(backlog, queued).map((group) => [
      group.status,
      group.label,
      group.items.map((item) => item.id),
    ]),
  ).toEqual([
    ["queued", "Queued", ["i3", "i1"]],
    ["open", "Open", ["i2"]],
  ]);
  expect(groupItems(backlog).map((group) => group.status)).toEqual(["open"]);
});

test("groupItems moves blocked items into Blocked, right after Open, ahead of Queued", () => {
  let backlog: Backlog = emptyBacklog("alpha", null);
  for (const title of ["One", "Two", "Three", "Four"]) {
    const added = addItem(backlog, { title, now: "2026-11-23T00:00:00.000Z" });
    if (!added.ok) throw new Error(added.reason);
    backlog = added.backlog;
  }
  backlog = {
    ...backlog,
    items: backlog.items.map((item) =>
      item.id === "i1"
        ? { ...item, blockedBy: ["i2"] }
        : item.id === "i3"
          ? { ...item, status: "building" as const, blockedBy: ["beta:i1"] }
          : item.id === "i4"
            ? { ...item, blockedBy: ["beta:i2"] }
            : item,
    ),
  };
  const betaAdded = addItem(emptyBacklog("beta", null), {
    title: "Release",
    now: "2026-11-23T00:00:00.000Z",
  });
  if (!betaAdded.ok) throw new Error(betaAdded.reason);
  const beta = betaAdded.backlog;
  const queued = [{ item: "i1", machine: "local", order: 1, position: 1 }];
  // beta holds i1 open; beta:i2 is gone from it (archived), so i4 is no longer blocked.
  expect(
    order(
      groupItems(backlog, queued, "oldest", (domain) => (domain === "beta" ? beta : undefined)),
    ),
  ).toEqual([
    ["open", ["i2", "i4"]],
    ["blocked", ["i1", "i3"]],
  ]);
  expect(order(groupItems(backlog, queued, "oldest"))).toEqual([
    ["open", ["i2"]],
    ["blocked", ["i1", "i3", "i4"]],
  ]);
});

const order = (groups: ReturnType<typeof groupItems>) =>
  groups.map((group) => [group.status, group.items.map((item) => item.id)]);

test("groupItems sorts every group newest first by default, or oldest first, ties by id number", () => {
  let backlog: Backlog = emptyBacklog("alpha", null);
  const created = [
    "2026-11-02T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    "2026-11-03T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
  ];
  for (const [index, now] of created.entries()) {
    const added = addItem(backlog, { title: `Item ${index + 1}`, now });
    if (!added.ok) throw new Error(added.reason);
    backlog = added.backlog;
  }
  backlog = {
    ...backlog,
    items: backlog.items.map((item) =>
      item.id === "i3" || item.id === "i5" ? { ...item, status: "parked" } : item,
    ),
  };
  expect(order(groupItems(backlog))).toEqual([
    ["open", ["i1", "i10", "i9", "i8", "i7", "i6", "i4", "i2"]],
    ["parked", ["i3", "i5"]],
  ]);
  expect(order(groupItems(backlog, [], "oldest"))).toEqual([
    ["open", ["i2", "i4", "i6", "i7", "i8", "i9", "i10", "i1"]],
    ["parked", ["i5", "i3"]],
  ]);
});

test("keeps inline Markdown on one line by joining lines and escaping a leading block marker", () => {
  expect(
    [
      "Ship `v2`\nnow",
      "# heading",
      "> quote",
      "- item",
      "* item",
      "1. first",
      "2) second",
      "***",
      "```js",
      "| a | b |",
      "-1 degrees",
      "**Ship** now",
      "__init__ runs",
      "- - -",
    ].map(inlineMarkdown),
  ).toEqual([
    "Ship `v2` now",
    "\\# heading",
    "\\> quote",
    "\\- item",
    "\\* item",
    "1\\. first",
    "2\\) second",
    "\\***",
    "\\```js",
    "\\| a | b |",
    "-1 degrees",
    "**Ship** now",
    "__init__ runs",
    "\\- - -",
  ]);
});

test("reads inline Markdown as plain text for a truncated caption", () => {
  expect(markdownPlain("Use `json` **now**, see [docs](https://x.test) or *this* snake_case")).toBe(
    "Use json now, see docs or this snake_case",
  );
});

test("wikiListOutput keeps each page's frontmatter, with a cover's repo or root as its place", () => {
  const meta = {
    name: "poll-interval",
    description: "Why 5s",
    type: "decision",
    covers: [
      { repo: "github.com/acme/widgets", globs: ["src/*.ts"] },
      { root: "~/.config/herdr", globs: ["*.toml"] },
    ],
    created: "2026-11-20",
    updated: "2026-11-21",
    sources: ["item:i1"],
    supersedes: [],
  };
  const listing = (pages: unknown[]) =>
    json({ domain: "alpha", path: "/s/wiki/alpha", lastLint: null, pages, invalid: [] });
  expect(wikiListOutput(listing([meta]), "alpha")).toEqual([
    {
      ...meta,
      covers: [
        { place: "github.com/acme/widgets", globs: ["src/*.ts"] },
        { place: "~/.config/herdr", globs: ["*.toml"] },
      ],
    },
  ]);
  expect(wikiListOutput(listing([]), "alpha")).toEqual([]);
  expect(
    [
      json({ domain: "beta", pages: [meta] }),
      json({ domain: "alpha", events: [] }),
      listing([{ ...meta, name: "" }]),
      listing([{ ...meta, sources: [1] }]),
      listing([{ ...meta, covers: [{ globs: ["x"] }] }]),
      listing([{ ...meta, covers: [{ repo: "r", globs: "x" }] }]),
      "not json",
    ].map((text) => wikiListOutput(text, "alpha")),
  ).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
});

test("wikiShowOutput returns the asked page's body and rejects anything else", () => {
  const page = {
    domain: "alpha",
    name: "a",
    file: "/s/a.md",
    meta: null,
    errors: [],
    body: "# A\n",
  };
  expect(wikiShowOutput(json(page), "alpha", "a")).toBe("# A\n");
  expect(
    [
      json({ ...page, domain: "beta" }),
      json({ ...page, name: "b" }),
      json({ ...page, body: null }),
      "not json",
    ].map((text) => wikiShowOutput(text, "alpha", "a")),
  ).toEqual([undefined, undefined, undefined, undefined]);
});

test("the wiki reads run the CLI's read-only wiki list and show for the domain", () => {
  expect(wikiListCommand("/Users/test", "alpha").args.slice(-5)).toEqual([
    "wiki",
    "list",
    "--domain",
    "alpha",
    "--json",
  ]);
  expect(wikiShowCommand("/Users/test", "alpha", "-odd").args.slice(-7)).toEqual([
    "wiki",
    "show",
    "--domain",
    "alpha",
    "--json",
    "--",
    "-odd",
  ]);
});

test("trailOf runs through the Wiki page to an open wiki page", () => {
  expect(
    trailOf({ kind: "wiki-page", domain: "alpha", name: "poll-interval" }).map((crumb) => [
      crumb.id,
      crumb.label,
      crumb.to,
    ]),
  ).toEqual([
    ["crumb-home", "", { kind: "domains" }],
    ["crumb-domain-alpha", "alpha", { kind: "domain", domain: "alpha" }],
    ["crumb-wiki", "Wiki", { kind: "wiki", domain: "alpha" }],
    ["crumb-wiki-page-poll-interval", "poll-interval", undefined],
  ]);
});

test("tildePath shows only a whole leading home folder as ~", () => {
  const home = "/Users/wyatt.johnson";
  expect(
    [
      "/Users/wyatt.johnson",
      "/Users/wyatt.johnson/Code/skills",
      "/Users/wyatt.johnson2/Code/skills",
      "/opt/Users/wyatt.johnson/x",
      "skills/coordinate",
    ].map((path) => tildePath(path, home)),
  ).toEqual([
    "~",
    "~/Code/skills",
    "/Users/wyatt.johnson2/Code/skills",
    "/opt/Users/wyatt.johnson/x",
    "skills/coordinate",
  ]);
  expect(tildePath("/Users/wyatt.johnson/Code", `${home}/`)).toBe("~/Code");
});

test("tildePath leaves paths unchanged without a usable home folder", () => {
  expect([tildePath("/Users/me/a", ""), tildePath("/etc/hosts", "/")]).toEqual([
    "/Users/me/a",
    "/etc/hosts",
  ]);
});

const KNOWN = new Set(["i42", "f13", "p8"]);
const link = (id: string, label = id) => "[" + label + "](coordinate-panel:" + id + ")";

test("links whole-token known ids in plain text and leaves joined or unknown tokens alone", () => {
  expect(linkIds("see i42, f13 and p8.", KNOWN, false)).toBe(
    "see " + link("i42") + "\\, " + link("f13") + " and " + link("p8") + "\\.",
  );
  expect(linkIds("api42 i42x ui-i42 i42_b i7 f1", KNOWN, false)).toBe(undefined);
  expect(linkIds("(i42)", KNOWN, false)).toBe("\\(" + link("i42") + "\\)");
});

test("keeps plain text's punctuation, line breaks and leading spaces when it links", () => {
  expect(linkIds("*i42* [x]\n  two\n\nthree", KNOWN, false)).toBe(
    "\\*" + link("i42") + "\\* \\[x\\]  \n\u{a0}\u{a0}two\n\nthree",
  );
});

test("links ids in Markdown prose but not in fenced code, links, autolinks or URLs", () => {
  const source = [
    "Fix i42 now",
    "```ts",
    "const i42 = 1;",
    "```",
    "[i42](https://x.test/i42) <https://x.test/f13> https://x.test/p8 <b title=i42>",
    "~~~",
    "p8",
    "~~~",
    "after f13",
  ].join("\n");
  expect(linkIds(source, KNOWN, true)).toBe(
    [
      "Fix " + link("i42") + " now",
      "```ts",
      "const i42 = 1;",
      "```",
      "[i42](https://x.test/i42) <https://x.test/f13> https://x.test/p8 <b title=i42>",
      "~~~",
      "p8",
      "~~~",
      "after " + link("f13"),
    ].join("\n"),
  );
});

test("links an inline code span that is exactly a known id, and no other span", () => {
  const source = "`i42` ` i42 ` `i42 = 1` ``p8`` `i7`";
  expect(linkIds(source, KNOWN, true)).toBe(
    link("i42", "`i42`") +
      " " +
      link("i42", "` i42 `") +
      " `i42 = 1` " +
      link("p8", "``p8``") +
      " `i7`",
  );
});

test("returns nothing for Markdown with no known id, and is stable on its own output", () => {
  expect(linkIds("**bold** `i42`", new Set(), true)).toBe(undefined);
  const once = linkIds("see i42 and \\i42", KNOWN, true)!;
  expect(once).toBe("see " + link("i42") + " and \\i42");
  expect(linkIds(once, KNOWN, true)).toBe(undefined);
});

test("linkProse turns linked plain prose into Markdown and leaves the rest as it was", () => {
  expect(linkProse({ markdown: false, value: "i42" }, KNOWN)).toEqual({
    markdown: true,
    value: link("i42"),
  });
  expect(linkProse({ markdown: false, value: "none" }, KNOWN)).toEqual({
    markdown: false,
    value: "none",
  });
  expect(linkProse({ markdown: true, value: "**p8**" }, KNOWN)).toEqual({
    markdown: true,
    value: "**" + link("p8") + "**",
  });
});

test("reads the record an in-panel link opens, and nothing from any other URL", () => {
  expect(
    [
      "coordinate-panel:i42",
      "coordinate-panel://f13",
      "coordinate-panel://p8/",
      "https://x.test/i42",
      "coordinate-panel:x1",
      "coordinate-panel:beta:i3",
      "coordinate-panel:beta:f3",
    ].map(idLinkTarget),
  ).toEqual(["i42", "f13", "p8", undefined, undefined, "beta:i3", undefined]);
  expect(
    ["https://x.test", "http://a.b/c", "coordinate-panel:i1", "mailto:a@b"].map(isWebUrl),
  ).toEqual([true, true, false, false]);
});

test("collects every item, finding and policy id, closed ones included", () => {
  let backlog = emptyBacklog("alpha", null);
  const added = addItem(backlog, { title: "a", now: "2026-11-23T00:00:00.000Z" });
  if (!added.ok) throw new Error(added.reason);
  backlog = {
    ...added.backlog,
    policies: [{ id: "p1", text: "x", at: "2026-11-23" }],
  };
  expect([...backlogIds(backlog)]).toEqual(["i1", "p1"]);
});

test("matches the golden output for the sanitized large linkification repro contexts", async () => {
  const repro = (await Bun.file(`${import.meta.dir}/testdata/linkify-repro.json`).json()) as {
    known: string[];
    texts: { id: string; s: string }[];
  };
  const known = new Set(repro.known);
  const golden = new Map([
    ["context-1", [22292, "52b32d1028a50b25bd0b6b566c9cc77df96711f66b89c940a9b625376abba4f8"]],
    ["context-2", [9574, "a90fe79e5f49bdf6ede871e537675af7ffeaa7f15cd3c6f6cfdbe3b7b579f0d4"]],
    ["context-3", [14228, "358c9c404b4c93356691232f49184a7bca315f179d1a9776599612da9025d4d0"]],
    ["context-4", [6302, "c12d816ccd03d153bed42ff3b14a427fe5a31e279d82aad308d740409e4523ae"]],
  ]);
  expect(repro.texts.map(({ id }) => id)).toEqual([...golden.keys()]);
  for (const { id, s } of repro.texts) {
    const linked = linkIds(s, known, true) ?? s;
    expect([s.length, createHash("sha256").update(linked).digest("hex")]).toEqual(golden.get(id));
  }
});

test("linkification time grows near-linearly from 11k to 22k characters", () => {
  const known = new Set(["i1"]);
  const samples = (size: number) => {
    const source = "[unclosed < h w ` ".repeat(Math.ceil(size / 18)).slice(0, size);
    const measure = () => {
      const start = performance.now();
      linkIds(source, known, true);
      return performance.now() - start;
    };
    measure();
    return Array.from({ length: 5 }, measure).toSorted((a, b) => a - b)[2];
  };
  const small = samples(11_000);
  const large = samples(22_000);
  expect(large / Math.max(small, 0.01)).toBeLessThan(3.5);
});

test("keeps an id joined by an escaped - or _ plain, so a second pass links nothing new", () => {
  expect(linkIds("i42\\-b i42\\_c", KNOWN, true)).toBe(undefined);
  const once = linkProse({ markdown: false, value: "i42-b and i7 then f13" }, KNOWN);
  expect(once).toEqual({ markdown: true, value: "i42\\-b and i7 then " + link("f13") });
  expect(linkProse(once, KNOWN)).toEqual(once);
});

test("passes the hc the build baked to every CLI call, and nothing when none was baked", () => {
  const home = "/Users/test";
  const cli = "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts";
  const scopeCli = globalThis as { COORDINATE_CLI?: string };
  scopeCli.COORDINATE_CLI = cli;
  try {
    expect(backlogListCommand(home, "alpha").args.slice(0, 4)).toEqual([
      "-u",
      "HC_TERMINAL_ID",
      "bun",
      cli,
    ]);
    const scope = globalThis as { COORDINATE_HC?: string };
    scope.COORDINATE_HC = "/Users/test/.local/bin/hc";
    try {
      expect([
        backlogListCommand(home, "alpha").args.slice(0, 5),
        answerCommand(
          home,
          "alpha",
          "i1",
          "a",
          undefined,
          '{"question":"Exact question?"}',
          "a1",
        ).args.slice(-8),
      ]).toEqual([
        ["-u", "HC_TERMINAL_ID", "COORDINATE_HC=/Users/test/.local/bin/hc", "bun", cli],
        [
          "alpha",
          "--ask-id",
          "a1",
          "--expected-ask",
          '{"question":"Exact question?"}',
          "--",
          "i1",
          "a",
        ],
      ]);
      expect(
        answerCommand(
          home,
          "alpha",
          "f2",
          "No",
          undefined,
          '{"id":"a3","question":"Exact finding question?"}',
          "a3",
          "finding",
        ).args,
      ).toEqual([
        "-u",
        "HC_TERMINAL_ID",
        "COORDINATE_HC=/Users/test/.local/bin/hc",
        "bun",
        cli,
        "finding",
        "answer",
        "--domain",
        "alpha",
        "--ask-id",
        "a3",
        "--expected-ask",
        '{"id":"a3","question":"Exact finding question?"}',
        "--answer=No",
        "f2",
      ]);
    } finally {
      delete scope.COORDINATE_HC;
      delete scopeCli.COORDINATE_CLI;
    }
  } catch (error) {
    delete scopeCli.COORDINATE_CLI;
    throw error;
  }
});

test("space domain joins exact pane membership across tabs and machines", () => {
  const spaces = [
    { id: "one/s1", tabs: [{ id: "one/t1" }, { id: "one/t2" }] },
    { id: "two/s1", tabs: [{ id: "two/t1" }] },
  ];
  const panes = [
    { tab: "one/t1", terminal: "one/plain" },
    { tab: "one/t2", terminal: "one/a" },
    { tab: "one/t2", terminal: "one/b" },
    { tab: "one/t1", terminal: null },
    { tab: "two/t1", terminal: "two/a" },
  ];
  const terminals = [
    { address: "one/plain", labels: {} },
    {
      address: "one/a",
      labels: { "fleet.domain": "alpha", "fleet.role": "delegate", "herdr.space": "wrong" },
    },
    { address: "one/b", labels: { "fleet.domain": "alpha" } },
    { address: "two/a", labels: { "fleet.domain": "beta" } },
    { address: "one/hidden", labels: { "fleet.domain": "beta" } },
  ];
  const infer = (ps = panes, ts = terminals) => spaceDomain({ space: "one/s1" }, spaces, ps, ts);
  expect(infer()).toBe("alpha");
  expect(
    infer(
      panes,
      terminals.filter((terminal) => terminal.address !== "one/b"),
    ),
  ).toBeUndefined();
  expect(
    infer(
      panes,
      terminals.map((terminal) =>
        terminal.address === "one/b"
          ? { ...terminal, labels: { "fleet.domain": "beta" } }
          : terminal,
      ),
    ),
  ).toBeUndefined();
  expect(
    infer(
      panes,
      terminals.map((terminal) => ({ ...terminal, labels: { "fleet.domain": "Invalid Name" } })),
    ),
  ).toBeUndefined();
  expect(spaceDomain(null, spaces, panes, terminals)).toBeUndefined();
  expect(spaceDomain({ space: "missing" }, spaces, panes, terminals)).toBeUndefined();
});

const subscribed = (pr: string, url: string): Backlog["prSubscriptions"] => [
  {
    id: "11111111-1111-4111-8111-111111111111",
    pr,
    baseline: {
      status: { state: "open", checks: "none", review: "none", url },
      ids: [],
    },
  },
];

test("prUrl prefers the subscription's web URL, matching the ref ignoring case", () => {
  const backlog = {
    ...emptyBacklog("alpha", null),
    prSubscriptions: subscribed("github.com/A/B#7", "https://github.com/a/b/pull/7?x=1"),
  };
  expect(prUrl(backlog, "github.com/a/b#7")).toBe("https://github.com/a/b/pull/7?x=1");
});

test("prUrl derives a github.com or Forgejo URL, and ignores a non-web subscription URL", () => {
  const backlog = {
    ...emptyBacklog("alpha", null),
    prSubscriptions: subscribed("github.com/a/b#7", "u"),
  };
  expect([
    prUrl(backlog, "github.com/a/b#7"),
    prUrl(backlog, "git.example.net/me/repo#12"),
    prUrl(backlog, "not a ref"),
  ]).toEqual([
    "https://github.com/a/b/pull/7",
    "https://git.example.net/me/repo/pulls/12",
    undefined,
  ]);
});

test("itemPrLinks adds a PR's known state and prefers its fresh web URL", () => {
  const backlog = emptyBacklog("alpha", null);
  const item = {
    ...addItem(backlog, { title: "x", now: "2026-11-23T00:00:00.000Z" }).value,
    prs: ["github.com/a/b#7", "github.com/a/b#8", "github.com/a/b#9"],
  };
  const statuses = new Map([
    ["github.com/a/b#7", { state: "merged" as const, url: "https://github.com/a/b/pull/7?m=1" }],
    ["github.com/a/b#8", { state: "closed" as const, url: "not a url" }],
  ]);
  expect(itemPrLinks(backlog, item, statuses)).toEqual([
    {
      ref: "github.com/a/b#7",
      label: "#7",
      short: "a/b#7",
      url: "https://github.com/a/b/pull/7?m=1",
      state: "merged",
    },
    {
      ref: "github.com/a/b#8",
      label: "#8",
      short: "a/b#8",
      url: "https://github.com/a/b/pull/8",
      state: "closed",
    },
    { ref: "github.com/a/b#9", label: "#9", short: "a/b#9", url: "https://github.com/a/b/pull/9" },
  ]);
});

test("itemPrLinks and prListOutput carry a draft flag", () => {
  const backlog = emptyBacklog("alpha", null);
  const item = {
    ...addItem(backlog, { title: "x", now: "2026-11-23T00:00:00.000Z" }).value,
    prs: ["github.com/a/b#7", "github.com/a/b#8"],
  };
  const statuses = prListOutput(
    JSON.stringify([
      { pr: "github.com/a/b#7", status: { state: "open", url: "https://x.test/7", draft: true } },
      { pr: "github.com/a/b#8", status: { state: "open", url: "https://x.test/8", draft: false } },
    ]),
  )!;
  expect(statuses.get("github.com/a/b#7")).toEqual({
    state: "open",
    url: "https://x.test/7",
    draft: true,
  });
  expect(statuses.get("github.com/a/b#8")).toEqual({ state: "open", url: "https://x.test/8" });
  expect(itemPrLinks(backlog, item, statuses).map((pr) => pr.draft)).toEqual([true, undefined]);
});

test("itemPrLinks and prListOutput carry a PR's title, and leave it out when absent or empty", () => {
  const backlog = emptyBacklog("alpha", null);
  const item = {
    ...addItem(backlog, { title: "x", now: "2026-11-23T00:00:00.000Z" }).value,
    prs: ["github.com/a/b#7", "github.com/a/b#8"],
  };
  const statuses = prListOutput(
    JSON.stringify([
      {
        pr: "github.com/a/b#7",
        status: { state: "open", url: "https://x.test/7", title: "Fix it" },
      },
      { pr: "github.com/a/b#8", status: { state: "open", url: "https://x.test/8", title: "" } },
    ]),
  )!;
  expect(statuses.get("github.com/a/b#7")).toEqual({
    state: "open",
    url: "https://x.test/7",
    title: "Fix it",
  });
  expect(statuses.get("github.com/a/b#8")).toEqual({ state: "open", url: "https://x.test/8" });
  expect(itemPrLinks(backlog, item, statuses).map((pr) => pr.title)).toEqual(["Fix it", undefined]);
});

test("prListOutput keeps each subscription's state by lowercased ref, and rejects invalid output", () => {
  expect(
    prListOutput(
      JSON.stringify([
        { pr: "GitHub.com/A/B#7", status: { state: "open", url: "https://x.test/1" } },
        { pr: "h/o/r#1", status: { state: "weird", url: "https://x.test/1" } },
        { pr: "h/o/r#2" },
      ]),
    ),
  ).toEqual(new Map([["github.com/a/b#7", { state: "open", url: "https://x.test/1" }]]));
  expect([prListOutput("nope"), prListOutput("{}")]).toEqual([undefined, undefined]);
  expect(prListCommand("/Users/test", "alpha").args.slice(-5)).toEqual([
    "pr",
    "list",
    "--domain",
    "alpha",
    "--json",
  ]);
});

test("itemPrLinks lists an item's PRs in order with #number labels", () => {
  const backlog = emptyBacklog("alpha", null);
  const item = {
    ...addItem(backlog, { title: "x", now: "2026-11-23T00:00:00.000Z" }).value,
    prs: ["github.com/a/b#7", "bad", "h.test/o/r#9"],
  };
  expect(itemPrLinks(backlog, item)).toEqual([
    { ref: "github.com/a/b#7", label: "#7", short: "a/b#7", url: "https://github.com/a/b/pull/7" },
    { ref: "h.test/o/r#9", label: "#9", short: "o/r#9", url: "https://h.test/o/r/pulls/9" },
  ]);
  expect(itemPrLinks(backlog, { ...item, prs: undefined })).toEqual([]);
});

test("prListOutput carries the watch state, and prWatchText renders it from absolute times", () => {
  const checked = "2026-01-01T00:00:00.000Z";
  const next = "2026-01-01T00:15:00.000Z";
  const statuses = prListOutput(
    JSON.stringify([
      {
        pr: "h/o/r#1",
        status: { state: "open", url: "u" },
        lastCheckedAt: checked,
        nextCheckAt: next,
        paceReason: "pending checks",
      },
    ]),
  );
  const watch = statuses?.get("h/o/r#1")?.watch;
  expect(watch).toEqual({
    checkedAt: Date.parse(checked),
    nextAt: Date.parse(next),
    reason: "pending checks",
  });
  const at = (minutes: number) => Date.parse(checked) + minutes * 60_000;
  expect(prWatchLine(watch, at(4))).toEqual({
    text: "4m ago · next 11m · pending checks",
    full: "checked 4m ago · next in 11m · pending checks",
    idle: false,
  });
  expect(prWatchLine(watch, at(0))).toEqual({
    text: "just now · next 15m · pending checks",
    full: "checked just now · next in 15m · pending checks",
    idle: false,
  });
  expect(prWatchLine(watch, at(20))).toEqual({
    text: "20m ago · due now · pending checks",
    full: "checked 20m ago · due now · pending checks",
    idle: false,
  });
  expect(prWatchLine({ checkedAt: at(0), reason: "not polled: merged" }, at(130))).toEqual({
    text: "2h ago · not polled: merged",
    full: "checked 2h ago · not polled: merged",
    idle: false,
  });
  expect(
    prWatchLine({ checkedAt: at(0), nextAt: at(60), reason: "idle item (hourly)" }, at(4)),
  ).toEqual({
    text: "4m ago · next 56m",
    full: "checked 4m ago · next in 56m · idle item (hourly)",
    idle: true,
  });
  expect(prWatchLine({ checkedAt: at(0), nextAt: at(15), reason: "listening" }, at(4))).toEqual({
    text: "4m ago · live",
    full: "checked 4m ago · listening for events",
    idle: false,
  });
  expect(prWatchLine({ reason: "watching" }, at(0))).toBe(undefined);
  expect(prWatchLine(undefined, at(0))).toBe(undefined);
});

test("prListOutput takes a PR title from the fresh status, else the baseline's", () => {
  const parsed = prListOutput(
    JSON.stringify([
      {
        pr: "h/o/r#1",
        baseline: { status: { state: "open", url: "u", title: "old" } },
        status: { state: "merged", url: "u", title: "new" },
      },
      {
        pr: "h/o/r#2",
        baseline: { status: { state: "open", url: "u", title: "old" } },
        status: { state: "merged", url: "u" },
      },
      {
        pr: "h/o/r#3",
        baseline: { status: { state: "open", url: "u" } },
        status: { state: "merged", url: "u" },
      },
    ]),
  );
  expect([...(parsed?.values() ?? [])].map((status) => status.title)).toEqual([
    "new",
    "old",
    undefined,
  ]);
});
