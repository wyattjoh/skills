import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Input, InputState } from "gpui-base";
import {
  addFinding,
  addItem,
  addPolicy,
  closeFinding,
  closeItem,
  decisionKey,
  emptyBacklog,
  promoteFinding,
  requestStart,
  updateItem,
} from "../../lib/store.ts";
import type { Backlog, Item } from "../../lib/store.ts";
import {
  context,
  get,
  host,
  ids,
  resetHost,
  settle,
  text,
  typeInto,
  useRenderer,
  walk,
} from "@wyattjoh/herdr-dev/test/renderer";
import type { Node } from "@wyattjoh/herdr-dev/test/renderer";
import { BUTTON_STYLE, CARD, HERDR_ICONS, PANEL } from "@wyattjoh/herdr-ui";
import {
  ANSWER_CAROUSEL,
  ANSWER_FLOW_SPEED_OPTIONS,
  ANSWER_FLOW_OUTLINE,
  EDIT_CHIN_INSET,
  HARNESS_DIALOG,
} from "./look.ts";
const { setAnswerTextareaTestApi } = await import("./textarea.ts");
// The menu rows under a prefix that end in menuRow's built-in check.
const checkedRows = (root: Node | string, prefix: string): string[] =>
  ids(root, prefix).filter((id) => {
    const last = get(root, id).children.at(-1);
    return typeof last !== "string" && last?.styles.asset === HERDR_ICONS.check;
  });
// The activity note is asserted separately from the domain's title and counters.
const domainDetails = (root: Node, domain: string): string => {
  const row = get(root, `domain-${domain}`);
  const activity = text(get(row, `activity-${domain}`));
  return text(row).slice(0, -(activity.length + 1));
};
// A press on a policy switch: herdr-ui's switchControl hands its next value to on_change.
const flip = (node: Node, cx: unknown): void =>
  (node.styles.on_change as (checked: boolean, cx: unknown) => void)(
    node.styles.checked !== true,
    cx,
  );
let textareaAutoGrow: { minRows: number; maxRows: number } | undefined;
setAnswerTextareaTestApi({
  createState: (options) =>
    Object.assign(InputState.new(options), {
      set_auto_grow: (minRows: number, maxRows: number) => {
        textareaAutoGrow = { minRows, maxRows };
      },
    }),
  render: (state) => Input.new(state as ReturnType<typeof InputState.new>),
});
// The shared renderer's herdr mock has no overlays, so record them through the overlay module.
const overlays: { spec: unknown; id: string }[] = [];
const closedOverlays: string[] = [];
mock.module("./overlay.ts", () => ({
  openOverlay: (spec: unknown) => {
    const id = `overlay-${overlays.length + 1}`;
    overlays.push({ spec, id });
    return id;
  },
  closeOverlay: (id: string) => {
    closedOverlays.push(id);
    return null;
  },
  viewportScale: () => 2,
}));
const { theme } = await import("herdr");
const { default: Panel } = await import("./index.ts");
const {
  LIST_SCRIPT,
  changedHarnessPolicy,
  policyDialogSpec,
  harnessPolicyFailure,
  harnessPolicyOutput,
  harnessPolicyResetCommand,
  harnessPolicySetCommand,
  harnessPolicyShowCommand,
} = await import("./model.ts");

const STATE = "/Users/test/.local/state/coordinate";
const CONFIG_PATH = "/Users/test/.config/coordinate/config.json";
const DOC = `${STATE}/backlogs/alpha.json`;
const NOW = "2026-11-17T12:00:00.000Z";
type PolicyMachines = { enabled: "any" | string[]; default: string | null };
type PolicyRole = {
  name: string;
  description?: string;
  models: { pi?: string; claude?: string };
};
type PolicySelection = {
  enabled: ("pi" | "claude")[];
  default: "pi" | "claude" | null;
  machines?: PolicyMachines;
  roles?: PolicyRole[];
};
const ANY_MACHINE: PolicyMachines = { enabled: "any", default: null };
const DEFAULT_ROLES: PolicyRole[] = ["implementer", "reviewer", "researcher", "retro"].map(
  (name) => ({ name, models: {} }),
);
const LEGACY_POLICY: PolicySelection = {
  enabled: ["pi", "claude"],
  default: null,
  machines: ANY_MACHINE,
  roles: DEFAULT_ROLES,
};
// The fixtures leave machines out unless a test is about them: they are then Any machine.
const withMachines = (selection: PolicySelection) => ({
  ...selection,
  machines: selection.machines ?? ANY_MACHINE,
  roles: selection.roles ?? DEFAULT_ROLES,
});
const KNOWN_MACHINES = {
  local: "here",
  others: ["nuc", "studio"],
  states: { nuc: "connected", studio: "unreachable" },
};
const MODEL_CATALOG = JSON.stringify({
  schemaVersion: 1,
  harnesses: {
    pi: { models: ["openai/gpt-5", "anthropic/claude-sonnet-4"], allowCustom: false, error: null },
    claude: { models: ["opus", "sonnet", "haiku", "fable"], allowCustom: true, error: null },
  },
});

const policyOutput = (
  options: {
    revision?: number;
    global?: PolicySelection;
    source?: "legacy" | "configured";
    domain?: string;
    mode?: "inherit" | "replace";
    override?: PolicySelection | null;
  } = {},
): string => {
  const global = withMachines(options.global ?? LEGACY_POLICY);
  const mode = options.mode ?? "inherit";
  const override = options.override ? withMachines(options.override) : null;
  const domain =
    options.domain === undefined
      ? null
      : {
          name: options.domain,
          mode,
          override,
          effective: mode === "replace" && override !== null ? override : global,
        };
  return JSON.stringify({
    schemaVersion: 3,
    revision: options.revision ?? 1,
    path: `${STATE}/delegate-harness-policy.json`,
    machines: KNOWN_MACHINES,
    global: { source: options.source ?? "legacy", policy: global },
    domain,
  });
};

const setPolicyOutput = (stdout: string, code = 0, stderr = "") => {
  const result = { code, stderr, stdout };
  host.execExit = result;
};

const latestWatch = (path: string) => host.watches.filter((watch) => watch.path === path).at(-1);
const backlogWatch = () => latestWatch(`${STATE}/backlogs`);
const policyWatch = () => latestWatch(STATE);

// The panel reads each shown domain's capacity queue, watcher outbox and wiki pages through the
// CLI after every load, and a wiki page's body when it opens. Those reads are answered from watchData (empty lists by default) and recorded in
// watchReads, so host.execs keeps only the calls a test is about.
const watchReads: string[][] = [];
const isSourceResult = (value: unknown): value is { ok: boolean; data?: unknown; error?: string } =>
  typeof value === "object" && value !== null && "ok" in value;
const watchData = new Map<string, string>();
const watchFailures = new Map<string, { code: number; stderr: string }>();
const watchReadKey = (args: string[]): string | undefined => {
  const domain = args[args.indexOf("--domain") + 1];
  if (args.includes("panel") && args.includes("snapshot")) return `snapshot:${domain}`;
  if (args.includes("attention")) return "attention";
  if (args.includes("queue") && args.includes("show")) return `queue:${domain}`;
  if (args.includes("watch") && args.includes("outbox")) return `outbox:${domain}`;
  if (args.includes("wiki") && args.includes("list")) return `wiki:${domain}`;
  if (args.includes("pr") && args.includes("list")) return `prs:${domain}`;
  if (args.includes("wiki") && args.includes("show")) return `wiki-show:${domain}:${args.at(-1)}`;
  if (args.includes("backlog") && args.includes("list"))
    return `list:${args.includes("--domain") ? domain : "*"}`;
  return undefined;
};
// The shared renderer's own exec, for every other call: record it, then answer from the host.
const hostExec = (command: string, args: string[]) => {
  host.execs.push({ command, args });
  if (host.execRejects !== undefined) throw host.execRejects;
  if (args.includes("harness-policy") && args.includes("models"))
    return { code: 0, stdout: MODEL_CATALOG, stderr: "" };
  if (host.execExit !== undefined) return { stdout: "", ...host.execExit };
  const folder = args.at(-1) ?? "";
  const names = [...host.files.keys()]
    .filter((path) => path.startsWith(`${folder}/`) && path.endsWith(".json"))
    .map((path) => path.slice(folder.length + 1, -".json".length))
    .filter((name) => !name.includes("/"));
  return { code: 0, stdout: names.map((name) => `${name}\0`).join(""), stderr: "" };
};
const watchAwareExec = (command: string, args: string[] = []) => {
  const key = watchReadKey(args);
  if (key === undefined) return hostExec(command, args);
  if (!key.startsWith("prs:")) watchReads.push(args);
  const [kind, domain, name] = key.split(":");
  const stored = watchData.get(key);
  const failure = watchFailures.get(key);
  if (failure !== undefined) return { stdout: "", ...failure };
  if (kind === "wiki-show")
    return stored === undefined
      ? { code: 1, stdout: "", stderr: `refused: no page [[${name}]] in the ${domain} wiki` }
      : { code: 0, stdout: stored, stderr: "" };
  if (kind === "list")
    return stored === undefined
      ? { code: 2, stdout: "", stderr: "could not check: the state home finbar is unreachable" }
      : { code: 0, stdout: stored, stderr: "" };
  if (kind === "snapshot") {
    const summary = JSON.parse(
      watchData.get("attention") ??
        JSON.stringify({
          counts: { asks: 0, delegates: 0, queued: 0, unreachable: 0 },
          domains: [],
        }),
    );
    const payload = (source: string, fallback: unknown) => {
      const raw = watchData.get(`${source}:${domain}`);
      const data = raw === undefined ? fallback : JSON.parse(raw);
      return isSourceResult(data) ? data : { ok: true, data };
    };
    return {
      code: 0,
      stdout: JSON.stringify({
        attention: { ok: true, data: summary },
        domains: [
          {
            domain,
            queue: payload("queue", { domain, entries: [] }),
            outbox: payload("outbox", { domain, events: [] }),
            wiki: payload("wiki", { domain, pages: [] }),
          },
        ],
      }),
      stderr: "",
    };
  }
  if (kind === "attention")
    return {
      code: 0,
      stdout:
        stored ??
        JSON.stringify({
          counts: { asks: 0, delegates: 0, queued: 0, unreachable: 0 },
          domains: [],
        }),
      stderr: "",
    };
  const empty = JSON.stringify(
    kind === "prs"
      ? []
      : kind === "queue"
        ? { domain, entries: [] }
        : kind === "wiki"
          ? { domain, path: `${STATE}/wiki/${domain}`, lastLint: null, pages: [], invalid: [] }
          : { domain, events: [] },
  );
  return { code: 0, stdout: stored ?? empty, stderr: "" };
};

beforeEach(() => {
  resetHost();
  useRenderer({ herdr: { exec: watchAwareExec } });
  watchReads.length = 0;
  watchData.clear();
  watchFailures.clear();
  overlays.length = 0;
  closedOverlays.length = 0;
  textareaAutoGrow = undefined;
});

// A coordinator terminal labelled with its domain, focused.
const focusDomain = (domain: string) => {
  host.terminals = [
    {
      address: "t1",
      state: "live",
      labels: { "fleet.role": "coordinator", "fleet.domain": domain },
    },
  ];
  host.focused = { space: "s1", tab: "tab1", pane: "p1", terminal: "t1" };
};

const add = (backlog: Backlog, title: string, patch: Partial<Item> = {}): Backlog => {
  const added = addItem(backlog, { title, now: NOW });
  if (!added.ok) throw new Error(added.reason);
  const id = added.value.id;
  return {
    ...added.backlog,
    items: added.backlog.items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
  };
};

const close = (backlog: Backlog, id: string, dismissed: boolean): Backlog => {
  const closed = closeItem(backlog, { id, outcome: "wrapped up", dismissed, now: NOW });
  if (!closed.ok) throw new Error(closed.reason);
  return closed.backlog;
};

const recordAnswer = (backlog: Backlog, id: string, answer: string): Backlog => {
  const updated = updateItem(backlog, {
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
    answer,
    now: NOW,
  });
  if (!updated.ok) throw new Error(updated.reason);
  return updated.backlog;
};

// One item in every status: i1 waiting-user, i2 building, i3 delegated, i4 and i5 open,
// i6 parked, i7 done, i8 dismissed.
const everyStatus = (): Backlog => {
  let backlog: Backlog = { ...emptyBacklog("alpha", null), focus: "Ship the panel tracer" };
  backlog = add(backlog, "Pick a name", {
    status: "waiting-user",
    ask: {
      question: "Which name?",
      context: null,
      options: ["a", "b"],
      rec: "a",
      recReason: "shorter",
      discuss: null,
    },
  });
  backlog = add(backlog, "Build the store", { status: "building" });
  backlog = add(backlog, "Write the panel", {
    status: "delegated",
    delegates: [
      {
        name: "impl",
        session: "s-1",
        branch: null,
        worktree: null,
        brief: "/b.md",
        report: "/r.md",
      },
    ],
  });
  backlog = add(backlog, "Sketch the toggle");
  backlog = add(backlog, "Sketch the listing");
  backlog = add(backlog, "Retention", { status: "parked" });
  backlog = add(backlog, "Old work");
  backlog = add(backlog, "Abandoned work");
  backlog = close(backlog, "i7", false);
  return close(backlog, "i8", true);
};

const find = (
  backlog: Backlog,
  kind: "issue" | "opportunity",
  title: string,
  from: string | undefined = undefined,
): Backlog => {
  const added = addFinding(backlog, {
    kind,
    title,
    detail: undefined,
    path: undefined,
    from,
    source: undefined,
    now: undefined,
  });
  if (!added.ok) throw new Error(added.reason);
  return added.backlog;
};

// Open findings f2 (issue) and f3 (opportunity, from i1), and f4, an issue already acted on.
const withFindings = (): Backlog => {
  let backlog = add(emptyBacklog("alpha", null), "Base work");
  backlog = find(backlog, "issue", "Flaky watcher test");
  backlog = find(backlog, "opportunity", "Share the validator", "i1");
  backlog = find(backlog, "issue", "Old crash");
  const closed = closeFinding(backlog, { id: "f4", outcome: "fixed", dismissed: false, now: NOW });
  if (!closed.ok) throw new Error(closed.reason);
  return closed.backlog;
};

// The home glyph stands in for the SVG the renderer records without drawing.
const trail = (root: Node) =>
  get(root, "breadcrumb")
    .children.map((child, index) => {
      if (index % 2 === 1) return " › ";
      if (typeof child === "string") return child;
      return child.styles.id === "crumb-home" ? "⌂" : text(child);
    })
    .join("");

// Press a crumb or a page row by its id.
const press = (root: Node, id: string, cx: unknown) => get(root, id).click!({}, cx);
const openPage = (root: Node, page: string, cx: unknown) =>
  get(root, `page-${page}`).click!({}, cx);

const mount = async (preservePolicyReads = false) => {
  const ctx = context();
  const focusHandles: Array<{
    focused: boolean;
    focus: () => void;
    is_focused: () => boolean;
    release: () => boolean;
  }> = [];
  Object.assign(ctx.cx, {
    focus_handle: () => {
      const handle = {
        focused: false,
        focus: () => {
          for (const candidate of focusHandles) candidate.focused = false;
          handle.focused = true;
        },
        is_focused: () => handle.focused,
        release: () => true,
      };
      focusHandles.push(handle);
      return handle;
    },
  });
  const timer = (
    ctx.cx as unknown as {
      timer: {
        after: (
          ms: number,
          handler: (cx: unknown) => void,
        ) => { cancel: () => void; is_done: () => boolean };
      };
    }
  ).timer;
  timer.after = (ms, handler) => {
    const pending = { ms, cancelled: false, handler: (_cx: unknown) => {} };
    pending.handler = (tick) => {
      pending.cancelled = true;
      handler(tick);
    };
    ctx.timers.push(pending);
    return {
      cancel: () => {
        pending.cancelled = true;
      },
      is_done: () => pending.cancelled,
    };
  };
  const view = new Panel();
  view.init(undefined, ctx.cx as never);
  await settle();
  if (!preservePolicyReads)
    host.execs.splice(
      0,
      host.execs.length,
      ...host.execs.filter(({ args }) => args[args.indexOf("harness-policy") + 1] !== "show"),
    );
  return { ctx, view, focusHandles, render: () => view.render(ctx.cx as never) as never };
};

const reportSize = (root: Node, id: string, cx: unknown, height: number, width = 360) => {
  const onSizeChange = get(root, id).styles.on_size_change;
  if (typeof onSizeChange !== "function") throw new Error(`${id} has no size callback`);
  onSizeChange({ width, height }, cx);
};

const measureFlow = (
  root: Node,
  cx: unknown,
  render: () => Node,
  items: { id: string; expandedHeight: number }[],
  viewportHeight = 600,
  viewportWidth = 360,
) => {
  reportSize(root, "answer-flow-track", cx, viewportHeight, viewportWidth);
  const measuredRoot = render();
  const expandedWidth = viewportWidth * ANSWER_CAROUSEL.compactWidthRatio;
  const compactWidth = Math.max(1, expandedWidth - 2 * PANEL.padding);
  const measurementId = (kind: "compact" | "expanded", id: string) => {
    const match = ids(measuredRoot, "answer-flow-measure-").find((candidate) =>
      candidate.endsWith(`-${kind}-${id}`),
    );
    if (match === undefined) throw new Error(`No ${kind} measurement for ${id}`);
    return match;
  };
  for (const item of items) {
    reportSize(measuredRoot, measurementId("compact", item.id), cx, 72, compactWidth);
    reportSize(
      measuredRoot,
      measurementId("expanded", item.id),
      cx,
      item.expandedHeight,
      expandedWidth,
    );
  }
  reportSize(measuredRoot, measurementId("compact", "done"), cx, 72, compactWidth);
  reportSize(measuredRoot, measurementId("expanded", "done"), cx, 120, expandedWidth);
  return render();
};

const openDetail = (view: InstanceType<typeof Panel>, id: string, cx: unknown) => {
  if (view.doc.kind !== "loaded") throw new Error("domain document is not loaded");
  const item = view.doc.backlog.items.find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`missing item ${id}`);
  view.open(item, cx as never);
};

// The style keys that would give an ask card's part its own outline or rounded corners.
const outlineStyles = (node: Node): string[] =>
  Object.keys(node.styles).filter((key) => /^(rounded.*|border|border_1)$/.test(key));

// Presses an answered ask's Show all / Show less row on the item detail screen.
const toggleAnswered = (render: () => Node, index: number, cx: unknown) =>
  get(render(), `ask-answered-${index}-reveal`).click!({}, cx as never);

// Open or close the answer flow's speed menu through its controlled Popover, as a native press does.
const setSpeedMenuOpen = (root: Node, open: boolean, cx: unknown) =>
  (
    get(root, "answer-flow-speed-popover").styles.on_open_change as (
      open: boolean,
      cx: unknown,
    ) => void
  )(open, cx);

test("renders the Files-style toolbar header", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { render } = await mount();
  const root = render();
  const container = get(root, "coordinate-panel");
  const header = get(root, "toolbar");
  const brand = header.children[0] as Node;
  const spacer = header.children[1] as Node;

  expect([container.styles.text_color, container.styles.text_size]).toEqual(["#f5f5f5", 13]);
  expect(header.styles).toEqual({
    id: "toolbar",
    h: 42,
    flex_none: true,
    px: 14,
    gap: 8,
    items_center: true,
    border_b: 1,
    border_color: "#525252",
  });
  expect(header.children).toHaveLength(4);
  expect([text(brand), brand.styles]).toEqual(["Backlog", { font_semibold: true }]);
  expect([text(spacer), spacer.styles]).toEqual(["", { flex_1: true }]);
  expect(ids(header, "toolbar-")).toEqual(["toolbar-domain"]);
  expect(ids(header, "harness-policy-")).toEqual(["harness-policy-open"]);
});

test("uses a multiline textarea configured to grow through 100 rows", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, render } = await mount();
  expect(textareaAutoGrow).toEqual({ minRows: 1, maxRows: 100 });
  get(render(), "item-i1").click!({}, ctx.cx);
  const root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);
  expect(get(root, "answer-flow-ask-i1-answer-field")).toBeDefined();
});

test("separates asked items from status groups and keeps each item row unique", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { render } = await mount();
  const root = render();
  expect(text(get(root, "focus"))).toBe("Ship the panel tracer");
  expect(text(get(root, "focus-header"))).toBe("Focus");
  expect(ids(root, "focus-card")).toEqual(["focus-card"]);
  expect(ids(root, "waiting-header")).toEqual(["waiting-header"]);
  expect(
    ids(root, "")
      .filter((id) => id.endsWith("-header"))
      .slice(0, 2),
  ).toEqual(["focus-header", "waiting-header"]);
  expect(ids(get(root, "waiting"), "item-")).toEqual(["item-i1"]);
  expect(ids(get(root, "items"), "item-")).toEqual([
    "item-i2",
    "item-i3",
    "item-i5",
    "item-i4",
    "item-i6",
    "item-i7",
    "item-i8",
  ]);
  expect(ids(root, "group-")).toEqual([
    "group-building",
    "group-building-toggle",
    "group-delegated",
    "group-delegated-toggle",
    "group-open",
    "group-open-toggle",
    "group-parked",
    "group-parked-toggle",
    "group-done",
    "group-done-toggle",
    "group-dismissed",
    "group-dismissed-toggle",
  ]);
  expect(text(get(root, "group-open-toggle"))).toBe("Open 2");
  expect(text(get(root, "group-done-toggle"))).toBe("Done 1");
  expect(ids(root, "item-")).toEqual([
    "item-i1",
    "item-i2",
    "item-i3",
    "item-i5",
    "item-i4",
    "item-i6",
    "item-i7",
    "item-i8",
  ]);
});

test("sends a lone finding answer from Waiting on you through the finding CLI", async () => {
  focusDomain("alpha");
  const original = withFindings();
  const ask = {
    id: "a1",
    question: "Block the release?",
    context: null,
    options: ["Yes", "No"],
    rec: "No",
    recReason: null,
    discuss: null,
  };
  const backlog: Backlog = {
    ...original,
    nextAskId: 2,
    findings: original.findings.map((finding) =>
      finding.id === "f2" ? { ...finding, asks: [ask] } : finding,
    ),
  };
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  get(render(), "waiting-ask-a1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-f2-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-f2-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(ids(render(), "answer-flow-footer")).toEqual([]);

  expect(host.execs.filter(({ args }) => args.includes("answer"))).toEqual([
    {
      command: "/usr/bin/env",
      args: [
        "-u",
        "HC_TERMINAL_ID",
        "bun",
        "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
        "finding",
        "answer",
        "--domain",
        "alpha",
        "--ask-id",
        "a1",
        "--expected-ask",
        JSON.stringify(ask),
        "--answer=No",
        "f2",
      ],
    },
  ]);
  expect(view.answerQueues.size).toBe(0);
});

test.each([
  ["  compare migrations  ", "Discuss: compare migrations"],
  ["   ", "Discuss"],
  ["  first  line\nsecond\r\nthird\rfourth  ", "Discuss: first  line second third fourth"],
])("sends a finding discussion immediately with note %j", async (note, answer) => {
  focusDomain("alpha");
  const ask = {
    id: "a1",
    question: "Block the release?",
    context: null,
    options: ["Yes", "No"],
    rec: "No",
    recReason: null,
    discuss: null,
  };
  const original = withFindings();
  host.files.set(
    DOC,
    JSON.stringify({
      ...original,
      nextAskId: 2,
      findings: original.findings.map((finding) =>
        finding.id === "f2" ? { ...finding, asks: [ask] } : finding,
      ),
    }),
  );
  const { ctx, render } = await mount();
  get(render(), "waiting-ask-a1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-f2-discuss").click!({}, ctx.cx);
  typeInto(host.inputs[0]!, note, ctx.cx);
  get(render(), "answer-flow-ask-f2-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(host.execs.filter(({ args }) => args.includes("answer"))).toEqual([
    {
      command: "/usr/bin/env",
      args: [
        "-u",
        "HC_TERMINAL_ID",
        "bun",
        "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
        "finding",
        "answer",
        "--domain",
        "alpha",
        "--ask-id",
        "a1",
        "--expected-ask",
        JSON.stringify(ask),
        `--answer=${answer}`,
        "f2",
      ],
    },
  ]);
});

test("queues and sends a finding discussion with its note and original ask", async () => {
  focusDomain("alpha");
  const ask = {
    id: "a2",
    question: "Block the release?",
    context: null,
    options: ["Yes", "No"],
    rec: "No",
    recReason: null,
    discuss: null,
  };
  const backlog = withManyAsks(1);
  host.files.set(
    DOC,
    JSON.stringify({
      ...backlog,
      nextAskId: 3,
      nextId: withFindings().nextId,
      findings: withFindings().findings.map((finding) =>
        finding.id === "f2" ? { ...finding, asks: [ask] } : finding,
      ),
    }),
  );
  const { ctx, view, render } = await mount();
  get(render(), "waiting-ask-a2").click!({}, ctx.cx);
  measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 300 },
    { id: "f2", expandedHeight: 300 },
  ]);
  get(render(), "answer-flow-ask-f2-discuss").click!({}, ctx.cx);
  typeInto(host.inputs[0]!, "  compare\nmigrations  ", ctx.cx);
  get(render(), "answer-flow-ask-f2-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  expect(
    view.answerQueues
      .get("alpha")
      ?.map(({ answer, note, expectedAsk }) => ({ answer, note, expectedAsk })),
  ).toEqual([
    { answer: "Discuss: compare migrations", note: undefined, expectedAsk: JSON.stringify(ask) },
  ]);
  get(render(), "answer-flow-send").click!({}, ctx.cx);
  await settle();
  expect(host.execs.filter(({ args }) => args.includes("answer"))).toEqual([
    {
      command: "/usr/bin/env",
      args: [
        "-u",
        "HC_TERMINAL_ID",
        "bun",
        "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
        "finding",
        "answer",
        "--domain",
        "alpha",
        "--ask-id",
        "a2",
        "--expected-ask",
        JSON.stringify(ask),
        "--answer=Discuss: compare migrations",
        "f2",
      ],
    },
  ]);
});

test("hides the Waiting on you card when no items have open asks", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(recordAnswer(everyStatus(), "i1", "Coordinate backlog")));
  const { render } = await mount();
  const root = render();
  expect(ids(root, "waiting-header")).toEqual([]);
  expect(ids(root, "item-")).toEqual([
    "item-i1",
    "item-i2",
    "item-i3",
    "item-i5",
    "item-i4",
    "item-i6",
    "item-i7",
    "item-i8",
  ]);
});

test("answered items get a distinct group, flagged when the coordinator is offline", async () => {
  focusDomain("alpha");
  const backlog = add(everyStatus(), "Answered item", { status: "answered" });
  host.files.set(DOC, JSON.stringify(backlog));
  const { render } = await mount();
  const root = render();
  expect(ids(root, "group-waiting-user")).toEqual([]);
  expect(text(get(root, "group-answered-toggle"))).toBe("Answered, coordinator offline 1");
  expect(ids(root, "item-")).toContain("item-i9");
});

test("answered items keep the normal label when a live coordinator lease exists", async () => {
  focusDomain("alpha");
  const backlog = add(everyStatus(), "Answered item", { status: "answered" });
  host.files.set(DOC, JSON.stringify(leased(backlog, "t1")));
  host.terminals.push({ address: "t1", state: "live", labels: {} });
  const { render } = await mount();
  expect(text(get(render(), "group-answered-toggle"))).toBe("Answered, waiting for coordinator 1");
});

test("one panel snapshot supplies attention, queue, outbox and wiki per refresh", async () => {
  focusDomain("alpha");
  const { view } = await mount();
  watchData.set(
    "attention",
    JSON.stringify({
      counts: { asks: 1, delegates: 0, queued: 2, unreachable: 1 },
      domains: [{ domain: "alpha", counts: { asks: 1, delegates: 0, queued: 2, unreachable: 1 } }],
    }),
  );
  const before = watchReads.length;
  view.fileFallbackAt = 0;
  view.loadPanelSnapshot(STATE, "alpha", {
    spawn: (task: (task: { notify: () => void }) => Promise<void>) =>
      void task({ notify: () => {} }),
  } as never);
  await settle();
  const calls = watchReads.slice(before);

  expect(calls).toHaveLength(1);
  expect(calls[0]?.slice(-5)).toEqual(["panel", "snapshot", "--json", "--domain", "alpha"]);
  expect(view.attention.counts).toEqual({ asks: 1, delegates: 0, queued: 2, unreachable: 1 });
});

test("breadcrumb sits directly above the panel body with fleet attention", async () => {
  host.files.set(CONFIG_PATH, JSON.stringify({ state_backend: "herdr-doc", state_home: "finbar" }));
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { view, render } = await mount();
  view.attention = {
    counts: { asks: 2, delegates: 1, queued: 1, unreachable: 1 },
    domains: [{ domain: "alpha", counts: { asks: 2, delegates: 1, queued: 1, unreachable: 1 } }],
  };

  const root = get(render(), "coordinate-panel");
  expect(
    root.children.map((child) => (typeof child === "string" ? child : (child as Node).styles.id)),
  ).toEqual(["toolbar", "breadcrumb", "panel-body"]);
});

test("Waiting on you rows use a static accent bar", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { render } = await mount();
  const root = render();
  expect(text(get(root, "waiting-header"))).toBe("Waiting on you");
  expect(get(root, "waiting-accent-i1").styles.backgroundColor).toBe(theme.accent);
  expect(get(root, "waiting-accent-i1").styles.loop).toBeUndefined();
});

test("answer-flow cards share an item header while the body expands beneath it", async () => {
  focusDomain("alpha");
  const title = "A long answer-flow item title that needs the entire card width to wrap naturally";
  const backlog = withManyAsks(2);
  host.files.set(
    DOC,
    JSON.stringify({
      ...backlog,
      items: backlog.items.map((item) =>
        item.id === "i1" && item.ask !== null
          ? {
              ...item,
              title,
              ask: { ...item.ask, context: "Additional details for the question." },
              asks: item.asks?.map((ask) => ({
                ...ask,
                context: "Additional details for the question.",
              })),
            }
          : item,
      ),
    }),
  );
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 300 },
    { id: "i2", expandedHeight: 176 },
  ]);
  const panelRoot = get(root, "coordinate-panel");
  const header = get(root, "answer-flow-header-i1");
  const compactHeader = get(root, "answer-flow-header-i2");
  const measuredCompactHeader = get(root, "answer-flow-measure-compact-i1-preview-header");
  const measuredExpandedHeader = get(root, "answer-flow-measure-expanded-i1-content-header");
  const panelChildren = panelRoot.children.map((child) =>
    typeof child === "string" ? child : (child as Node).styles.id,
  );

  expect(panelChildren).toEqual(["toolbar", "breadcrumb", "panel-body"]);
  expect(ids(root, "answer-flow-item-title")).toEqual([]);
  expect(get(root, "panel-body").styles.p).toBe(PANEL.padding);
  expect(header.children.map((child) => text(child as Node))).toEqual(["i1", title]);
  expect(compactHeader.children.map((child) => text(child as Node))).toEqual(["i2", "Question 2"]);
  expect(header.children[1]!.styles).toMatchObject({ flex_1: true, min_w_0: true });
  expect(header.children[1]!.styles.truncate).toBe(undefined);
  expect([header.styles.px, header.styles.py, header.styles.gap, header.styles.border_b]).toEqual([
    compactHeader.styles.px,
    compactHeader.styles.py,
    compactHeader.styles.gap,
    compactHeader.styles.border_b,
  ]);
  expect(header.styles).toMatchObject({ px: CARD.paddingX, border_b: 1 });
  expect(measuredCompactHeader.children.map((child) => text(child as Node))).toEqual(["i1", title]);
  expect(measuredExpandedHeader.children.map((child) => text(child as Node))).toEqual([
    "i1",
    title,
  ]);
  expect(
    get(root, "answer-flow-card-i1").children.map((child) =>
      typeof child === "string" ? child : (child as Node).styles.id,
    ),
  ).toEqual(["answer-flow-header-i1", "answer-flow-body-i1"]);
  expect(
    get(root, "answer-flow-body-i1").children.map((child) =>
      typeof child === "string" ? child : (child as Node).styles.id,
    ),
  ).toEqual(["answer-flow-compact-layer-i1", "answer-flow-expanded-layer-i1"]);
  expect(text(get(root, "answer-flow-ask-i1-question"))).toBe("a1 Question 1?");
  expect(text(get(root, "answer-flow-ask-i1-context"))).toBe(
    "Additional details for the question.",
  );
  const questionBlock = get(root, "answer-flow-ask-i1-question-block");
  expect(questionBlock.styles).toMatchObject({
    bg: "#292929",
    px: CARD.paddingX,
    py: CARD.paddingY,
    min_w_0: true,
  });
  expect(outlineStyles(questionBlock)).toEqual([]);
  expect(questionBlock.children.map((child) => (child as Node).styles.id)).toEqual([
    "answer-flow-ask-i1-question",
    "answer-flow-ask-i1-context",
  ]);
  expect(get(root, "answer-flow-ask-i1-question").styles).toMatchObject({
    font_medium: true,
    text_color: "#f5f5f5",
  });
  expect(get(root, "answer-flow-ask-i1-context").styles).toMatchObject({
    text_color: "#a3a3a3",
    min_w_0: true,
  });
  expect(get(root, "answer-flow-ask-i1-question").styles.bg).toBe(undefined);
  expect(get(root, "answer-flow-ask-i1-context").styles.bg).toBe(undefined);
  expect(ids(questionBlock, "answer-flow-ask-i1-option-")).toEqual([]);
  expect(ids(questionBlock, "answer-flow-ask-i1-rec-reason")).toEqual([]);
  expect(text(get(root, "answer-flow-preview-i2-question"))).toBe("a2 Question 2?");
  expect(get(root, "answer-flow-measure-compact-i1").styles.w).toBe(300);
  expect(get(root, "answer-flow-measure-expanded-i1").styles.w).toBe(324);

  reportSize(root, "answer-flow-measure-compact-i1", ctx.cx, 96, 300);
  reportSize(root, "answer-flow-measure-expanded-i1", ctx.cx, 300, 324);
  root = render();
  expect(get(root, "answer-flow-card-i1").styles.h).toBe(300);
  expect(view.answerFlowCardMeasurement("alpha", "i1", "compact")).toEqual({
    width: 300,
    height: 96,
  });
  expect(view.answerFlowCardMeasurement("alpha", "i1", "expanded")).toEqual({
    width: 324,
    height: 300,
  });
});

test("compact previews are centered around the focus at narrow and wide widths", async () => {
  focusDomain("alpha");
  const backlog = withManyAsks(5);
  host.files.set(
    DOC,
    JSON.stringify({
      ...backlog,
      items: backlog.items.map((item) =>
        item.id === "i2"
          ? { ...item, title: "A preview title that wraps at the narrow measured card width" }
          : item,
      ),
    }),
  );
  const { ctx, view, render } = await mount();
  get(render(), "item-i3").click!({}, ctx.cx);
  let root = render();
  const items = Array.from({ length: 5 }, (_, index) => ({
    id: `i${index + 1}`,
    expandedHeight: 200,
  }));

  for (const viewportWidth of [280, 640]) {
    root = measureFlow(root, ctx.cx, render, items, 600, viewportWidth);
    const focusWidth = viewportWidth * ANSWER_CAROUSEL.compactWidthRatio;
    const previewWidth = focusWidth - 2 * PANEL.padding;
    const compactTitleHeight = viewportWidth < 400 ? 96 : 72;
    reportSize(root, "answer-flow-measure-compact-i2", ctx.cx, compactTitleHeight, previewWidth);
    root = render();
    const focusLeft = (viewportWidth - focusWidth) / 2;
    const previewLeft = (viewportWidth - previewWidth) / 2;
    const checkPlacement = (focusId: string, previousId: string, nextId: string) => {
      const focus = get(root, `answer-flow-card-${focusId}`).styles;
      const neighbors = [
        get(root, `answer-flow-card-${previousId}`).styles,
        get(root, `answer-flow-card-${nextId}`).styles,
      ];
      expect([focus.left, focus.w, focus.opacity]).toEqual([focusLeft, focusWidth, 1]);
      expect(neighbors.map(({ left, w, opacity }) => ({ left, w, opacity }))).toEqual([
        { left: previewLeft, w: previewWidth, opacity: 0.58 },
        { left: previewLeft, w: previewWidth, opacity: 0.58 },
      ]);
      expect(neighbors.map(({ left, w }) => left + w / 2)).toEqual([
        viewportWidth / 2,
        viewportWidth / 2,
      ]);
    };

    checkPlacement("i3", "i2", "i4");
    expect(get(root, "answer-flow-measure-compact-i2").styles.w).toBe(previewWidth);
    expect(get(root, "answer-flow-measure-expanded-i2").styles.w).toBe(focusWidth);
    expect(view.answerFlowCardMeasurement("alpha", "i2", "compact")).toEqual({
      width: previewWidth,
      height: compactTitleHeight,
    });
    expect(
      get(root, "answer-flow-card-i2").styles.top +
        get(root, "answer-flow-card-i2").styles.h +
        ANSWER_CAROUSEL.gap,
    ).toBe(get(root, "answer-flow-card-i3").styles.top);

    get(root, "answer-flow-card-i4").click!({}, ctx.cx);
    root = render();
    checkPlacement("i4", "i3", "i5");
    expect(get(root, "answer-flow-header-i4").children.map((child) => text(child as Node))).toEqual(
      ["i4", "Question 4"],
    );
    ctx.tick(600);
    root = render();
    get(root, "answer-flow-card-i3").click!({}, ctx.cx);
    root = render();
    checkPlacement("i3", "i2", "i4");
    ctx.tick(600);
    root = render();
  }
});

test("the carousel keeps every question mounted and moves the stack in one fixed-center transition", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withManyAsks(5, "fits this choice")));
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = render();
  const cardIds = ["i1", "i2", "i3", "i4", "i5"];
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 5");
  expect(ids(root, "answer-flow-card-i")).toEqual([]);
  root = measureFlow(
    root,
    ctx.cx,
    render,
    cardIds.map((id, index) => ({ id, expandedHeight: [248, 176, 180, 200, 220][index]! })),
  );
  expect(ids(root, "answer-flow-card-i")).toEqual(cardIds.map((id) => `answer-flow-card-${id}`));
  expect(ids(root, "answer-flow-compact-layer-")).toEqual([
    ...cardIds.map((id) => `answer-flow-compact-layer-${id}`),
    "answer-flow-compact-layer-done",
  ]);
  expect(ids(root, "answer-flow-expanded-layer-")).toEqual([
    ...cardIds.map((id) => `answer-flow-expanded-layer-${id}`),
    "answer-flow-expanded-layer-done",
  ]);
  expect(text(get(root, "answer-flow-ask-i1-question"))).toBe("a1 Question 1?");
  expect(text(get(root, "answer-flow-ask-i1-rec-reason"))).toBe("Why recommended fits this choice");
  expect(get(root, "answer-flow-ask-i1-rec-reason").styles).toMatchObject({
    bg: "#292929",
    px: CARD.paddingX,
    py: CARD.paddingY,
    min_w_0: true,
  });
  expect(outlineStyles(get(root, "answer-flow-ask-i1-rec-reason"))).toEqual([]);
  expect(ANSWER_CAROUSEL.transitionDuration).toBe(600);
  expect(ANSWER_CAROUSEL.easing).toBe("ease-in-out");
  expect(get(root, "answer-flow-card-i1").styles).toMatchObject({
    left: 18,
    top: 176,
    w: 324,
    h: 248,
    opacity: 1,
  });
  expect(get(root, "answer-flow-card-i2").styles).toMatchObject({
    left: 30,
    top: 434,
    w: 300,
    h: 72,
    opacity: 0.58,
  });
  expect(get(root, "answer-flow-card-i4").styles.opacity).toBeCloseTo(0.58 * (2 / 72));
  expect(get(root, "answer-flow-card-i5").styles.opacity).toBe(0);
  expect(get(root, "answer-flow-expanded-layer-i1").styles).toMatchObject({
    w_full: true,
    opacity: 1,
  });
  expect(get(root, "answer-flow-expanded-layer-i1").styles.top).toBe(undefined);
  expect(get(root, "answer-flow-card-done")).toBeDefined();

  const queue = get(root, "answer-flow-queue-page");
  expect(
    queue.children.map((child) => (typeof child === "string" ? child : (child as Node).styles.id)),
  ).toEqual(["answer-flow-header-alpha", "answer-flow-carousel"]);
  expect(ids(root, "answer-flow-footer")).toEqual([]);
  expect(ids(root, "answer-flow-back")).toEqual([]);
  expect(ids(root, "answer-flow-skip")).toEqual([]);
  expect(text(get(root, "answer-flow-speed-trigger"))).toBe("Speed: Normal");
  expect(typeof get(root, "answer-flow-card-i2").click).toBe("function");
  expect(get(root, "answer-flow-card-i1").click).toBe(undefined);

  const beforeTops = cardIds.map((id) => get(root, `answer-flow-card-${id}`).styles.top);
  get(root, "answer-flow-card-i2").click!({}, ctx.cx);
  root = render();
  const targetTops = cardIds.map((id) => get(root, `answer-flow-card-${id}`).styles.top);
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 5");
  expect(get(root, "answer-flow-header-i1").children.map((child) => text(child as Node))).toEqual([
    "i1",
    "Question 1",
  ]);
  expect(get(root, "answer-flow-header-i2").children.map((child) => text(child as Node))).toEqual([
    "i2",
    "Question 2",
  ]);
  expect(ids(root, "answer-flow-item-title")).toEqual([]);
  expect(
    get(root, "answer-flow-card-i2").children.map((child) =>
      typeof child === "string" ? child : (child as Node).styles.id,
    ),
  ).toEqual(["answer-flow-header-i2", "answer-flow-body-i2"]);
  expect(beforeTops).toEqual([176, 434, 516, 598, 680]);
  expect(targetTops).toEqual([130, 212, 398, 480, 562]);
  expect(targetTops.every((top, index) => top !== beforeTops[index])).toBe(true);
  expect(ctx.timers.at(-1)?.ms).toBe(600);
  expect(get(root, "answer-flow-card-i1").styles).toMatchObject({
    left: 30,
    top: 130,
    w: 300,
    h: 72,
    opacity: 0.58,
    transition: ["opacity", { duration: 600, easing: "ease-in-out" }],
  });
  expect(get(root, "answer-flow-card-i2").styles).toMatchObject({
    left: 18,
    top: 212,
    w: 324,
    h: 176,
    opacity: 1,
  });
  expect(get(root, "answer-flow-compact-layer-i1").styles.opacity).toBe(1);
  expect(get(root, "answer-flow-expanded-layer-i1").styles.opacity).toBe(0);
  expect(get(root, "answer-flow-compact-layer-i2").styles.opacity).toBe(0);
  expect(get(root, "answer-flow-card-i1").styles).toMatchObject({ left: 30, w: 300 });
  expect(get(root, "answer-flow-expanded-layer-i1").styles).toMatchObject({
    w_full: true,
    opacity: 0,
  });
  expect(get(root, "answer-flow-expanded-layer-i1").styles.top).toBe(undefined);
  expect(get(root, "answer-flow-expanded-layer-i2").styles).toMatchObject({
    w_full: true,
    opacity: 1,
    transition: ["opacity", { duration: 180, delay: 420, easing: "ease-in-out" }],
  });
  expect(get(root, "answer-flow-expanded-layer-i2").styles.top).toBe(undefined);
  expect(get(root, "answer-flow-compact-layer-i1").styles).toMatchObject({
    top: 0,
    left: 0,
    w_full: true,
  });
  expect(get(root, "answer-flow-compact-layer-i1").styles.transition).toEqual([
    "opacity",
    { duration: 270, delay: 150, easing: "ease-out" },
  ]);
  expect(get(root, "answer-flow-expanded-layer-i1").styles.transition).toEqual([
    "opacity",
    { duration: 180, easing: "ease-in" },
  ]);
  expect(get(root, "answer-flow-compact-layer-i2").styles.transition).toEqual([
    "opacity",
    { duration: 480, easing: "ease-in" },
  ]);
  expect(get(root, "answer-flow-preview-i2").styles).toMatchObject({ py: 8 });
  expect(get(root, "answer-flow-preview-i2").styles.justify_center).toBe(undefined);
  // The Popover owns the press: the trigger has no click of its own to close it again on release.
  expect([
    get(root, "answer-flow-speed-trigger").click,
    typeof get(root, "answer-flow-speed-popover").styles.on_open_change,
  ]).toEqual([undefined, "function"]);
  // Without a click togglePill dims the pill; the trigger keeps its live ink, pointer and hover.
  expect(get(root, "answer-flow-speed-trigger").styles).toMatchObject({
    text_color: "#a3a3a3",
    cursor_pointer: true,
  });
  ctx.tick(599);
  expect(text(get(render(), "answer-flow-progress"))).toBe("Question 1 of 5");
  ctx.tick(600);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 5");
  expect(cardIds.map((id) => get(root, `answer-flow-card-${id}`).styles.top)).toEqual(targetTops);

  get(root, "answer-flow-card-i1").click!({}, ctx.cx);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 5");
  expect(ctx.timers.at(-1)?.ms).toBe(600);
  ctx.tick(600);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 5");

  get(root, "answer-flow-card-i2").click!({}, ctx.cx);
  ctx.tick(600);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 5");
  get(root, "answer-flow-card-i1").click!({}, ctx.cx);
  ctx.tick(600);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 5");
  expect(trail(root)).toBe("⌂ › alpha › Questions");
  press(root, "crumb-domain-alpha", ctx.cx);
  root = render();
  expect(ids(root, "screen-answer-flow")).toEqual([]);
  expect(get(root, "screen-list").styles.invisible).toBe(undefined);
});

test("Slow 5 scales one whole transition and remains live during motion", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);
  expect(text(get(root, "answer-flow-speed-trigger"))).toBe("Speed: Normal");
  setSpeedMenuOpen(root, true, ctx.cx);
  root = render();
  get(root, "answer-flow-speed-option-slow-5").click!({}, ctx.cx);
  root = render();
  expect(view.answerFlowSpeed).toBe(5);
  expect(get(root, "answer-flow-speed-trigger").styles).toMatchObject({
    text_color: "#f5f5f5",
    cursor_pointer: true,
  });
  get(root, "answer-flow-card-i2").click!({}, ctx.cx);
  root = render();
  expect([
    ctx.timers.at(-1)?.ms,
    get(root, "answer-flow-card-i1").styles.transition,
    get(root, "answer-flow-expanded-layer-i2").styles.transition,
    get(root, "answer-flow-compact-layer-i2").styles.transition,
    text(get(root, "answer-flow-speed-trigger")),
  ]).toEqual([
    3_000,
    ["opacity", { duration: 3_000, easing: "ease-in-out" }],
    ["opacity", { duration: 900, delay: 2_100, easing: "ease-in-out" }],
    ["opacity", { duration: 2_400, easing: "ease-in" }],
    "Speed: Slow 5",
  ]);

  expect(view.answerFlowSpeed).toBe(5);
  expect(ctx.timers.at(-1)?.ms).toBe(3_000);
  setSpeedMenuOpen(root, true, ctx.cx);
  root = render();
  get(root, "answer-flow-speed-option-normal").click!({}, ctx.cx);
  root = render();
  expect([
    view.answerFlowSpeed,
    ctx.timers.at(-1)?.ms,
    get(root, "answer-flow-card-i1").styles.transition,
  ]).toEqual([0, 3_000, ["opacity", { duration: 3_000, easing: "ease-in-out" }]]);
  ctx.tick(2_999);
  expect(text(get(render(), "answer-flow-progress"))).toBe("Question 1 of 2");
  ctx.tick(3_000);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 2");
  get(root, "answer-flow-card-done").click!({}, ctx.cx);
  root = render();
  expect(ctx.timers.at(-1)?.ms).toBe(600);
  ctx.tick(600);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Done");
  expect(ids(root, "answer-flow-footer")).toEqual([]);
});

test("offers eleven named speeds and keeps menu focus and drafts intact", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(
    render(),
    ctx.cx,
    render,
    [
      { id: "i1", expandedHeight: 248 },
      { id: "i2", expandedHeight: 176 },
    ],
    220,
    280,
  );
  get(root, "answer-flow-ask-i1-option-0").click!({}, ctx.cx);
  root = render();

  expect(
    ANSWER_FLOW_SPEED_OPTIONS.map(({ name, durationFactor }) => [name, durationFactor]),
  ).toEqual([
    ["Normal", 1],
    ["Slow 1", 1.25],
    ["Slow 2", 1.5],
    ["Slow 3", 2],
    ["Slow 4", 3],
    ["Slow 5", 5],
    ["Fast 1", 1 / 1.25],
    ["Fast 2", 1 / 1.5],
    ["Fast 3", 1 / 2],
    ["Fast 4", 1 / 3],
    ["Fast 5", 1 / 5],
  ]);
  expect(view.answerFlowSpeed).toBe(0);
  expect(text(get(root, "answer-flow-speed-trigger"))).toBe("Speed: Normal");
  setSpeedMenuOpen(root, true, ctx.cx);
  root = render();
  expect(view.answerFlowSpeedMenuOpen).toBe(true);
  expect(ids(root, "answer-flow-speed-option-")).toEqual(
    ANSWER_FLOW_SPEED_OPTIONS.map(({ id }) => `answer-flow-speed-option-${id}`),
  );
  expect(
    ANSWER_FLOW_SPEED_OPTIONS.map(({ id }) => text(get(root, `answer-flow-speed-option-${id}`))),
  ).toEqual(ANSWER_FLOW_SPEED_OPTIONS.map(({ name }) => name));
  expect(get(root, "answer-flow-speed-options").styles).toMatchObject({
    role: "menu",
    tab_index: 0,
    w: 216,
  });
  expect(get(root, "answer-flow-speed-list").styles).toMatchObject({
    max_h: 200,
    overflow_y_scroll: true,
  });
  expect(view.answerFlowSpeedMenuFocus.is_focused()).toBe(true);

  let keyDown = get(root, "answer-flow-speed-options").styles.on_key_down as (
    event: { key: string; keystroke: string },
    cx: unknown,
  ) => void;
  const hoverSlowTwo = get(root, "answer-flow-speed-option-slow-2").styles.on_hover as (
    hovered: boolean,
    cx: unknown,
  ) => void;
  hoverSlowTwo(true, ctx.cx);
  root = render();
  expect([view.answerFlowSpeed, view.answerFlowSpeedActiveIndex]).toEqual([0, 2]);
  keyDown = get(root, "answer-flow-speed-options").styles.on_key_down as typeof keyDown;
  keyDown({ key: "ArrowUp", keystroke: "ArrowUp" }, ctx.cx);
  root = render();
  expect(view.answerFlowSpeedActiveIndex).toBe(1);
  expect(get(root, "answer-flow-speed-option-slow-1").styles.border_color).toBe("#3b82f6");
  keyDown = get(root, "answer-flow-speed-options").styles.on_key_down as typeof keyDown;
  keyDown({ key: "Enter", keystroke: "Enter" }, ctx.cx);
  root = render();
  expect([
    view.answerFlowSpeed,
    view.answerFlowSpeedMenuOpen,
    view.answerFlow?.current,
    view.draft?.choice,
    view.answerFlowSpeedTriggerFocus.is_focused(),
  ]).toEqual([1, false, 0, "Coordinate backlog", true]);

  setSpeedMenuOpen(root, true, ctx.cx);
  root = render();
  keyDown = get(root, "answer-flow-speed-options").styles.on_key_down as typeof keyDown;
  keyDown({ key: "Escape", keystroke: "Escape" }, ctx.cx);
  root = render();
  expect([view.answerFlowSpeedMenuOpen, view.answerFlowSpeedTriggerFocus.is_focused()]).toEqual([
    false,
    true,
  ]);

  expect([view.answerFlow?.current, view.draft?.choice]).toEqual([0, "Coordinate backlog"]);
});

test("each named speed uses one captured duration for rendering and completion", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);

  for (const [index, speed] of ANSWER_FLOW_SPEED_OPTIONS.entries()) {
    setSpeedMenuOpen(root, true, ctx.cx);
    root = render();
    get(root, `answer-flow-speed-option-${speed.id}`).click!({}, ctx.cx);
    root = render();
    expect([view.answerFlowSpeed, text(get(root, "answer-flow-speed-trigger"))]).toEqual([
      index,
      `Speed: ${speed.name}`,
    ]);

    const targetId = view.answerFlow?.current === 0 ? "i2" : "i1";
    get(root, `answer-flow-card-${targetId}`).click!({}, ctx.cx);
    root = render();
    const duration = ANSWER_CAROUSEL.transitionDuration * speed.durationFactor;
    expect([
      view.answerFlowMotion?.duration,
      ctx.timers.at(-1)?.ms,
      get(root, "answer-flow-card-i1").styles.transition,
    ]).toEqual([duration, duration, ["opacity", { duration, easing: "ease-in-out" }]]);
    ctx.tick(duration);
    root = render();
    expect(view.answerFlowMotion).toBe(undefined);
  }
});

test("the answer flow header offers Speed only: the Layout comparison is gone", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withManyAsks(2, "fits the choice")));
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  const root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 300 },
    { id: "i2", expandedHeight: 300 },
  ]);
  expect(ids(root, "answer-flow-layout")).toEqual([]);
  expect(ids(root, "answer-flow-speed-trigger")).toEqual(["answer-flow-speed-trigger"]);
  expect(text(get(root, "answer-flow-speed-trigger"))).toBe("Speed: Normal");
  expect(text(get(root, "answer-flow-ask-i1-rec-reason"))).toBe("Why recommended fits the choice");
  expect(ids(root, "answer-flow-ask-i1-question-block")).toEqual([
    "answer-flow-ask-i1-question-block",
  ]);
  expect(ids(root, "answer-flow-ask-i1-options-")).toEqual([]);
});

test("answer-flow questions rule their choices off without a bottom action bar", async () => {
  focusDomain("alpha");
  const backlog = withManyAsks(2, "fits the choice");
  host.files.set(
    DOC,
    JSON.stringify({
      ...backlog,
      items: backlog.items.map((item) =>
        item.id === "i1" && item.ask !== null
          ? {
              ...item,
              ask: { ...item.ask, optionDetails: ["Yes detail", "No detail"] },
              asks: item.asks?.map((ask) => ({
                ...ask,
                optionDetails: ["Yes detail", "No detail"],
              })),
            }
          : item,
      ),
    }),
  );
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(
    render(),
    ctx.cx,
    render,
    [
      { id: "i1", expandedHeight: 248 },
      { id: "i2", expandedHeight: 176 },
    ],
    600,
    280,
  );
  get(root, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  root = render();

  const queue = get(root, "answer-flow-queue-page");
  const selected = get(root, "answer-flow-ask-i1-option-1");
  const unselected = get(root, "answer-flow-ask-i1-option-0");
  expect(view.draft?.choice).toBe("No");
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 2");
  const questionBlock = get(root, "answer-flow-ask-i1-question-block");
  expect(questionBlock.styles.bg).toBe("#292929");
  expect(questionBlock.children.map((child) => (child as Node).styles.id)).toEqual([
    "answer-flow-ask-i1-question",
  ]);
  expect(ids(questionBlock, "answer-flow-ask-i1-context")).toEqual([]);
  expect(ids(questionBlock, "answer-flow-ask-i1-rec-reason")).toEqual([]);
  expect(selected.styles).toMatchObject({
    w_full: true,
    min_w_0: true,
    px: ANSWER_FLOW_OUTLINE.paddingX,
    py: ANSWER_FLOW_OUTLINE.paddingY,
    bg: "#2563eb",
    border_t: 1,
    border_color: "#525252",
    text_color: "#f5f5f5",
    font_semibold: true,
  });
  expect(outlineStyles(selected)).toEqual([]);
  expect(selected.hoverStyles.bg).toBe("#2563eb");
  expect(unselected.styles).toMatchObject({
    w_full: true,
    min_w_0: true,
    px: ANSWER_FLOW_OUTLINE.paddingX,
    py: ANSWER_FLOW_OUTLINE.paddingY,
    bg: "#171717",
    border_t: 1,
    border_color: "#525252",
  });
  expect(outlineStyles(unselected)).toEqual([]);
  expect(unselected.hoverStyles.bg).toBe("#404040");
  expect(get(root, "answer-flow-ask-i1-option-1-selection-marker").styles).toMatchObject({
    asset: HERDR_ICONS.circleCheck,
    text_color: "#f5f5f5",
  });
  expect(get(root, "answer-flow-ask-i1-option-0-selection-marker").styles.asset).toBe(undefined);
  expect(text(unselected)).toContain("Recommended");
  expect(get(root, "answer-flow-card-i1").styles.w).toBe(252);
  expect(text(get(root, "answer-flow-ask-i1-rec-reason"))).toBe("Why recommended fits the choice");
  expect(get(root, "answer-flow-ask-i1-rec-reason").styles.bg).toBe("#292929");
  expect(ids(get(root, "answer-flow-ask-i1-rec-reason"), "answer-flow-ask-i1-detail-")).toEqual([]);
  expect(get(root, "answer-flow-ask-i1-content-1").styles.min_w_0).toBe(true);
  expect(text(get(root, "answer-flow-ask-i1-detail-1"))).toBe("No detail");
  expect(text(get(root, "answer-flow-speed-trigger"))).toBe("Speed: Normal");
  expect(queue.children.map((child) => (child as Node).styles.id)).toEqual([
    "answer-flow-header-alpha",
    "answer-flow-carousel",
  ]);
  expect(ids(root, "answer-flow-treatment-")).toEqual([]);
  expect(ids(root, "answer-flow-footer")).toEqual([]);
  expect(ids(root, "answer-flow-back")).toEqual([]);
  expect(ids(root, "answer-flow-skip")).toEqual([]);
});

test("measured viewport resizing reveals more cards without unmounting the queue", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withManyAsks(8)));
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  const questionIds = Array.from({ length: 8 }, (_, index) => `i${index + 1}`);
  let root = measureFlow(
    render(),
    ctx.cx,
    render,
    questionIds.map((id) => ({ id, expandedHeight: 300 })),
    360,
  );
  const cardIds = [...questionIds.map((id) => `answer-flow-card-${id}`), "answer-flow-card-done"];
  const shortVisible = ids(root, "answer-flow-card-")
    .filter((id) => !id.includes("-content-"))
    .filter((id) => get(root, id).styles.opacity > 0);

  reportSize(root, "answer-flow-track", ctx.cx, 960);
  root = render();
  const mountedCards = ids(root, "answer-flow-card-").filter((id) => !id.includes("-content-"));
  const tallVisible = mountedCards.filter((id) => get(root, id).styles.opacity > 0);

  expect(mountedCards).toEqual(cardIds);
  expect(shortVisible).toEqual(["answer-flow-card-i1", "answer-flow-card-i2"]);
  expect(tallVisible.length).toBeGreaterThan(shortVisible.length);
  expect(get(root, "answer-flow-card-i1").styles.top + 300 / 2).toBe(480);
});

test("the done summary follows adjacent cards without reserving footer space", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withManyAsks(2)));
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);
  get(root, "answer-flow-card-i2").click!({}, ctx.cx);
  ctx.tick(600);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 2");

  const sourceLast = get(root, "answer-flow-card-i2").styles;
  const sourceSummary = get(root, "answer-flow-card-done").styles;
  get(root, "answer-flow-card-done").click!({}, ctx.cx);
  root = render();

  expect(ctx.timers.at(-1)?.ms).toBe(600);
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 2");
  expect(ids(root, "answer-flow-footer")).toEqual([]);
  expect(ids(root, "answer-flow-back")).toEqual([]);
  expect(ids(root, "answer-flow-skip")).toEqual([]);
  const targetLast = get(root, "answer-flow-card-i2").styles;
  const targetSummary = get(root, "answer-flow-card-done").styles;
  expect(targetLast).toMatchObject({ top: 158, left: 30, w: 300, h: 72, opacity: 0.58 });
  expect(targetSummary).toMatchObject({ top: 240, left: 18, w: 324, h: 120, opacity: 1 });
  expect(
    (sourceSummary.top + targetSummary.top) / 2 -
      (sourceLast.top + targetLast.top) / 2 -
      (sourceLast.h + targetLast.h) / 2,
  ).toBe(10);
  expect(get(root, "answer-flow-compact-layer-i2").styles.transition).toEqual([
    "opacity",
    { duration: 270, delay: 150, easing: "ease-out" },
  ]);
  expect(get(root, "answer-flow-expanded-layer-done").styles.transition).toEqual([
    "opacity",
    { duration: 180, delay: 420, easing: "ease-in-out" },
  ]);
  expect(get(root, "answer-flow-compact-layer-done").styles.transition).toEqual([
    "opacity",
    { duration: 480, easing: "ease-in" },
  ]);

  ctx.tick(599);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 2");
  expect(ids(root, "answer-flow-footer")).toEqual([]);
  ctx.tick(600);
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Done");
  expect(ids(root, "answer-flow-footer")).toEqual([]);
  expect(trail(root)).toBe("⌂ › alpha › Questions");
});

test("a lone answer sends at once, keeps the draft on refusal, and returns on retry", async () => {
  focusDomain("alpha");
  const backlog = withManyAsks(1);
  host.files.set(DOC, JSON.stringify(backlog));
  let refuse = true;
  useRenderer({
    herdr: {
      exec: (command: string, args: string[] = []) => {
        host.execs.push({ command, args });
        if (!args.includes("answer")) return { code: 0, stdout: "alpha\0", stderr: "" };
        if (refuse) return { code: 1, stdout: "", stderr: "refused: try again\n" };
        host.files.set(DOC, JSON.stringify(recordAnswer(backlog, "i1", "No")));
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  });
  const { ctx, view, render } = await mount();
  const invocation = {
    command: "/usr/bin/env",
    args: answerArgs("i1", "No", undefined, expectedAsk("Question 1?")),
  };
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = render();
  expect(ids(root, "answer-flow-card-")).toEqual(["answer-flow-card-i1"]);
  expect(ids(root, "answer-flow-queue-page")).toEqual([]);
  expect(ids(root, "answer-flow-carousel")).toEqual([]);
  expect(ids(root, "answer-flow-progress")).toEqual([]);
  expect(ids(root, "answer-flow-send")).toEqual([]);
  expect(text(get(root, "answer-flow-speed-trigger"))).toBe("Speed: Normal");
  expect(get(root, "answer-flow-card-i1").styles.flex_1).toBe(true);
  expect(get(root, "answer-flow-body-i1").styles.overflow_y_scroll).toBe(true);
  get(root, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  await settle();
  root = render();
  expect(host.execs.filter(({ args }) => args.includes("answer"))).toEqual([invocation]);
  expect(view.answerFlowMotion).toBe(undefined);
  expect(ids(root, "answer-flow-progress")).toEqual([]);
  expect(text(get(root, "answer-flow-ask-i1-answer-error"))).toBe("refused: try again");
  expect(ids(root, "answer-flow-footer")).toEqual([]);

  refuse = false;
  get(root, "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(host.execs.filter(({ args }) => args.includes("answer"))).toEqual([
    invocation,
    invocation,
  ]);
  expect(view.answerQueues.size).toBe(0);
  expect(view.answerFlowMotion?.action).toBe("exit");
  ctx.tick(600);
  await settle();
  root = render();
  expect(view.answerFlow).toBe(undefined);
  expect(ids(root, "screen-answer-flow")).toEqual([]);
  expect(get(root, "screen-list").styles.invisible).toBe(undefined);
  expect(trail(root)).toBe("⌂ › alpha");
  expect(view.doc.kind).toBe("loaded");
  if (view.doc.kind !== "loaded") throw new Error("domain document did not reload");
  const answeredItem = view.doc.backlog.items.find((item) => item.id === "i1");
  expect([answeredItem?.ask, answeredItem?.answered[0]?.answer]).toEqual([null, "No"]);

  const nextBacklog = add(view.doc.backlog, "Another question", {
    status: "waiting-user",
    ask: {
      question: "Which direction?",
      context: null,
      options: ["North", "South"],
      optionDetails: ["", ""],
      rec: "North",
      recReason: null,
      discuss: null,
    },
  });
  host.files.set(DOC, JSON.stringify(nextBacklog));
  view.load(ctx.cx as never, true);
  await settle();
  root = render();
  get(root, "item-i2").click!({}, ctx.cx);
  root = render();
  expect(ids(root, "answer-flow-card-")).toEqual(["answer-flow-card-i2"]);
  expect(view.answerFlow?.answered).toEqual([]);
  get(root, "answer-flow-ask-i2-answer-skip").click!({}, ctx.cx);
  expect(view.answerFlowMotion?.action).toBe("exit");
  ctx.tick(600);
  await settle();
  expect(ids(render(), "screen-answer-flow")).toEqual([]);
});

test("answers two carousel questions on the same record using their own ask IDs", async () => {
  focusDomain("alpha");
  const backlog = withManyAsks(2);
  const [first, second] = backlog.items;
  host.files.set(
    DOC,
    JSON.stringify({ ...backlog, items: [{ ...first, asks: [first!.ask, second!.ask] }] }),
  );
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  measureFlow(render(), ctx.cx, render, [
    { id: "a1", expandedHeight: 248 },
    { id: "a2", expandedHeight: 248 },
  ]);
  for (const [id, option] of [
    ["a1", 1],
    ["a2", 0],
  ] as const) {
    expect(view.selected).toEqual({ kind: "item", domain: "alpha", id: "i1" });
    get(render(), `answer-flow-ask-${id}-option-${option}`).click!({}, ctx.cx);
    get(render(), `answer-flow-ask-${id}-answer-submit`).click!({}, ctx.cx);
    ctx.tick(600);
    await settle();
  }
  expect(text(get(render(), "answer-flow-send-row"))).toBe("2 queued Send all and back");
  get(render(), "answer-flow-send").click!({}, ctx.cx);
  await settle();
  expect(host.execs.filter(({ args }) => args.includes("answer"))).toEqual([
    {
      command: "/usr/bin/env",
      args: answerArgs("i1", "No", undefined, expectedAsk("Question 1?")),
    },
    {
      command: "/usr/bin/env",
      args: answerArgs("i1", "Yes", undefined, expectedAsk("Question 2?"), "a2"),
    },
  ]);
});

const answerExecs = () => host.execs.filter(({ args }) => args.includes("answer"));

test("a failed send stops there, keeps that answer and the rest queued, and stays on the flow", async () => {
  focusDomain("alpha");
  let backlog = withManyAsks(3);
  host.files.set(DOC, JSON.stringify(backlog));
  let refuseI2 = true;
  // Records each accepted answer in the document, as the CLI does, and refuses i2 once.
  const exec = (command: string, args: string[] = []) => {
    host.execs.push({ command, args });
    if (!args.includes("answer")) return { code: 0, stdout: "alpha\0", stderr: "" };
    const [id, answer] = args.slice(-2) as [string, string];
    if (id === "i2" && refuseI2) {
      refuseI2 = false;
      return { code: 1, stdout: "", stderr: "refused: i2 has no ask to answer\n" };
    }
    backlog = recordAnswer(backlog, id, answer);
    host.files.set(DOC, JSON.stringify(backlog));
    return { code: 0, stdout: "", stderr: "" };
  };
  useRenderer({ herdr: { exec } });
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 248 },
    { id: "i3", expandedHeight: 248 },
  ]);
  for (const id of ["i1", "i2", "i3"]) {
    get(render(), `answer-flow-ask-${id}-option-1`).click!({}, ctx.cx);
    get(render(), `answer-flow-ask-${id}-answer-submit`).click!({}, ctx.cx);
    ctx.tick(600);
    await settle();
  }
  expect(answerExecs()).toEqual([]);
  expect(text(get(render(), "answer-flow-send-row"))).toBe("3 queued Send all and back");

  get(render(), "answer-flow-send").click!({}, ctx.cx);
  await settle();
  let root = render();
  expect(answerExecs()).toEqual([
    {
      command: "/usr/bin/env",
      args: answerArgs("i1", "No", undefined, expectedAsk("Question 1?")),
    },
    {
      command: "/usr/bin/env",
      args: answerArgs("i2", "No", undefined, expectedAsk("Question 2?")),
    },
  ]);
  expect(view.answerQueues.get("alpha")?.map((entry) => entry.id)).toEqual(["i2", "i3"]);
  expect(text(get(root, "answer-flow-send-error"))).toBe("refused: i2 has no ask to answer");
  expect(text(get(root, "answer-flow-send-row"))).toBe("2 queued Send all and back");
  expect(text(get(root, "answer-flow-detail-done-count"))).toBe("2 queued, 1 answered, 0 skipped.");
  expect(text(get(root, "answer-flow-detail-i1-answered"))).toBe("Answered: No");
  expect(view.answerFlowMotion).toBe(undefined);
  expect(view.answerFlow?.ids).toEqual(["i1", "i2", "i3"]);
  expect(ids(root, "screen-answer-flow")).toEqual(["screen-answer-flow"]);

  get(root, "answer-flow-send").click!({}, ctx.cx);
  await settle();
  expect(answerExecs().slice(2)).toEqual([
    {
      command: "/usr/bin/env",
      args: answerArgs("i2", "No", undefined, expectedAsk("Question 2?")),
    },
    {
      command: "/usr/bin/env",
      args: answerArgs("i3", "No", undefined, expectedAsk("Question 3?")),
    },
  ]);
  expect(view.answerQueues.size).toBe(0);
  expect(view.answerFlowMotion?.action).toBe("exit");
  ctx.tick(600);
  await settle();
  root = render();
  expect(view.answerFlow).toBe(undefined);
  expect(ids(root, "answer-flow-send-error")).toEqual([]);
  expect(trail(root)).toBe("⌂ › alpha");
});

const wheelHandlerIds = (node: Node): string[] => [
  ...(typeof node.styles.on_scroll_wheel === "function" ? [String(node.styles.id)] : []),
  ...node.children.flatMap((child) =>
    typeof child === "string" ? [] : wheelHandlerIds(child as Node),
  ),
];

test("the carousel ignores the wheel and keeps click navigation and answer auto-advance", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);
  expect(wheelHandlerIds(get(root, "screen-answer-flow"))).toEqual([]);
  expect("scrollWheel" in view.answerFlowModel()!).toBe(false);
  expect("handleAnswerFlowScrollWheel" in view).toBe(false);

  get(root, "answer-flow-card-i2").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 2");
  get(root, "answer-flow-card-i1").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 2");
  expect(wheelHandlerIds(get(root, "screen-answer-flow"))).toEqual([]);

  get(root, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  await settle();
  ctx.tick(600);
  await settle();
  root = render();
  expect(host.execs).toEqual([]);
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 2");
  expect(view.answerFlow?.current).toBe(1);
});

test("a focused card taller than the window pins to the top and scrolls its body natively", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 700 },
    { id: "i2", expandedHeight: 176 },
  ]);
  const scrollStyles = (id: string) => {
    const { flex_1, min_h_0, overflow_y_scroll } = get(root, `answer-flow-body-${id}`).styles;
    return { flex_1, min_h_0, overflow_y_scroll };
  };
  const placement = (id: string) => {
    const { top, h } = get(root, `answer-flow-card-${id}`).styles;
    return { top, h };
  };

  expect(placement("i1")).toEqual({ top: 0, h: 600 });
  expect(scrollStyles("i1")).toEqual({ flex_1: true, min_h_0: true, overflow_y_scroll: true });
  expect(scrollStyles("i2")).toEqual({
    flex_1: undefined,
    min_h_0: undefined,
    overflow_y_scroll: undefined,
  });
  expect(ids(get(root, "answer-flow-body-i1"), "answer-flow-ask-i1-answer-submit")).toEqual([
    "answer-flow-ask-i1-answer-submit",
  ]);
  expect(wheelHandlerIds(get(root, "screen-answer-flow"))).toEqual([]);

  reportSize(root, "answer-flow-track", ctx.cx, 960);
  root = render();
  expect(placement("i1")).toEqual({ top: 130, h: 700 });
  expect(scrollStyles("i1")).toEqual({
    flex_1: undefined,
    min_h_0: undefined,
    overflow_y_scroll: undefined,
  });
});

test("an intermediate flow answer advances without returning to the domain", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);
  setSpeedMenuOpen(root, true, ctx.cx);
  root = render();
  get(root, "answer-flow-speed-option-fast-5").click!({}, ctx.cx);
  root = render();
  get(root, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  await settle();
  root = render();
  expect(host.execs).toEqual([]);
  expect(view.answerQueues.get("alpha")?.map(({ id, answer }) => [id, answer])).toEqual([
    ["i1", "Backlog"],
  ]);
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 2");
  expect(text(get(root, "answer-flow-ask-i1-question"))).toBe("a1 Which title?");
  expect(get(root, "answer-flow-card-i1").styles).toMatchObject({
    h: 72,
    opacity: 0.58,
    left: 30,
    w: 300,
  });
  expect(get(root, "answer-flow-card-i2").styles).toMatchObject({
    h: 176,
    opacity: 1,
    left: 18,
    w: 324,
  });
  expect(ctx.timers.at(-1)?.ms).toBe(120);
  ctx.tick(119);
  expect(text(get(render(), "answer-flow-progress"))).toBe("Question 1 of 2");
  ctx.tick(120);
  await settle();
  root = render();
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 2 of 2");
  expect(text(get(root, "answer-flow-ask-i2-question"))).toBe("a2 Which tone?");
  expect(view.answerFlow?.current).toBe(1);
  expect(ids(root, "screen-answer-flow")).toEqual(["screen-answer-flow"]);
  expect(get(root, "screen-list").styles.invisible).toBe(true);
});

test("folds Done and Dismissed by default and toggles a group from its header", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, render } = await mount();
  const before = ctx.notified;
  let root = render();
  expect(get(root, "alpha-group-open-body").styles.h).toBe(64);
  expect(get(root, "alpha-group-done-body").styles.h).toBe(0);
  expect(get(root, "alpha-group-dismissed-body").styles.h).toBe(0);
  get(root, "group-done-toggle").click!({}, ctx.cx);
  get(root, "group-open-toggle").click!({}, ctx.cx);
  root = render();
  expect(get(root, "alpha-group-done-body").styles.h).toBe(32);
  expect(get(root, "alpha-group-open-body").styles.h).toBe(0);
  expect(ctx.notified - before).toBe(2);
});

// everyStatus plus a second parked item and an open one created before the rest.
const sortable = (): Backlog => {
  let backlog = add(everyStatus(), "Plan more", { status: "parked" });
  backlog = add(backlog, "Old open", { createdAt: "2026-01-01T00:00:00.000Z" });
  return backlog;
};

test("lists every Items group newest first, ties by id number, behind a header order button", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(sortable()));
  const { render } = await mount();
  const root = render();
  expect(ids(get(root, "items"), "item-")).toEqual([
    "item-i2",
    "item-i3",
    "item-i5",
    "item-i4",
    "item-i10",
    "item-i9",
    "item-i6",
    "item-i7",
    "item-i8",
  ]);
  expect(ids(get(root, "items-header"), "items-")).toEqual(["items-header", "items-order"]);
  expect([text(get(root, "items-order")), get(root, "items-order").styles.tooltip]).toEqual([
    "↓",
    "Newest first",
  ]);
});

test("the Items order button flips every group to oldest first and back", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(sortable()));
  const { ctx, render } = await mount();
  const before = ctx.notified;
  get(render(), "items-order").click!({}, ctx.cx);
  let root = render();
  expect(ids(get(root, "items"), "item-")).toEqual([
    "item-i2",
    "item-i3",
    "item-i10",
    "item-i4",
    "item-i5",
    "item-i6",
    "item-i9",
    "item-i7",
    "item-i8",
  ]);
  expect([text(get(root, "items-order")), get(root, "items-order").styles.tooltip]).toEqual([
    "↑",
    "Oldest first",
  ]);
  get(root, "items-order").click!({}, ctx.cx);
  root = render();
  expect(ids(get(root, "items"), "item-").slice(2, 5)).toEqual(["item-i5", "item-i4", "item-i10"]);
  expect(ctx.notified - before).toBe(2);
});

test("tones each group header by its status with the fixture's colors", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(recordAnswer(everyStatus(), "i1", "Coordinate backlog")));
  const { render } = await mount();
  const root = render();
  const tone = (status: string) =>
    (get(root, `group-${status}-toggle`).nodes[0] as { styles: Record<string, unknown> }).styles
      .text_color;
  expect(
    ["waiting-user", "building", "delegated", "open", "parked", "done", "dismissed"].map(tone),
  ).toEqual(["#ef4444", "#3b82f6", "#a855f7", "#737373", "#a3a3a3", "#22c55e", "#ef4444"]);
  const title = (id: string) =>
    (get(root, id).nodes[1] as { styles: Record<string, unknown> }).styles.text_color;
  expect([title("item-i7"), title("item-i8")]).toEqual(["#f5f5f5", "#737373"]);
});

test("groups an in-review item after Delegated, toned ansi5", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(add(everyStatus(), "Await review", { status: "in-review" })));
  const { render } = await mount();
  const root = render();
  expect(ids(root, "group-").filter((id) => !id.endsWith("-toggle"))).toEqual([
    "group-building",
    "group-delegated",
    "group-in-review",
    "group-open",
    "group-parked",
    "group-done",
    "group-dismissed",
  ]);
  const toggle = get(root, "group-in-review-toggle");
  expect(text(toggle)).toBe("In review 1");
  expect((toggle.nodes[0] as { styles: Record<string, unknown> }).styles.text_color).toBe(
    "#f97316",
  );
});

test("refreshes a same-size replacement when the watch reports the document path", async () => {
  focusDomain("alpha");
  const oldBacklog = { ...emptyBacklog("alpha", null), focus: "Old focus" };
  const newBacklog = { ...oldBacklog, focus: "New focus" };
  const oldText = JSON.stringify(oldBacklog);
  const newText = JSON.stringify(newBacklog);
  expect(newText).toHaveLength(oldText.length);
  host.files.set(DOC, oldText);
  const { render } = await mount();
  expect(host.watches.map((watch) => watch.path)).toEqual([
    `${STATE}/backlogs`,
    `${STATE}/ended`,
    `${STATE}/capacity`,
    `${STATE}/watch`,
    `${STATE}/wiki/alpha`,
  ]);
  host.files.set(DOC, newText);
  backlogWatch()!.fire([DOC]);
  await settle();
  expect(text(get(render(), "focus"))).toBe("New focus");
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(2);
  expect(host.watches.map((watch) => watch.path)).toEqual([
    `${STATE}/backlogs`,
    `${STATE}/ended`,
    `${STATE}/capacity`,
    `${STATE}/watch`,
    `${STATE}/wiki/alpha`,
    `${STATE}/backlogs`,
  ]);
});

test("refreshes other-domain attention from watch events without changing the selected document", async () => {
  focusDomain("alpha");
  const betaPath = `${STATE}/backlogs/beta.json`;
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(betaPath, JSON.stringify({ ...emptyBacklog("beta", null), focus: "Old beta" }));
  const { ctx, render } = await mount();
  const archive = `${STATE}/backlogs/alpha.archive.jsonl`;
  backlogWatch()!.fire([archive]);
  await settle();
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(1);
  expect(host.watches).toHaveLength(6);

  host.files.set(betaPath, JSON.stringify({ ...emptyBacklog("beta", null), focus: "New beta" }));
  backlogWatch()!.fire([betaPath]);
  await settle();
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(1);
  expect(host.reads.filter((path) => path === betaPath)).toHaveLength(1);

  focusDomain("beta");
  ctx.tick(1_000);
  await settle();
  expect(text(get(render(), "focus"))).toBe("New beta");
  expect(host.reads.filter((path) => path === betaPath)).toHaveLength(1);
});

test("rereads the document on the slow timer and rearms a reclaimed watch", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, render } = await mount();
  expect(watchReads).toHaveLength(1);
  backlogWatch()!.fire([]);
  await settle();
  expect(host.watches).toHaveLength(5);
  host.files.set(DOC, JSON.stringify({ ...everyStatus(), focus: "Timer change" }));
  const beforeSnapshot = watchReads.length;
  ctx.tick(5 * 60_000);
  await settle();
  expect(watchReads.length - beforeSnapshot).toBe(1);
  expect(text(get(render(), "focus"))).toBe("Timer change");
  expect(host.watches).toHaveLength(6);
});

test("coalesces concurrent identical snapshot reads into one CLI launch", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view } = await mount();
  const before = watchReads.length;
  const cx = ctx.cx as never;
  view.fileFallbackAt = 0;
  for (let index = 0; index < 16; index += 1) view.loadPanelSnapshot(STATE, "alpha", cx);
  await settle();
  expect(watchReads.length - before).toBe(1);
});

test("files-backed domain panel launches no periodic CLI reads during an idle minute", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx } = await mount();
  const before = watchReads.length;
  ctx.tick(30_000);
  await settle();
  ctx.tick(30_000);
  await settle();
  expect(watchReads.length - before).toBe(0);
  ctx.tick(5 * 60_000);
  await settle();
  expect(watchReads.length - before).toBe(1);
});

test("files-backed panel refreshes queue, outbox and attention from state watches", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(
    `${STATE}/capacity/alpha.json`,
    JSON.stringify({ version: 1, nextOrder: 1, entries: [] }),
  );
  host.files.set(`${STATE}/watch/alpha.json`, JSON.stringify({ outbox: [], unreachable: [] }));
  const { ctx, view } = await mount();
  expect(watchReads.filter((args) => args.includes("snapshot"))).toHaveLength(1);
  const beforeBurst = watchReads.length;

  host.files.set(
    `${STATE}/capacity/alpha.json`,
    JSON.stringify({
      version: 1,
      nextOrder: 2,
      entries: [{ item: "i1", machine: "machine-a", order: 1 }],
    }),
  );
  host.files.set(
    `${STATE}/watch/alpha.json`,
    JSON.stringify({
      unreachable: ["machine-down"],
      outbox: [{ id: "e1", kind: "legacy", attrs: {}, fields: {}, text: "queued event" }],
    }),
  );
  for (let index = 0; index < 8; index += 1) {
    latestWatch(`${STATE}/capacity`)?.fire([`${STATE}/capacity/alpha.json`]);
    latestWatch(`${STATE}/watch`)?.fire([`${STATE}/watch/alpha.json`]);
  }
  await settle();

  expect(watchReads.length).toBe(beforeBurst);
  expect(view.queues.get("alpha")).toEqual([
    { item: "i1", machine: "machine-a", order: 1, position: 1 },
  ]);
  expect(view.outboxes.get("alpha")).toEqual([
    { id: "e1", kind: "legacy", attrs: {}, fields: {}, text: "queued event" },
  ]);
  host.terminals = [
    {
      address: "t1",
      state: "live",
      labels: { "fleet.domain": "alpha", "fleet.role": "coordinator" },
    },
    {
      address: "t-idle",
      state: "live",
      status: "idle",
      labels: { "fleet.domain": "alpha", "fleet.role": "delegate" },
    },
  ];
  ctx.tick(30_000);
  await settle();
  expect(view.currentAttention().counts).toEqual({
    asks: 0,
    delegates: 1,
    queued: 1,
    unreachable: 1,
  });
  expect(watchReads.filter((args) => args.includes("snapshot"))).toHaveLength(1);
  ctx.tick(30_000);
  await settle();
  expect(watchReads.filter((args) => args.includes("snapshot"))).toHaveLength(1);
});

test("the slow timer checks file text but reuses parsed state when it is unchanged", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view } = await mount();
  const previous = view.doc;
  ctx.tick(5 * 60_000);
  await settle();
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(2);
  expect(view.doc).toBe(previous);
});

test("follows focus to another domain's document", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(
    `${STATE}/backlogs/beta.json`,
    JSON.stringify({ ...emptyBacklog("beta", null), focus: "Beta focus" }),
  );
  const { ctx, render } = await mount();
  focusDomain("beta");
  expect(text(get(render(), "loading"))).toBe("Loading… Reading beta's backlog.");
  ctx.tick(1_000);
  await settle();
  const root = render();
  expect(trail(root)).toBe("⌂ › beta");
  expect(text(get(root, "toolbar"))).toBe("Backlog beta");
  expect(text(get(root, "focus"))).toBe("Beta focus");
  expect(text(get(root, "items-empty"))).toBe("No items");
});

test("reuses a cached domain on focus return until the timer catches an unseen change", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(
    `${STATE}/backlogs/beta.json`,
    JSON.stringify({ ...emptyBacklog("beta", null), focus: "Beta focus" }),
  );
  const { ctx, render } = await mount();
  focusDomain("beta");
  ctx.tick(1_000);
  await settle();
  expect(text(get(render(), "focus"))).toBe("Beta focus");
  host.files.set(DOC, JSON.stringify({ ...everyStatus(), focus: "Fresh alpha focus" }));
  focusDomain("alpha");
  expect(text(get(render(), "focus"))).toBe("Ship the panel tracer");
  ctx.tick(1_000);
  await settle();
  expect(text(get(render(), "focus"))).toBe("Ship the panel tracer");
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(1);
  ctx.tick(5 * 60_000);
  await settle();
  expect(text(get(render(), "focus"))).toBe("Fresh alpha focus");
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(2);
});

test("a failed watched reread replaces the domain's last read", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { render } = await mount();
  host.files.set(DOC, JSON.stringify({ ...everyStatus(), items: "none" }));
  backlogWatch()!.fire([DOC]);
  await settle();
  expect(text(get(render(), "invalid"))).toBe("alpha's backlog is invalid items must be a list");
});

test("keeps its domain while a pane with no terminal, such as the panel, has focus", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { render } = await mount();
  host.focused = { space: "s1", tab: "tab1", pane: "p2", terminal: null };
  expect(trail(render())).toBe("⌂ › alpha");
});

test("reads the state folder from the coordinate config", async () => {
  focusDomain("alpha");
  host.files.set(
    "/Users/test/.config/coordinate/config.json",
    JSON.stringify({ state_dir: "~/state" }),
  );
  host.files.set("/Users/test/state/backlogs/alpha.json", JSON.stringify(everyStatus()));
  const { render } = await mount();
  expect(text(get(render(), "focus"))).toBe("Ship the panel tracer");
  expect(host.watches.map((watch) => watch.path)).toEqual([
    "/Users/test/state/backlogs",
    "/Users/test/state/ended",
    "/Users/test/state/capacity",
    "/Users/test/state/watch",
    "/Users/test/state/wiki/alpha",
  ]);
});

// Model topology is separate from core terminals, including hidden terminals.
const topology = {
  spaces: [] as { id: string; tabs: { id: string }[] }[],
  panes: [] as { tab: string; terminal: string | null }[],
};

const useTopology = () => {
  useRenderer({
    herdr: { exec: watchAwareExec, spaces: () => topology.spaces, panes: () => topology.panes },
  });
};

test("startup infers a domain across tabs and retains it through topology changes", async () => {
  topology.spaces = [{ id: "s1", tabs: [{ id: "tab1" }, { id: "tab2" }] }];
  topology.panes = [
    { tab: "tab1", terminal: "plain" },
    { tab: "tab2", terminal: "worker" },
  ];
  host.focused = { space: "s1", tab: "tab1", pane: "p1", terminal: "plain" };
  host.terminals = [
    { address: "plain", labels: {} },
    { address: "worker", labels: { "fleet.domain": "alpha", "fleet.role": "delegate" } },
  ];
  host.files.set(DOC, JSON.stringify(everyStatus()));
  useTopology();
  const { ctx, render, view } = await mount();
  expect(trail(render())).toBe("⌂ › alpha");
  openDetail(view, "i1", ctx.cx);
  topology.panes.push({ tab: "tab2", terminal: "other" });
  host.terminals.push({ address: "other", labels: { "fleet.domain": "beta" } });
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha › i1");
  host.terminals = [];
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha › i1");
});

test.each(["recover", "listing", "picked"])("delayed topology respects %s", async (choice) => {
  topology.spaces = [{ id: "s1", tabs: [{ id: "tab1" }] }];
  topology.panes = [
    { tab: "tab1", terminal: "plain" },
    { tab: "tab1", terminal: "worker" },
  ];
  host.focused = { space: "s1", tab: "tab1", pane: "p1", terminal: "plain" };
  host.terminals = [{ address: "plain", labels: {} }];
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  useTopology();
  const { ctx, render } = await mount();
  expect(trail(render())).toBe("⌂");
  if (choice !== "recover") {
    press(render(), "domain-beta", ctx.cx);
    await settle();
    if (choice === "listing") press(render(), "crumb-home", ctx.cx);
  }
  await settle();
  host.terminals.push({ address: "worker", labels: { "fleet.domain": "alpha" } });
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe(
    choice === "recover" ? "⌂ › alpha" : choice === "picked" ? "⌂ › beta" : "⌂",
  );
  host.focused = { space: "s1", tab: "tab1", pane: "p2", terminal: "worker" };
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha");
});

test.each([
  ["zero", []],
  ["ambiguous", ["alpha", "beta"]],
  ["deduplicated", ["alpha", "alpha"]],
])("space membership %s selects the expected startup view", async (_name, domains) => {
  topology.spaces = [{ id: "s1", tabs: [{ id: "tab1" }, { id: "tab2" }] }];
  topology.panes = [
    { tab: "tab1", terminal: "plain" },
    ...domains.map((_, i) => ({ tab: "tab2", terminal: `worker${i}` })),
  ];
  host.focused = { space: "s1", tab: "tab1", pane: "p1", terminal: "plain" };
  host.terminals = [
    { address: "plain", labels: {} },
    ...domains.map((domain, i) => ({ address: `worker${i}`, labels: { "fleet.domain": domain } })),
  ];
  host.files.set(DOC, JSON.stringify(everyStatus()));
  useTopology();
  const { render } = await mount();
  expect(trail(render())).toBe(
    domains.length === 2 && domains[0] === domains[1] ? "⌂ › alpha" : "⌂",
  );
});

test("space change infers after reset while focused label wins over ambiguity", async () => {
  const { ctx, render } = await mountTwoDomains();
  topology.spaces = [{ id: "s2", tabs: [{ id: "t2" }, { id: "t3" }] }];
  topology.panes = [
    { tab: "t2", terminal: "plain" },
    { tab: "t3", terminal: "worker" },
  ];
  host.terminals = [
    { address: "plain", labels: {} },
    { address: "worker", labels: { "fleet.domain": "beta" } },
  ];
  host.focused = { space: "s2", tab: "t2", pane: "p1", terminal: "plain" };
  useTopology();
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › beta");
  host.terminals.push({ address: "other", labels: { "fleet.domain": "alpha" } });
  topology.panes.push({ tab: "t3", terminal: "other" });
  host.focused = { space: "s2", tab: "t3", pane: "p2", terminal: "other" };
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha");
});

// Focus a terminal in a space and tab, labelled with a domain or not at all.
const focusAt = (space: string, tab: string, domain?: string) => {
  const address = `${space}-${tab}-${domain ?? "plain"}`;
  const labels =
    domain === undefined ? {} : { "fleet.role": "coordinator", "fleet.domain": domain };
  host.terminals = [{ address, state: "live", labels }];
  host.focused = { space, tab, pane: "p1", terminal: address };
};

const mountTwoDomains = async () => {
  focusAt("s1", "tab1", "alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const mounted = await mount();
  const follow = async () => {
    mounted.ctx.tick(1_000);
    await settle();
    return mounted.render();
  };
  return { ...mounted, follow };
};

test.each([
  ["an unlabeled terminal in the same tab", () => focusAt("s1", "tab1")],
  ["an unlabeled terminal in another tab", () => focusAt("s1", "tab2")],
  [
    "a pane with no terminal in another tab",
    () => (host.focused = { space: "s1", tab: "tab2", pane: "p2", terminal: null }),
  ],
  ["a terminal Herdr does not list yet", () => (host.terminals = [])],
  ["unknown focus", () => (host.focused = null)],
])("keeps the open item through %s", async (_name, move) => {
  const { ctx, view, render, follow } = await mountTwoDomains();
  openDetail(view, "i1", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › i1");
  move();
  const root = await follow();
  expect([trail(root), ids(root, "screen-item")]).toEqual(["⌂ › alpha › i1", ["screen-item"]]);
});

test("keeps the answer flow through an unlabeled terminal, until another space", async () => {
  const { ctx, render, follow } = await mountTwoDomains();
  press(render(), "item-i1", ctx.cx);
  await settle();
  focusAt("s1", "tab2");
  expect(trail(await follow())).toBe("⌂ › alpha › Questions");
  focusAt("s2", "tab1", "alpha");
  expect(trail(await follow())).toBe("⌂ › alpha");
});

test("another space without a domain shows the listing, and stays there on return", async () => {
  const { follow } = await mountTwoDomains();
  focusAt("s2", "tab1");
  expect(ids(await follow(), "domain-")).toEqual(["domain-alpha", "domain-beta"]);
  focusAt("s1", "tab1");
  expect(ids(await follow(), "domain-")).toEqual(["domain-alpha", "domain-beta"]);
});

test("another space with a domain shows that domain's page, even the same domain", async () => {
  const { ctx, render, follow } = await mountTwoDomains();
  press(render(), "item-i1", ctx.cx);
  await settle();
  focusAt("s2", "tab1", "alpha");
  expect(trail(await follow())).toBe("⌂ › alpha");
  focusAt("s3", "tab1", "beta");
  expect(trail(await follow())).toBe("⌂ › beta");
});

test("a domain opened by hand lasts until focus moves to another space", async () => {
  const { ctx, render, follow } = await mountTwoDomains();
  press(render(), "crumb-home", ctx.cx);
  await settle();
  focusAt("s1", "tab2");
  expect(ids(await follow(), "domain-")).toEqual(["domain-alpha", "domain-beta"]);
  press(render(), "domain-beta", ctx.cx);
  await settle();
  focusAt("s1", "tab1");
  expect(trail(await follow())).toBe("⌂ › beta");
  focusAt("s2", "tab1", "alpha");
  expect(trail(await follow())).toBe("⌂ › alpha");
});

test("the first space seen after startup without focus resets nothing", async () => {
  host.focused = null;
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, render } = await mount();
  press(render(), "domain-alpha", ctx.cx);
  await settle();
  focusAt("s1", "tab1");
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha");
});

test.each([
  ["another domain", "domain-beta"],
  ["the listing", undefined],
])("refocusing alpha after an unlabeled terminal replaces %s opened by hand", async (_n, row) => {
  const { ctx, render, follow } = await mountTwoDomains();
  focusAt("s1", "tab2");
  await follow();
  press(render(), "crumb-home", ctx.cx);
  await settle();
  if (row !== undefined) press(render(), row, ctx.cx);
  await settle();
  const picked = trail(render());
  expect(picked).toBe(row === undefined ? "⌂" : "⌂ › beta");
  expect(trail(await follow())).toBe(picked);
  focusAt("s1", "tab1", "alpha");
  expect(trail(await follow())).toBe("⌂ › alpha");
});

test("returning to alpha from an unlabeled terminal keeps alpha's open item", async () => {
  const { ctx, view, follow } = await mountTwoDomains();
  openDetail(view, "i1", ctx.cx);
  focusAt("s1", "tab2");
  await follow();
  focusAt("s1", "tab1", "alpha");
  expect(trail(await follow())).toBe("⌂ › alpha › i1");
});

test.each([
  ["item detail", true],
  ["answer flow", false],
])("moving between alpha spaces notifies after dropping the %s", async (_name, detail) => {
  focusDomain("alpha");
  host.terminals = [...host.terminals, { ...(host.terminals[0] as object), address: "t2" }];
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view, render } = await mount();
  if (detail) openDetail(view, "i1", ctx.cx);
  else press(render(), "item-i1", ctx.cx);
  await settle();
  ctx.tick(1_000);
  await settle();
  const before = ctx.notified;
  host.focused = { space: "s2", tab: "tab1", pane: "p1", terminal: "t2" };
  ctx.tick(1_000);
  await settle();
  expect([ctx.notified - before, trail(render())]).toEqual([1, "⌂ › alpha"]);
});

// A focused terminal with no fleet.domain label.
const focusPlain = () => {
  host.terminals = [{ address: "t9", state: "live", labels: {} }];
  host.focused = { space: "s1", tab: "tab1", pane: "p1", terminal: "t9" };
};

// Focus moves to the panel's own pane, as a click on it does.
const focusPanel = () => {
  host.focused = { space: "s1", tab: "tab1", pane: "p2", terminal: null };
};

const addIssue = (backlog: Backlog, title: string): Backlog => {
  const added = addFinding(backlog, {
    kind: "issue",
    title,
    detail: undefined,
    path: undefined,
    from: undefined,
    source: undefined,
    now: undefined,
  });
  if (!added.ok) throw new Error(added.reason);
  return added.backlog;
};

// beta: one open item and two findings, f3 closed as acted on.
const betaBacklog = (): Backlog => {
  let backlog = add({ ...emptyBacklog("beta", null), focus: "Beta focus" }, "Beta work");
  backlog = addIssue(addIssue(backlog, "Flaky test"), "Stale docs");
  const closed = closeFinding(backlog, { id: "f3", outcome: "fixed", dismissed: false, now: NOW });
  if (!closed.ok) throw new Error(closed.reason);
  return closed.backlog;
};

test("lists every domain with only its nonzero waiting, delegated and open counts", async () => {
  focusPlain();
  const alpha = everyStatus();
  host.files.set(DOC, JSON.stringify(alpha));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const { render } = await mount();
  const root = render();
  expect(host.execs).toEqual([
    { command: "sh", args: ["-c", LIST_SCRIPT, "coordinate-panel", `${STATE}/backlogs`] },
  ]);
  expect(ids(root, "domain-")).toEqual(["domain-alpha", "domain-beta"]);
  expect(domainDetails(root, "alpha")).toBe("alpha 1 waiting 1 delegated 2 open");
  expect(domainDetails(root, "beta")).toBe("beta 1 open");
});

test("refreshes the changed domain summary while the listing is shown", async () => {
  focusPlain();
  const betaPath = `${STATE}/backlogs/beta.json`;
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(betaPath, JSON.stringify(betaBacklog()));
  const { render } = await mount();
  expect(domainDetails(render(), "beta")).toBe("beta 1 open");
  host.files.set(betaPath, JSON.stringify(add(betaBacklog(), "Another beta item")));
  backlogWatch()!.fire([betaPath]);
  await settle();
  expect(domainDetails(render(), "beta")).toBe("beta 2 open");
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(1);
  expect(host.reads.filter((path) => path === betaPath)).toHaveLength(2);
});

test("refreshes every listed summary when the watcher reports the folder root", async () => {
  focusPlain();
  const betaPath = `${STATE}/backlogs/beta.json`;
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(betaPath, JSON.stringify(emptyBacklog("beta", null)));
  const { render } = await mount();
  host.files.set(DOC, JSON.stringify(add(emptyBacklog("alpha", null), "Alpha work")));
  host.files.set(
    betaPath,
    JSON.stringify(add(add(emptyBacklog("beta", null), "Beta one"), "Beta two")),
  );
  backlogWatch()!.fire([`${STATE}/backlogs`]);
  await settle();
  expect(domainDetails(render(), "alpha")).toBe("alpha 1 open");
  expect(domainDetails(render(), "beta")).toBe("beta 2 open");
  expect(host.reads.filter((path) => path === DOC)).toHaveLength(2);
  expect(host.reads.filter((path) => path === betaPath)).toHaveLength(2);
});

test("hides count notes when a domain has no counts", async () => {
  focusPlain();
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(emptyBacklog("beta", null)));
  const { render } = await mount();
  const root = render();
  expect(domainDetails(root, "alpha")).toBe("alpha");
  expect(domainDetails(root, "beta")).toBe("beta");
});

test("counts each referenced live delegate once and ignores unmatched terminals", async () => {
  focusPlain();
  const alpha = everyStatus();
  const ref = alpha.items.find((item) => item.id === "i3")?.delegates[0];
  if (ref === undefined) throw new Error("Expected alpha to have a delegate ref");
  host.files.set(
    DOC,
    JSON.stringify(
      add(alpha, "Another delegated item", {
        status: "delegated",
        delegates: [ref],
      }),
    ),
  );
  host.files.set(
    `${STATE}/backlogs/beta.json`,
    JSON.stringify(
      add(emptyBacklog("beta", null), "Beta work", {
        status: "delegated",
        delegates: [
          {
            name: "impl",
            session: "s-beta",
            branch: null,
            worktree: null,
            brief: "/b.md",
            report: "/r.md",
          },
        ],
      }),
    ),
  );
  host.terminals.push(
    { address: "t2", state: "live", labels: { "fleet.session": "s-1" } },
    {
      address: "t3",
      state: "live",
      labels: { "fleet.session": "s-unrelated" },
    },
  );
  const { render } = await mount();
  const root = render();
  expect(domainDetails(root, "alpha")).toBe("alpha 1 agents 1 waiting 2 delegated 2 open");
  expect(domainDetails(root, "beta")).toBe("beta 1 delegated");
});

test("lists only names the CLI could have written, sorted, whatever order the folder gives", async () => {
  focusPlain();
  for (const name of ["beta", "my domain", "Upper", "alpha", ".hidden"])
    host.files.set(`${STATE}/backlogs/${name}.json`, JSON.stringify(betaBacklog()));
  const { render } = await mount();
  expect(ids(render(), "domain-")).toEqual(["domain-alpha", "domain-beta"]);
});

test("opens a domain from the listing and the home crumb returns to it", async () => {
  focusPlain();
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const { ctx, render } = await mount();
  let root = render();
  expect(trail(root)).toBe("⌂");
  const home = get(root, "crumb-home");
  expect(home.styles).toMatchObject({
    tooltip: "All domains",
    accessibility_label: "All domains",
  });
  expect(home.children[0]).toMatchObject({
    kind: "svg",
    styles: { asset: "mods/coordinate-panel/house.svg" },
  });
  expect(home.click).toBe(undefined);
  focusPanel();
  get(root, "domain-beta").click!({}, ctx.cx);
  await settle();
  ctx.tick(1_000);
  await settle();
  root = render();
  expect(trail(root)).toBe("⌂ › beta");
  expect(text(get(root, "focus"))).toBe("Beta focus");
  expect(get(root, "crumb-home").click).toBeDefined();
  press(root, "crumb-home", ctx.cx);
  await settle();
  ctx.tick(1_000);
  await settle();
  root = render();
  expect(ids(root, "domain-")).toEqual(["domain-alpha", "domain-beta"]);
  expect(trail(root)).toBe("⌂");
  expect(get(root, "crumb-home").click).toBe(undefined);
  const toolbar = get(root, "toolbar");
  expect(toolbar.children).toHaveLength(3);
  expect(toolbar.children.map((child) => text(child))).toEqual(["Backlog", "", ""]);
});

test("the home crumb lists every domain while focus names one, until focus moves", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  host.files.set(`${STATE}/backlogs/gamma.json`, JSON.stringify(betaBacklog()));
  const { ctx, render } = await mount();
  press(render(), "crumb-home", ctx.cx);
  await settle();
  ctx.tick(1_000);
  await settle();
  expect(ids(render(), "domain-")).toEqual(["domain-alpha", "domain-beta", "domain-gamma"]);
  get(render(), "domain-beta").click!({}, ctx.cx);
  await settle();
  ctx.tick(1_000);
  await settle();
  expect([trail(render()), text(get(render(), "focus"))]).toEqual(["⌂ › beta", "Beta focus"]);
  host.terminals = [
    {
      address: "t9",
      state: "live",
      labels: { "fleet.role": "coordinator", "fleet.domain": "gamma" },
    },
  ];
  host.focused = { space: "s1", tab: "tab1", pane: "p9", terminal: "t9" };
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › gamma");
});

test("a focused domain terminal wins over a domain opened from the listing", async () => {
  focusPlain();
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const { ctx, render } = await mount();
  focusPanel();
  get(render(), "domain-beta").click!({}, ctx.cx);
  await settle();
  focusDomain("alpha");
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha");
  focusPlain();
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha");
});

test("the home and domain crumbs return from an item to the listing and domain", async () => {
  focusPlain();
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view, render } = await mount();
  focusPanel();
  get(render(), "domain-alpha").click!({}, ctx.cx);
  await settle();
  openDetail(view, "i1", ctx.cx);
  expect(ids(render(), "screen-item")).toEqual(["screen-item"]);
  expect(trail(render())).toBe("⌂ › alpha › i1");
  press(render(), "crumb-domain-alpha", ctx.cx);
  await settle();
  let root = render();
  expect([trail(root), ids(root, "screen-item")]).toEqual(["⌂ › alpha", []]);
  press(root, "crumb-home", ctx.cx);
  await settle();
  root = render();
  expect([trail(root), ids(root, "domain-")]).toEqual(["⌂", ["domain-alpha"]]);
});

// Press the mouse's back or forward button over the panel, through the handler on its root.
const sideButton = async (render: () => Node, button: "back" | "forward", cx: unknown) => {
  const [, handler] = get(render(), "coordinate-panel").styles.on_mouse_down as [
    string,
    (event: unknown, cx: unknown) => void,
  ];
  handler({ button, click_count: 1, position: { x: 0, y: 0 }, modifiers: {} }, cx);
  await settle();
};

test("the panel root takes the mouse's back and forward buttons", async () => {
  focusPlain();
  const { render } = await mount();
  const root = get(render(), "coordinate-panel");
  expect(root.calls.filter((call) => call === "on_mouse_down")).toEqual([
    "on_mouse_down",
    "on_mouse_down",
  ]);
  expect((root.styles.on_mouse_down as unknown[])[0]).toBe("forward");
});

test("back and forward step through screens across a domain switch", async () => {
  focusPlain();
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const { ctx, view, render } = await mount();
  focusPanel();
  get(render(), "domain-alpha").click!({}, ctx.cx);
  await settle();
  openDetail(view, "i1", ctx.cx);
  press(render(), "crumb-home", ctx.cx);
  await settle();
  get(render(), "domain-beta").click!({}, ctx.cx);
  await settle();
  const seen = [trail(render())];
  for (let step = 0; step < 5; step++) {
    await sideButton(render, "back", ctx.cx);
    seen.push(trail(render()));
  }
  for (let step = 0; step < 5; step++) {
    await sideButton(render, "forward", ctx.cx);
    seen.push(trail(render()));
  }
  expect(seen).toEqual([
    "⌂ › beta",
    "⌂",
    "⌂ › alpha › i1",
    "⌂ › alpha",
    "⌂",
    "⌂",
    "⌂ › alpha",
    "⌂ › alpha › i1",
    "⌂",
    "⌂ › beta",
    "⌂ › beta",
  ]);
  expect(text(get(render(), "focus"))).toBe("Beta focus");
});

test("opening a screen after stepping back drops the screens ahead", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  await sideButton(render, "back", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha");
  openDetail(view, "i2", ctx.cx);
  await sideButton(render, "forward", ctx.cx);
  expect([trail(render()), view.history]).toEqual([
    "⌂ › alpha › i2",
    { back: [{ kind: "domain", domain: "alpha" }], forward: [] },
  ]);
  await sideButton(render, "back", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha");
});

test("opening the screen already shown records no step", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view } = await mount();
  openDetail(view, "i1", ctx.cx);
  openDetail(view, "i1", ctx.cx);
  expect(view.history).toEqual({ back: [{ kind: "domain", domain: "alpha" }], forward: [] });
});

test("a press of another mouse button leaves the screen and history as they were", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const [, handler] = get(render(), "coordinate-panel").styles.on_mouse_down as [
    string,
    (event: unknown, cx: unknown) => void,
  ];
  handler({ button: "left", click_count: 1, position: { x: 0, y: 0 }, modifiers: {} }, ctx.cx);
  await settle();
  expect([trail(render()), view.history]).toEqual([
    "⌂ › alpha › i1",
    { back: [{ kind: "domain", domain: "alpha" }], forward: [] },
  ]);
});

test("back leaves the answer flow for the screen it opened from", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  press(render(), "crumb-domain-alpha", ctx.cx);
  get(render(), "item-i1").click!({}, ctx.cx);
  expect(view.answerFlow?.domain).toBe("alpha");
  await sideButton(render, "back", ctx.cx);
  expect([trail(render()), view.answerFlow]).toEqual(["⌂ › alpha", undefined]);
  await sideButton(render, "forward", ctx.cx);
  expect([trail(render()), view.answerFlow]).toEqual(["⌂ › alpha › i1", undefined]);
});

test("back returns past a screen focus moved away from without a step", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  press(render(), "crumb-domain-alpha", ctx.cx);
  view.openDomain("beta", ctx.cx as never);
  await settle();
  expect(trail(render())).toBe("⌂ › beta");
  focusDomain("beta");
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › beta");
  focusDomain("alpha");
  ctx.tick(1_000);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha");
  expect(view.history.back.at(-1)).toEqual({ kind: "domain", domain: "alpha" });
  await sideButton(render, "back", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › i1");
});

test("back returns to another domain's finding, page and wiki page, and from a link", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const { ctx, view, render } = await mount();
  view.openDomain("beta", ctx.cx as never);
  await settle();
  view.go({ kind: "finding", domain: "beta", id: "f2" }, ctx.cx as never);
  view.go({ kind: "wiki-page", domain: "beta", name: "notes" }, ctx.cx as never);
  view.go({ kind: "findings", domain: "beta" }, ctx.cx as never);
  view.openDomain("alpha", ctx.cx as never);
  await settle();
  view.openId("alpha", view.doc, "beta:i1", ctx.cx as never);
  await settle();
  // The wiki page's crumb needs the wiki list, which this fixture has none of, so each step reads
  // the screen the panel holds alongside its trail.
  const seen = [[trail(render()), view.shownScreen()]];
  for (let step = 0; step < 5; step++) {
    await sideButton(render, "back", ctx.cx);
    seen.push([trail(render()), view.shownScreen()]);
  }
  expect(seen).toEqual([
    ["⌂ › beta › i1", { kind: "item", domain: "beta", id: "i1" }],
    ["⌂ › alpha", { kind: "domain", domain: "alpha" }],
    ["⌂ › beta › Findings", { kind: "findings", domain: "beta" }],
    ["⌂ › beta › Wiki", { kind: "wiki-page", domain: "beta", name: "notes" }],
    ["⌂ › beta › Findings › f2", { kind: "finding", domain: "beta", id: "f2" }],
    ["⌂ › beta", { kind: "domain", domain: "beta" }],
  ]);
});

test("the history keeps the latest 50 screens each way", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, view, render } = await mount();
  for (let step = 1; step <= 60; step++)
    view.go({ kind: "item", domain: "alpha", id: `i${(step % 2) + 1}` }, ctx.cx as never);
  expect(view.history.back).toHaveLength(50);
  expect(view.history.back[0]).toEqual({ kind: "item", domain: "alpha", id: "i1" });
  for (let step = 0; step < 55; step++) await sideButton(render, "back", ctx.cx);
  expect([view.history.back.length, view.history.forward.length]).toEqual([0, 50]);
  expect(trail(render())).toBe("⌂ › alpha › i1");
});

test("names an invalid or unreadable domain in the listing instead of failing it", async () => {
  focusPlain();
  host.files.set(DOC, JSON.stringify({ ...everyStatus(), items: "none" }));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  host.files.set(`${STATE}/backlogs/gamma.json`, "{}");
  host.unreadable.add(`${STATE}/backlogs/gamma.json`);
  const { ctx, render } = await mount();
  const root = render();
  expect(domainDetails(root, "alpha")).toBe("alpha Invalid");
  expect(domainDetails(root, "beta")).toBe("beta 1 open");
  expect(domainDetails(root, "gamma")).toBe("gamma Unreadable");
  focusPanel();
  get(root, "domain-alpha").click!({}, ctx.cx);
  await settle();
  expect(text(get(render(), "invalid"))).toBe("alpha's backlog is invalid items must be a list");
});

test("relists the domains when the watched backlogs folder changes", async () => {
  focusPlain();
  const { render } = await mount();
  expect(ids(render(), "no-backlogs")).toEqual(["no-backlogs"]);
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  backlogWatch()!.fire([`${STATE}/backlogs/beta.json`]);
  await settle();
  expect(ids(render(), "domain-")).toEqual(["domain-beta"]);
});

test("shows an empty state when there are no backlogs", async () => {
  focusPlain();
  const { render } = await mount();
  expect(text(get(render(), "no-backlogs"))).toBe(
    "No backlogs yet Run coordinate start <domain> to create one.",
  );
});

test("shows why the backlogs folder can't be listed", async () => {
  focusPlain();
  host.execExit = { code: 1, stderr: "sh: permission denied\n" };
  let mounted = await mount();
  expect(text(get(mounted.render(), "listing-error"))).toBe(
    "Couldn't list the backlogs sh: permission denied",
  );
  host.execExit = undefined;
  host.execRejects = new Error("cannot start sh: program not found");
  mounted = await mount();
  expect(text(get(mounted.render(), "listing-error"))).toBe(
    "Couldn't list the backlogs Error: cannot start sh: program not found",
  );
});

test("shows why there is nothing to draw for a focused domain", async () => {
  focusDomain("alpha");
  let mounted = await mount();
  expect(text(get(mounted.render(), "missing"))).toBe(
    "No backlog for alpha Run coordinate start alpha to create it.",
  );
  host.files.set(DOC, JSON.stringify({ ...everyStatus(), items: "none" }));
  mounted = await mount();
  expect(text(get(mounted.render(), "invalid"))).toBe(
    "alpha's backlog is invalid items must be a list",
  );
  host.unreadable.add(DOC);
  mounted = await mount();
  expect(text(get(mounted.render(), "unreadable"))).toBe(
    "Couldn't read alpha's backlog Error: permission denied: " + DOC,
  );
});

test("refreshes fleet attention when the shown domain backlog is missing or unreadable", async () => {
  focusDomain("alpha");
  host.unreadable.add(DOC);
  const { ctx } = await mount();
  expect(watchReads).toEqual([
    [...cliPrefix.slice(1), "panel", "snapshot", "--json", "--domain", "alpha"],
  ]);
  watchReads.length = 0;
  ctx.tick(5 * 60_000);
  await settle();
  expect(watchReads).toEqual([
    [...cliPrefix.slice(1), "panel", "snapshot", "--json", "--domain", "alpha"],
  ]);
});

test("starts nothing under herdr-app check", async () => {
  host.checking = true;
  focusDomain("alpha");
  const { ctx } = await mount();
  expect([ctx.timers.length, host.reads.length, host.watches.length, host.execs.length]).toEqual([
    0, 0, 0, 0,
  ]);
});

test("each Lists row puts its count beside the name in the dim note style and a right chevron at the far right", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withFindings()));
  const { ctx, render } = await mount();
  const root = render();
  for (const [id, name, info] of [
    ["page-policies", "Policies", "0"],
    ["page-findings", "Findings", "1 issue · 1 opportunity"],
    ["page-boundary", "Boundary", "0"],
  ] as const) {
    const row = get(root, id);
    const [label, note, spacer, chevron] = row.children as Node[];
    expect([text(label!), text(note!)]).toEqual([name, info]);
    expect(label!.styles.flex_none).toBe(true);
    expect(note!.styles.text_color).toBe(theme().dim);
    expect(spacer!.styles.flex_1).toBe(true);
    expect([row.children.length, chevron!.styles.asset]).toEqual([4, HERDR_ICONS.chevronRight]);
  }
  get(root, "page-findings").click!({}, ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › Findings");
});

test("shows page buttons on the main list and lists only open findings on the Findings page", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withFindings()));
  const { ctx, render } = await mount();
  let root = render();
  expect(ids(root, "page-")).toEqual([
    "page-policies",
    "page-findings",
    "page-boundary",
    "page-outbox",
    "page-wiki",
    "page-retros",
    "page-subscriptions",
  ]);
  expect(
    [
      "page-policies",
      "page-findings",
      "page-boundary",
      "page-outbox",
      "page-wiki",
      "page-retros",
      "page-subscriptions",
    ].map((id) => text(get(root, id))),
  ).toEqual([
    "Policies 0",
    "Findings 1 issue · 1 opportunity",
    "Boundary 0",
    "Outbox 0",
    "Wiki 0",
    "Retros 0",
    "Subscriptions 0",
  ]);
  expect(ids(root, "finding-")).toEqual([]);

  openPage(root, "findings", ctx.cx);
  root = render();
  expect(trail(root)).toBe("⌂ › alpha › Findings");
  expect([ids(root, "findings-issue"), ids(root, "findings-opportunity")]).toEqual([
    ["findings-issue-header", "findings-issue"],
    ["findings-opportunity-header", "findings-opportunity"],
  ]);
  expect(text(get(root, "findings-issue-header"))).toBe("Issues");
  expect(text(get(root, "findings-opportunity-header"))).toBe("Opportunities");
  expect(ids(root, "finding-")).toEqual(["finding-f2", "finding-f3"]);
  expect(text(get(root, "finding-f2"))).toBe("▲ f2 Flaky watcher test");
  expect(text(get(root, "finding-f3"))).toBe("✦ f3 Share the validator");
  const glyph = (id: string) =>
    (get(root, id).nodes[0] as { styles: Record<string, unknown> }).styles.text_color;
  expect([glyph("finding-f2"), glyph("finding-f3")]).toEqual(["#ef4444", "#f97316"]);
});

test("a Findings page row wraps a long title to at most two lines and keeps a short one compact", async () => {
  focusDomain("alpha");
  const title =
    "A long finding title that wraps onto a second line of the Findings page row and then clips";
  const original = withFindings();
  const backlog: Backlog = {
    ...original,
    findings: original.findings.map((finding) =>
      finding.id === "f2" ? { ...finding, title } : finding,
    ),
  };
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  const root = render();
  const parts = (id: string) => (get(root, id).nodes as Node[]).map((node) => ({ ...node.styles }));
  const row = {
    items_start: true,
    min_h: 32,
    py: 7,
  };
  const mark = { flex_none: true, line_height: "18px" };
  const titleStyles = {
    flex_1: true,
    min_w_0: true,
    whitespace_normal: true,
    line_height: "18px",
    max_h: 36,
    overflow_hidden: true,
    text_ellipsis: true,
  };

  expect([text(get(root, "finding-f2")), text(get(root, "finding-f3"))]).toEqual([
    `▲ f2 ${title}`,
    "✦ f3 Share the validator",
  ]);
  expect([get(root, "finding-f2").styles, get(root, "finding-f3").styles]).toMatchObject([
    row,
    row,
  ]);
  expect([parts("finding-f2"), parts("finding-f3")]).toMatchObject([
    [mark, mark, titleStyles],
    [mark, mark, titleStyles],
  ]);
  expect([get(root, "finding-f2").styles.h, get(root, "finding-f3").styles.h]).toEqual([
    undefined,
    undefined,
  ]);
});

test("omits finding-kind cards with no findings and shows an empty state when none are open", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(find(emptyBacklog("alpha", null), "issue", "One issue")));
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  let root = render();
  expect([ids(root, "findings-issue"), ids(root, "findings-opportunity")]).toEqual([
    ["findings-issue-header", "findings-issue"],
    [],
  ]);

  host.files.set(DOC, JSON.stringify(everyStatus()));
  backlogWatch()!.fire([DOC]);
  await settle();
  root = render();
  expect([ids(root, "findings-issue"), ids(root, "findings-opportunity")]).toEqual([[], []]);
  expect(text(get(root, "findings-empty"))).toBe("No open findings");
});

// i1 waits on the user with an ask whose recommended option is not listed first; i2 has no rec.
const withAsk = (): Backlog => {
  let backlog = add(emptyBacklog("alpha", null), "Name the panel", {
    status: "waiting-user",
    touches: ["skills", "herdr-finbar"],
    due: "2026-11-20",
    decided: [{ text: "Keep it read-only", at: "2026-11-16T09:00:00.000Z" }],
    ask: {
      question: "Which title?",
      context: "It shows in the tab row",
      options: ["Coordinate backlog", "Backlog", "Queue"],
      optionDetails: ["Long form for the tab", "Short and clear", "A neutral alternative"],
      rec: "Backlog",
      recReason: "fits the pill",
      discuss: null,
    },
    delegates: [
      {
        name: "impl-name",
        session: "s-9",
        branch: "wyattjoh/name",
        worktree: null,
        brief: "/briefs/name.md",
        report: "/reports/name.md",
      },
    ],
  });
  backlog = add(backlog, "Pick a tone", {
    status: "waiting-user",
    ask: {
      question: "Which tone?",
      context: null,
      options: ["ansi3", "blocked"],
      optionDetails: ["", "Blocked means unavailable"],
      rec: null,
      recReason: null,
      discuss: null,
    },
  });
  return backlog;
};

const withManyAsks = (count: number, recReason: string | null = null): Backlog => {
  let backlog: Backlog = emptyBacklog("alpha", null);
  for (let index = 1; index <= count; index += 1) {
    const ask = {
      id: `a${index}`,
      question: `Question ${index}?`,
      context: null,
      options: ["Yes", "No"],
      optionDetails: ["", ""],
      rec: "Yes",
      recReason: index === 1 ? recReason : null,
      discuss: null,
    };
    backlog = add(backlog, `Question ${index}`, {
      status: "waiting-user",
      ask,
      asks: [ask],
    });
  }
  return { ...backlog, nextAskId: count + 1 };
};

test("ask detail rows use the surface token and put the recommended option first", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const root = render();
  expect(text(get(root, "detail-title"))).toBe("i1 Name the panel Waiting on you");
  expect(text(get(root, "detail-status"))).toBe("Waiting on you");
  expect(get(root, "detail-status").styles.text_color).toBe("#ef4444");
  expect(text(get(root, "ask-question"))).toBe("a1 Which title?");
  expect(text(get(root, "ask-context"))).toBe("It shows in the tab row");
  expect(ids(root, "ask-option-")).toEqual(["ask-option-1", "ask-option-0", "ask-option-2"]);
  expect([
    text(get(root, "ask-number-1")),
    text(get(root, "ask-number-0")),
    text(get(root, "ask-number-2")),
  ]).toEqual(["1.", "2.", "3."]);
  expect(get(root, "ask-number-1").styles.w).toBe(28);
  expect(get(root, "ask-number-1").styles.text_color).toBe("#a3a3a3");
  expect(get(root, "ask-content-1").styles.flex_1).toBe(true);
  expect(get(root, "ask-content-1").styles.min_w_0).toBe(true);
  expect(text(get(root, "ask-option-1"))).toBe(
    "1. Backlog Recommended Short and clear Why recommended fits the pill",
  );
  expect(text(get(root, "ask-detail-1"))).toBe("Short and clear");
  expect(get(root, "ask-detail-1").styles.text_color).toBe("#a3a3a3");
  expect(text(get(root, "ask-detail-0"))).toBe("Long form for the tab");
  expect(text(get(root, "ask-detail-2"))).toBe("A neutral alternative");
  expect([get(root, "ask-question").styles.bg, get(root, "ask-context").styles.bg]).toEqual([
    "#292929",
    "#171717",
  ]);
  expect([get(root, "ask-option-1").styles.bg, get(root, "ask-option-0").styles.bg]).toEqual([
    "#171717",
    "#171717",
  ]);
  expect(get(root, "ask-option-0").hoverStyles.bg).toBe("#404040");
  expect(text(get(root, "ask-rec-reason"))).toBe("Why recommended fits the pill");
  expect(text(get(root, "ask-rec-reason-label"))).toBe("Why recommended");
  expect(get(root, "ask-rec-reason").styles).toMatchObject({
    bg: "#292929",
    px: CARD.paddingX,
    py: CARD.paddingY,
    min_w_0: true,
  });
  expect(outlineStyles(get(root, "ask-rec-reason"))).toEqual([]);
  expect(
    get(root, "ask-content-1").children.map((child) =>
      typeof child === "string" ? child : child.styles.id,
    ),
  ).toEqual([undefined, "ask-detail-1", "ask-rec-reason"]);
  expect(text(get(root, "ask-detail-1"))).toBe("Short and clear");
  expect(get(root, "ask-detail-1").styles.bg).toBe(undefined);
  expect(text(get(root, "ask-touches"))).toBe("Touches skills herdr-finbar");
  expect(get(root, "ask-touches").styles.bg).toBe("#171717");
  expect(ids(root, "fact-touches")).toEqual([]);
  expect(text(get(root, "decided-0"))).toBe("Keep it read-only 2026-11-16");
  expect(text(get(root, "fact-due"))).toBe("Due 2026-11-20");
  expect(text(get(root, "delegate-s-9"))).toBe(
    "impl-name gone Session ID s-9 Brief /briefs/name.md Report /reports/name.md",
  );
  expect(text(get(root, "fact-created"))).toBe("Created 2026-11-17");
  expect(ids(root, "fact-closed")).toEqual([]);
  expect(trail(root)).toBe("⌂ › alpha › i1");
  expect(get(root, "crumb-item-i1").click).toBe(undefined);
});

test("shows a pending discussion with its marker and note in the ask card", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withDiscussion()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const root = render();

  expect(text(get(root, "ask-discuss-number"))).toBe("4.");
  expect(get(root, "ask-discuss-number").styles.w).toBe(28);
  expect(get(root, "ask-discuss-content").styles.flex_1).toBe(true);
  expect(get(root, "ask-discuss-content").styles.min_w_0).toBe(true);
  expect(text(get(root, "ask-discuss-tag"))).toBe("In discussion");
  expect(text(get(root, "ask-discuss-note"))).toBe("Note: compare migration support");
  expect(ids(root, "ask-discuss-detail")).toEqual([]);
  expect(get(root, "ask-discuss").styles.bg).toBe("#171717");
  expect(get(root, "ask-discuss").click).toBeDefined();
  expect(ids(root, "decided-")).toEqual(["decided-header", "decided-0"]);
  expect(text(get(root, "decided-0"))).toBe("Keep it read-only 2026-11-16");
});

test("keeps an ask without a recommendation in its own order, with nothing highlighted", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i2", ctx.cx);
  const root = render();
  expect(ids(root, "ask-option-")).toEqual(["ask-option-0", "ask-option-1"]);
  expect([text(get(root, "ask-number-0")), text(get(root, "ask-number-1"))]).toEqual(["1.", "2."]);
  expect(text(get(root, "ask-option-0"))).toBe("1. ansi3");
  expect(text(get(root, "ask-option-1"))).toBe("2. blocked Blocked means unavailable");
  expect(ids(root, "ask-detail-")).toEqual(["ask-detail-1"]);
  expect([get(root, "ask-option-0").styles.bg, get(root, "ask-option-1").styles.bg]).toEqual([
    "#171717",
    "#171717",
  ]);
  expect(ids(root, "ask-rec-reason")).toEqual([]);
  expect(text(get(root, "fact-touches"))).toBe("Touches None");
  expect(text(get(root, "fact-due"))).toBe("Due None");
  expect(ids(root, "delegate-")).toEqual([]);
});

// The document after the CLI recorded an answer to i1's ask.
const answered = (answer: string): Backlog => recordAnswer(withAsk(), "i1", answer);
const withDiscussion = (note = "compare migration support"): Backlog =>
  recordAnswer(withAsk(), "i1", note === "" ? "Discuss" : `Discuss: ${note}`);

const withAskHistory = (): Backlog => {
  const backlog = withAsk();
  return {
    ...backlog,
    items: backlog.items.map((item) =>
      item.id !== "i1"
        ? item
        : {
            ...item,
            answered: [
              {
                question: "Which format?",
                context: "Used in CI",
                options: ["yaml", "json"],
                optionDetails: ["Supports comments", "Easy to inspect"],
                rec: "json",
                recReason: "existing tooling",
                discuss: null,
                answer: "json",
                answeredAt: "2026-11-15",
              },
              {
                question: "Which folder?",
                context: null,
                options: ["docs", "repo"],
                optionDetails: ["Docs folder", "Repo root"],
                rec: "docs",
                recReason: "keeps docs together",
                discuss: null,
                answer: "keep it beside the docs",
                answeredAt: "2026-11-16",
              },
            ],
          },
    ),
  };
};

test("prefixes detail questions with stored ask IDs and shows the delegate session ID", async () => {
  focusDomain("alpha");
  const backlog = withAskHistory();
  const [item, other] = backlog.items;
  const [oldest, newest] = item!.answered;
  const ask = { ...item!.ask!, id: "a1" };
  const { question, ...stored } = ask;
  const markdownAsk = { ...stored, questionMarkdown: `**${question}**` };
  host.files.set(
    DOC,
    JSON.stringify({
      ...backlog,
      nextAskId: 3,
      items: [{ ...item, ask: markdownAsk, answered: [oldest, { ...newest, id: "a2" }] }, other],
    }),
  );
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const root = render();
  expect(text(get(root, "ask-question-markdown-ask-id"))).toBe("a1");
  expect(markdownOf(root, "ask-question-markdown")).toBe("**Which title?**");
  expect(text(get(root, "ask-answered-1-question"))).toBe("a2 Which folder?");
  expect(text(get(root, "ask-answered-0-question"))).toBe("Which format?");
  expect(text(get(root, "delegate-s-9-session-id"))).toBe("s-9");
});

test("keeps the open ask at the top and shows read-only ask history between Details and Decided", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAskHistory()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  toggleAnswered(render, 0, ctx.cx);
  toggleAnswered(render, 1, ctx.cx);
  const root = render();

  const headers = [
    "ask-header",
    "facts-header",
    "ask-answered-1-header",
    "ask-answered-0-header",
    "decided-header",
    "delegates-header",
  ];
  expect(
    walk(get(root, "detail-scroll")).flatMap(({ elementId }) =>
      elementId !== undefined && headers.includes(elementId) ? [elementId] : [],
    ),
  ).toEqual(headers);
  expect([
    text(get(root, "ask-question")),
    text(get(root, "ask-answered-1-question")),
    text(get(root, "ask-answered-0-question")),
  ]).toEqual(["a1 Which title?", "Which folder?", "Which format?"]);
  expect(ids(root, "ask-answered-1-context")).toEqual([]);
  expect(ids(root, "ask-answered-0-option-")).toEqual([
    "ask-answered-0-option-1",
    "ask-answered-0-option-0",
  ]);
  expect(get(root, "ask-answered-0-option-1").styles.bg).toBe("#2563eb");
  expect([
    text(get(root, "ask-answered-0-number-1")),
    text(get(root, "ask-answered-0-number-0")),
  ]).toEqual(["1.", "2."]);
  expect(get(root, "ask-answered-0-content-1").styles.flex_1).toBe(true);
  expect(text(get(root, "ask-answered-0-option-1"))).toContain("Recommended Answered");
  expect(text(get(root, "ask-answered-0-detail-1"))).toBe("Easy to inspect");
  expect(text(get(root, "ask-answered-0-rec-reason"))).toBe("Why recommended existing tooling");
  expect(text(get(root, "ask-answered-0-rec-reason-label"))).toBe("Why recommended");
  expect(get(root, "ask-answered-0-rec-reason").styles).toMatchObject({
    bg: "#292929",
    px: CARD.paddingX,
    py: CARD.paddingY,
  });
  expect(outlineStyles(get(root, "ask-answered-0-rec-reason"))).toEqual([]);
  expect(text(get(root, "ask-answered-0-answered-at"))).toBe("Answered 2026-11-15");
  expect(text(get(root, "ask-answered-1-answer"))).toBe(
    "Answer keep it beside the docs 2026-11-16",
  );
  expect(ids(root, "ask-answered-1-answer-submit")).toEqual([]);
  expect(get(root, "ask-answered-1-option-0").click).toBe(undefined);
  expect(get(root, "ask-answered-1-option-1").click).toBe(undefined);
  expect(get(root, "ask-option-0").click).toBeDefined();
});

test("shows only the question and answer in each compact card, and reveals the rest on demand", async () => {
  focusDomain("alpha");
  const history = withAskHistory();
  host.files.set(
    DOC,
    JSON.stringify({
      ...history,
      items: history.items.map((item) =>
        item.id !== "i1"
          ? item
          : {
              ...item,
              answered: item.answered.map((entry, index) =>
                index === 1 ? { ...entry, note: "see i1" } : entry,
              ),
            },
      ),
    }),
  );
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const compact = render();

  expect([0, 1].map((index) => text(get(compact, `ask-answered-${index}`)))).toEqual([
    "Which format? Answer json Show all",
    "Which folder? Answer keep it beside the docs Show all",
  ]);
  for (const index of [0, 1]) {
    expect(ids(get(compact, `ask-answered-${index}`), `ask-answered-${index}-`)).toEqual([
      `ask-answered-${index}-question`,
      `ask-answered-${index}-answer`,
      `ask-answered-${index}-reveal`,
    ]);
  }
  expect(ids(compact, "ask-option-")).toEqual(["ask-option-1", "ask-option-0", "ask-option-2"]);
  expect(ids(compact, "ask-reveal")).toEqual([]);

  expect(
    [
      "ask-question",
      "ask-option-0",
      "ask-option-1",
      "ask-discuss",
      "ask-answer",
      "ask-rec-reason",
      "ask-answered-0-question",
      "ask-answered-0-answer",
      "ask-answered-0-reveal",
    ].flatMap((id) => outlineStyles(get(compact, id))),
  ).toEqual([]);
  expect(get(compact, "ask-answered-0-reveal").styles).toMatchObject({
    border_t: 1,
  });
  expect(outlineStyles(get(compact, "ask-answered-0-reveal"))).toEqual([]);

  toggleAnswered(render, 0, ctx.cx);
  const expanded = render();
  expect(ids(expanded, "ask-answered-0-option-")).toEqual([
    "ask-answered-0-option-1",
    "ask-answered-0-option-0",
  ]);
  expect(text(get(expanded, "ask-answered-0-context"))).toBe("Used in CI");
  expect(text(get(expanded, "ask-answered-0-rec-reason"))).toBe("Why recommended existing tooling");
  expect(text(get(expanded, "ask-answered-0-answered-at"))).toBe("Answered 2026-11-15");
  expect(ids(expanded, "ask-answered-0-answer")).toEqual(["ask-answered-0-answered-at"]);
  expect(text(get(expanded, "ask-answered-0-reveal"))).toBe("Show less");
  expect(ids(expanded, "ask-answered-1-option-")).toEqual([]);
  expect(text(get(expanded, "ask-answered-1-reveal"))).toBe("Show all");

  toggleAnswered(render, 0, ctx.cx);
  const collapsed = render();
  expect(ids(collapsed, "ask-answered-0-option-")).toEqual([]);
  expect(text(get(collapsed, "ask-answered-0"))).toBe("Which format? Answer json Show all");

  toggleAnswered(render, 1, ctx.cx);
  expect(get(render(), "ask-answered-1-answer-note-markdown").styles.markdown).toBe(
    "see [◆ i1 Name the panel](coordinate-panel:i1)",
  );
  toggleAnswered(render, 1, ctx.cx);
  expect(ids(render(), "ask-answered-1-answer-note")).toEqual([]);
});

test("shows a recorded note beneath completed answers and discussions", async () => {
  focusDomain("alpha");
  const backlog = answered("json");
  const item = backlog.items[0]!;
  const withNote: Backlog = {
    ...backlog,
    items: backlog.items.map((entry) =>
      entry.id === item.id
        ? {
            ...entry,
            answered: entry.answered.map((record) => ({
              ...record,
              note: "Use the shared config",
            })),
          }
        : entry,
    ),
  };
  host.files.set(DOC, JSON.stringify(withNote));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  toggleAnswered(render, 0, ctx.cx);
  expect(text(get(render(), "ask-answered-0-answer-note"))).toContain("Use the shared config");
  const discussion = {
    ...withNote,
    items: withNote.items.map((entry) =>
      entry.id === item.id
        ? {
            ...entry,
            answered: entry.answered.map((record) => ({
              ...record,
              answer: "Discuss",
              note: "Compare deployment options",
            })),
          }
        : entry,
    ),
  };
  host.files.set(DOC, JSON.stringify(discussion));
  backlogWatch()!.fire([DOC]);
  await settle();
  expect(text(get(render(), "ask-answered-0-answer-note"))).toContain("Compare deployment options");
});

test("loads legacy items without answered history as empty history", async () => {
  focusDomain("alpha");
  const legacy = JSON.parse(JSON.stringify(withAsk()));
  delete legacy.items[0].answered;
  host.files.set(DOC, JSON.stringify(legacy));
  const { view } = await mount();
  expect(view.doc.kind).toBe("loaded");
  if (view.doc.kind === "loaded") expect(view.doc.backlog.items[0]?.answered).toEqual([]);
});

const expectedAsk = (question = "Which title?") => {
  const idFirst = question.startsWith("Question ");
  const askNumber = question.startsWith("Question ")
    ? (question.slice("Question ".length).split("?")[0] ?? "1")
    : "1";
  const ask = question.startsWith("Question ")
    ? {
        question,
        context: null,
        options: ["Yes", "No"],
        optionDetails: ["", ""],
        rec: "Yes",
        recReason: null,
        discuss: null,
      }
    : {
        question,
        context: "It shows in the tab row",
        options: ["Coordinate backlog", "Backlog", "Queue"],
        optionDetails: ["Long form for the tab", "Short and clear", "A neutral alternative"],
        rec: "Backlog",
        recReason: "fits the pill",
        discuss: null,
      };
  return JSON.stringify(
    idFirst ? { id: `a${askNumber}`, ...ask } : { ...ask, id: `a${askNumber}` },
  );
};

const answerArgs = (
  id: string,
  answer: string,
  note?: string,
  expected = expectedAsk(),
  askId = `a${id.slice(1)}`,
) => [
  "-u",
  "HC_TERMINAL_ID",
  "bun",
  "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
  "item",
  "answer",
  "--domain",
  "alpha",
  "--ask-id",
  askId,
  ...(note === undefined ? [] : ["--note", note]),
  "--expected-ask",
  expected,
  "--",
  id,
  answer,
];

test("answers with the displayed Markdown question source through the CLI", async () => {
  focusDomain("alpha");
  const backlog = withAsk();
  const item = backlog.items[0]!;
  const { question: _question, ...ask } = item.ask!;
  backlog.items[0] = { ...item, ask: { ...ask, questionMarkdown: "**Which title?**" } };
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  await settle();
  openDetail(view, "i1", ctx.cx);
  get(render(), "ask-option-0").click!({}, ctx.cx);
  get(render(), "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  const displayedAsk = view.doc.kind === "loaded" ? view.doc.backlog.items[0]!.ask! : undefined;
  expect(displayedAsk?.questionMarkdown).toBe("**Which title?**");
  expect(host.execs[0]?.args).toContain(JSON.stringify(displayedAsk));
});

test("answers with a picked option through the CLI, then keeps the answered ask on reload", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  expect([
    text(get(render(), "ask-answer-submit")),
    get(render(), "ask-answer-submit").styles.bg,
  ]).toEqual(["Answer", "#404040"]);
  get(render(), "ask-option-0").click!({}, ctx.cx);
  typeInto(host.inputs[0]!, "Keep the existing title", ctx.cx);
  expect(get(render(), "ask-answer-submit").styles.bg).toBe("#ffffff");
  const picked = render();
  expect([get(picked, "ask-option-0").styles.bg, get(picked, "ask-option-1").styles.bg]).toEqual([
    "#2563eb",
    "#171717",
  ]);
  expect(host.execs).toEqual([]);
  const recorded = answered("Coordinate backlog");
  recorded.items[0]!.answered[0]!.note = "Keep the existing title";
  host.files.set(DOC, JSON.stringify(recorded));
  get(picked, "ask-answer-submit").click!({}, ctx.cx);
  expect(text(get(render(), "ask-answer-submit"))).toBe("Answering…");
  await settle();
  expect(host.execs).toEqual([
    {
      command: "/usr/bin/env",
      args: answerArgs("i1", "Coordinate backlog", "Keep the existing title"),
    },
  ]);
  toggleAnswered(render, 0, ctx.cx);
  const root = render();
  expect(text(get(root, "ask-answered-0-question"))).toBe("Which title?");
  expect(text(get(root, "ask-answered-0-option-0"))).toContain("Answered");
  expect(get(root, "ask-answered-0-option-0").styles.bg).toBe("#2563eb");
  expect(text(get(root, "ask-answered-0-answered-at"))).toBe("Answered 2026-11-17");
  expect(text(get(root, "ask-answered-0-answer-note"))).toBe("Note Keep the existing title");
  expect(ids(root, "ask-answer-submit")).toEqual([]);
  expect(get(root, "ask-answered-0-option-0").click).toBe(undefined);
  expect(text(get(root, "decided-1"))).toBe('Re "Which title?": Coordinate backlog 2026-11-17');
  press(root, "crumb-domain-alpha", ctx.cx);
  const list = render();
  expect(ids(get(list, "waiting"), "item-")).toEqual(["item-i2"]);
  expect(text(get(list, "group-waiting-user-toggle"))).toBe("Waiting on you 1");
  expect(ids(list, "item-")).toEqual(["item-i2", "item-i1"]);
});

test("selects Discuss, accepts an optional note, and submits it through the CLI", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  get(render(), "ask-discuss").click!({}, ctx.cx);
  typeInto(host.inputs[0]!, "compare migration support", ctx.cx);
  const typed = render();
  expect([
    get(typed, "ask-discuss").styles.bg,
    get(typed, "ask-answer-submit").styles.bg,
    text(get(typed, "ask-answer-submit")),
    text(get(typed, "ask-discuss-detail")),
  ]).toEqual(["#2563eb", "#ffffff", "Discuss", "Optional note"]);
  host.files.set(DOC, JSON.stringify(withDiscussion()));
  get(typed, "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    { command: "/usr/bin/env", args: answerArgs("i1", "Discuss", "compare migration support") },
  ]);
  expect(text(get(render(), "ask-discuss-tag"))).toBe("In discussion");
  expect(text(get(render(), "ask-discuss-note"))).toBe("Note: compare migration support");
});

test("submits Discuss without a note when the discussion row is selected", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  get(render(), "ask-discuss").click!({}, ctx.cx);
  expect(text(get(render(), "ask-answer-submit"))).toBe("Discuss");
  host.files.set(DOC, JSON.stringify(withDiscussion("")));
  get(render(), "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([{ command: "/usr/bin/env", args: answerArgs("i1", "Discuss") }]);
  expect(ids(render(), "ask-discuss-note")).toEqual([]);
});

test("answers with free text only, without duplicating it as a note", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  typeInto(host.inputs[0]!, "  -call it Board ", ctx.cx);
  const typed = render();
  expect(ids(typed, "ask-option-").map((id) => get(typed, id).styles.bg)).toEqual([
    "#171717",
    "#171717",
    "#171717",
  ]);
  host.files.set(DOC, JSON.stringify(answered("-call it Board")));
  get(typed, "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    { command: "/usr/bin/env", args: answerArgs("i1", "-call it Board") },
  ]);
  toggleAnswered(render, 0, ctx.cx);
  const root = render();
  expect(text(get(root, "ask-answered-0-answer"))).toBe("Answer -call it Board 2026-11-17");
  expect(ids(root, "ask-answer-submit")).toEqual([]);
});

test("free-text answers accept a separate optional note through the CLI", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);
  typeInto(host.inputs[0]!, "Custom answer", ctx.cx);
  root = render();
  expect(ids(root, "answer-flow-ask-i1-answer-note-field")).toEqual([
    "answer-flow-ask-i1-answer-note-field",
  ]);
  expect(host.inputs[1]?.placeholder).toBe("Optional note");
  typeInto(host.inputs[1]!, "Why this is the answer", ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  expect(host.execs).toEqual([]);
  const recorded = answered("Custom answer");
  recorded.items[0]!.answered[0]!.note = "Why this is the answer";
  host.files.set(DOC, JSON.stringify(recorded));
  get(render(), "answer-flow-send").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    {
      command: "/usr/bin/env",
      args: answerArgs("i1", "Custom answer", "Why this is the answer"),
    },
  ]);
});

test("unselects a picked option so typed text becomes a free-text answer", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  get(render(), "ask-option-0").click!({}, ctx.cx);
  expect(get(render(), "ask-option-0").styles.bg).toBe("#2563eb");
  get(render(), "ask-option-0").click!({}, ctx.cx);
  expect(get(render(), "ask-option-0").styles.bg).toBe("#171717");
  typeInto(host.inputs[0]!, "Custom answer", ctx.cx);
  const draft = render();
  expect(get(draft, "ask-answer-submit").click).toBeDefined();
  host.files.set(DOC, JSON.stringify(answered("Custom answer")));
  get(draft, "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    { command: "/usr/bin/env", args: answerArgs("i1", "Custom answer") },
  ]);
});

test("unselects Discuss so typed text becomes a free-text answer", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  get(render(), "ask-discuss").click!({}, ctx.cx);
  expect(get(render(), "ask-discuss").styles.bg).toBe("#2563eb");
  get(render(), "ask-discuss").click!({}, ctx.cx);
  expect(get(render(), "ask-discuss").styles.bg).toBe("#171717");
  typeInto(host.inputs[0]!, "Custom answer after Discuss", ctx.cx);
  const draft = render();
  expect(text(get(draft, "ask-answer-submit"))).toBe("Answer");
  host.files.set(DOC, JSON.stringify(answered("Custom answer after Discuss")));
  get(draft, "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    { command: "/usr/bin/env", args: answerArgs("i1", "Custom answer after Discuss") },
  ]);
});

test("shows the CLI's message and keeps the draft when recording fails or cannot start", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  get(render(), "ask-option-1").click!({}, ctx.cx);
  host.execExit = { code: 1, stderr: "refused: i1 has no ask to answer\n" };
  get(render(), "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  const refused = render();
  expect([
    text(get(refused, "ask-answer-error")),
    text(get(refused, "ask-answer-submit")),
    get(refused, "ask-option-1").styles.bg,
  ]).toEqual(["refused: i1 has no ask to answer", "Answer", "#2563eb"]);
  host.execExit = undefined;
  host.execRejects = new Error("no such file: bun");
  get(refused, "ask-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(text(get(render(), "ask-answer-error"))).toBe(
    "could not run coordinate: Error: no such file: bun",
  );
  expect(host.execs.length).toBe(2);
});

test("keeps Answer inert until an option is picked or text typed", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i2", ctx.cx);
  const empty = get(render(), "ask-answer-submit");
  expect([empty.styles.bg, empty.click]).toEqual(["#404040", undefined]);
  host.inputs[0]!.handlers.get("submit")!({}, ctx.cx);
  typeInto(host.inputs[0]!, "   ", ctx.cx);
  expect(get(render(), "ask-answer-submit").click).toBe(undefined);
  expect(host.execs).toEqual([]);
});

test("the domain crumb returns to the list, which stayed mounted under detail to keep its scroll", async () => {
  focusDomain("alpha");
  const original = JSON.stringify(withAsk());
  host.files.set(DOC, original);
  const { ctx, view, render } = await mount();
  let root = render();
  expect(get(root, "screen-list").styles.invisible).toBe(undefined);
  openDetail(view, "i1", ctx.cx);
  root = render();
  expect(get(root, "screen-list").styles.invisible).toBe(true);
  expect(ids(get(root, "screen-list"), "panel-scroll")).toEqual([
    "panel-scroll-frame",
    "panel-scroll",
  ]);
  expect(ids(root, "screen-item")).toEqual(["screen-item"]);
  press(root, "crumb-domain-alpha", ctx.cx);
  root = render();
  expect(get(root, "screen-list").styles.invisible).toBe(undefined);
  expect(ids(root, "screen-item")).toEqual([]);
  expect(trail(root)).toBe("⌂ › alpha");
  expect(host.files.get(DOC)).toBe(original);
});

test("falls back to the list when the open item leaves the document or focus changes domain", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  focusDomain("beta");
  ctx.tick(1_000);
  await settle();
  expect(ids(render(), "screen-item")).toEqual([]);
  focusDomain("alpha");
  ctx.tick(1_000);
  await settle();
  expect(ids(render(), "screen-item")).toEqual([]);
  openDetail(view, "i2", ctx.cx);
  host.files.set(DOC, JSON.stringify({ ...withAsk(), items: withAsk().items.slice(0, 1) }));
  backlogWatch()!.fire([DOC]);
  await settle();
  const root = render();
  expect(ids(root, "screen-item")).toEqual([]);
  expect(trail(root)).toBe("⌂ › alpha");
});

const ref = (name: string, session: string) => ({
  name,
  session,
  branch: null,
  worktree: null,
  brief: `/briefs/${name}.md`,
  report: `/reports/${name}.md`,
});

// A live delegate terminal in alpha, running the given session.
const agent = (
  address: string,
  session: string,
  status: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  address,
  state: "live",
  status,
  name: `agent-${address}`,
  parent: "t1",
  labels: { "fleet.domain": "alpha", "fleet.session": session, "fleet.task": `task ${address}` },
  ...extra,
});

test("counts nested and unfiled live delegate rows on the Domains listing", async () => {
  focusPlain();
  const backlog = add(emptyBacklog("alpha", null), "Reviewed work", {
    status: "delegated",
    delegates: [ref("review", "s-review")],
  });
  host.files.set(DOC, JSON.stringify(backlog));
  host.terminals.push(
    agent("t2", "s-review", "working"),
    agent("t3", "s-child", "idle", { parent: "t2" }),
    agent("t4", "s-unfiled", "working"),
  );
  const { render } = await mount();
  expect(domainDetails(render(), "alpha")).toBe("alpha 3 agents 1 delegated");
});

const ENDED = `${STATE}/ended`;

const statusOf = (root: unknown, id: string) => {
  const node = get(root as never, id).nodes[1] as { styles: Record<string, unknown> };
  return [text(node), node.styles.text_color];
};

// An item row's delegate chip: its text and its tone.
const lineOf = (root: unknown, id: string) => {
  const node = get(root as never, `delegates-${id}`);
  return [text(node), node.styles.text_color];
};

test("shows a delegated item's status chip at the right edge of its one-line row", async () => {
  focusDomain("alpha");
  host.terminals.push(
    agent("t2", "s-w", "working"),
    agent("t3", "s-i", "idle"),
    agent("t4", "s-b", "blocked"),
    agent("t5", "s-d", "done"),
    agent("t6", "s-e", "error"),
  );
  let backlog = emptyBacklog("alpha", null);
  for (const session of ["s-w", "s-i", "s-b", "s-d", "s-e"])
    backlog = add(backlog, `Run ${session}`, {
      status: "delegated",
      delegates: [ref(`d${session}`, session)],
    });
  backlog = add(backlog, "Plain work");
  host.files.set(DOC, JSON.stringify(backlog));
  const { render } = await mount();
  const root = render();
  expect(["i1", "i2", "i3", "i4", "i5"].map((id) => lineOf(root, id))).toEqual([
    ["working", "#3b82f6"],
    ["idle", "#737373"],
    ["blocked", "#ef4444"],
    ["done", "#22c55e"],
    ["error", "#ef4444"],
  ]);
  expect(text(get(root, "item-i1"))).toBe("i1 Run s-w working");
  expect(ids(root, "ref-")).toEqual([]);
  expect(ids(root, "item-i6")).toEqual(["item-i6"]);
  expect([get(root, "item-i1").styles.h, get(root, "item-i6").styles.h]).toEqual([32, 32]);
  expect(get(root, "alpha-group-delegated-body").styles.h).toBe(5 * 32);
});

test("with two or more delegates, shows the most urgent state and the count", async () => {
  focusDomain("alpha");
  host.terminals.push(
    agent("t2", "s-w", "working"),
    agent("t3", "s-i", "idle"),
    agent("t4", "s-b", "blocked"),
  );
  let backlog = add(emptyBacklog("alpha", null), "Fan out", {
    status: "delegated",
    delegates: [ref("a", "s-w"), ref("b", "s-i"), ref("c", "s-b")],
  });
  backlog = add(backlog, "Pair", {
    status: "delegated",
    delegates: [ref("d", "s-i"), ref("e", "s-w")],
  });
  host.files.set(DOC, JSON.stringify(backlog));
  const { render } = await mount();
  const root = render();
  expect([lineOf(root, "i1"), lineOf(root, "i2")]).toEqual([
    ["blocked ×3", "#ef4444"],
    ["working ×2", "#3b82f6"],
  ]);
});

test("shows a delegate with an ended record as ended and one with neither as gone", async () => {
  focusDomain("alpha");
  let backlog = add(emptyBacklog("alpha", null), "Finished work", {
    status: "delegated",
    delegates: [ref("closer", "s-end")],
  });
  backlog = add(backlog, "Lost work", {
    status: "delegated",
    delegates: [ref("lost", "s-lost")],
  });
  const original = JSON.stringify(backlog);
  host.files.set(DOC, original);
  const record = JSON.stringify({
    name: "closer",
    session: "s-end",
    ended_at: "2026-11-16T08:00:00.000Z",
  });
  host.files.set(`${ENDED}/s-end.json`, record);
  const { render } = await mount();
  const root = render();
  expect([lineOf(root, "i1"), lineOf(root, "i2")]).toEqual([
    ["ended", "#737373"],
    ["gone", "#eab308"],
  ]);
  expect(host.reads.filter((path) => path.startsWith(ENDED))).toEqual([
    `${ENDED}/s-end.json`,
    `${ENDED}/s-lost.json`,
  ]);
  expect([...host.files.entries()]).toEqual([
    [DOC, original],
    [`${ENDED}/s-end.json`, record],
  ]);
  expect([host.execs, host.runs]).toEqual([[], []]);
});

test("looks up the ended record once a delegate's terminal goes away", async () => {
  focusDomain("alpha");
  host.terminals.push(agent("t2", "s-w", "working"));
  host.files.set(
    DOC,
    JSON.stringify(
      add(emptyBacklog("alpha", null), "Running work", {
        status: "delegated",
        delegates: [ref("runner", "s-w")],
      }),
    ),
  );
  const { ctx, render } = await mount();
  expect(lineOf(render(), "i1")).toEqual(["working", "#3b82f6"]);
  host.terminals = host.terminals.filter((terminal) => terminal.address !== "t2");
  host.files.set(`${ENDED}/s-w.json`, JSON.stringify({ ended_at: "2026-11-17T10:00:00.000Z" }));
  expect(lineOf(render(), "i1")).toEqual(["gone", "#eab308"]);
  ctx.tick(1_000);
  await settle();
  expect(lineOf(render(), "i1")).toEqual(["ended", "#737373"]);
  ctx.tick(1_000);
  await settle();
  expect(host.reads.filter((path) => path.startsWith(ENDED))).toEqual([`${ENDED}/s-w.json`]);
});

test("draws no row for a child terminal under a delegate, whose own state names the item's", async () => {
  focusDomain("alpha");
  host.terminals.push(
    agent("t2", "s-impl", "idle"),
    agent("t3", "s-review", "blocked", { name: "review", parent: "t2" }),
  );
  host.files.set(
    DOC,
    JSON.stringify(
      add(emptyBacklog("alpha", null), "Build it", {
        status: "delegated",
        delegates: [ref("impl", "s-impl")],
      }),
    ),
  );
  const { render } = await mount();
  const root = render();
  expect(ids(get(root, "alpha-group-delegated-body"), "")).toEqual([
    "alpha-group-delegated-body",
    "item-i1",
    "delegates-i1",
  ]);
  expect(lineOf(root, "i1")).toEqual(["idle", "#737373"]);
  expect(get(root, "alpha-group-delegated-body").styles.h).toBe(32);
  expect(ids(root, "unfiled")).toEqual([]);
});

test("lists live domain terminals no item names under Unfiled delegates", async () => {
  focusDomain("alpha");
  host.terminals.push(
    agent("t2", "s-old", "idle", { name: "old-impl" }),
    agent("t3", "s-old-review", "blocked", { name: "old-review", parent: "t2" }),
    agent("t4", "s-other", "working", {
      name: "elsewhere",
      labels: { "fleet.domain": "beta", "fleet.session": "s-other" },
    }),
    agent("t5", "s-done", "done", { state: "finished" }),
  );
  host.files.set(DOC, JSON.stringify(add(emptyBacklog("alpha", null), "Base work")));
  const { render } = await mount();
  const root = render();
  expect(text(get(root, "unfiled-header"))).toBe("Unfiled delegates");
  expect(ids(get(root, "unfiled"), "term-")).toEqual(["term-t2", "term-t3"]);
  expect(text(get(root, "term-t2"))).toBe("old-impl idle");
  expect([statusOf(root, "term-t3"), get(root, "term-t3").styles.pl]).toEqual([
    ["blocked", "#ef4444"],
    24,
  ]);
  expect(trail(root)).toBe("⌂ › alpha");
});

test("shows each delegate's live status on the item's detail screen", async () => {
  focusDomain("alpha");
  host.terminals.push(agent("t2", "s-w", "blocked"));
  host.files.set(
    DOC,
    JSON.stringify(
      add(emptyBacklog("alpha", null), "Blocked work", {
        status: "delegated",
        delegates: [ref("runner", "s-w")],
      }),
    ),
  );
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  expect(text(get(render(), "delegate-s-w"))).toBe(
    "runner blocked Session ID s-w Brief /briefs/runner.md Report /reports/runner.md",
  );
});

test("shows the machine beside a remote delegate on the detail screen and under Unfiled", async () => {
  focusDomain("alpha");
  host.terminals.push(
    agent("strix/t2", "s-w", "working"),
    agent("strix/t7", "s-loose", "idle", { name: "loose-impl", parent: undefined }),
    agent("t3", "s-here", "idle", { name: "here-impl", parent: undefined }),
  );
  host.files.set(
    DOC,
    JSON.stringify(
      add(emptyBacklog("alpha", null), "Remote work", {
        status: "delegated",
        delegates: [
          { ...ref("runner", "s-w"), machine: "strix" },
          { ...ref("parked", "s-gone"), machine: "nigelsheldon" },
          ref("local", "s-local"),
        ],
      }),
    ),
  );
  const { ctx, render } = await mount();
  const listing = render();
  expect([text(get(listing, "term-strix/t7")), text(get(listing, "term-t3"))]).toEqual([
    "loose-impl strix idle",
    "here-impl idle",
  ]);
  get(listing, "item-i1").click!({}, ctx.cx);
  const detail = render();
  expect(
    ["delegate-s-w", "delegate-s-gone", "delegate-s-local"].map((id) => text(get(detail, id))),
  ).toEqual([
    "runner strix working Session ID s-w Brief /briefs/runner.md Report /reports/runner.md",
    "parked nigelsheldon gone Session ID s-gone Brief /briefs/parked.md Report /reports/parked.md",
    "local gone Session ID s-local Brief /briefs/local.md Report /reports/local.md",
  ]);
});

test("wraps long finding metadata values within the panel width", async () => {
  focusDomain("alpha");
  const title = "A long finding title that wraps instead of pushing beyond the panel width";
  const detail =
    "The failure only appears after the coordinator reloads a large document while another panel is open";
  const path =
    "plugins/coordinate/herdr/src/mods/panel/src/mods/panel/a-long-path-that-should-wrap.ts";
  const original = withFindings();
  const backlog: Backlog = {
    ...original,
    findings: original.findings.map((finding) =>
      finding.id === "f3" ? { ...finding, title, detail, path } : finding,
    ),
  };
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f3").click!({}, ctx.cx);
  const root = render();

  expect([
    text(get(root, "finding-title")),
    text(get(root, "fact-detail")),
    text(get(root, "fact-path")),
  ]).toEqual([`f3 ${title}`, `Detail ${detail}`, `Path ${path}`]);
  expect(get(root, "fact-detail-values").styles).toMatchObject({ w_full: true, min_w_0: true });
  expect(get(root, "fact-detail-value-0").styles).toMatchObject({
    w_full: true,
    min_w_0: true,
  });
  expect(get(root, "fact-path-value-0").styles).toMatchObject({
    w_full: true,
    min_w_0: true,
  });
  expect((get(root, "finding-title").nodes[1] as Node).styles).toMatchObject({
    flex_1: true,
    min_w_0: true,
  });
});

test("finding detail links back to Findings, and its origin opens the item", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withFindings()));
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f3").click!({}, ctx.cx);
  let root = render();
  expect(ids(root, "screen-finding")).toEqual(["screen-finding"]);
  expect(get(root, "screen-list").styles.invisible).toBe(true);
  expect(trail(root)).toBe("⌂ › alpha › Findings › f3");
  expect(text(get(root, "finding-title"))).toBe("f3 Share the validator");
  expect(ids(root, "finding-title-")).toEqual([]);
  expect(ids(root, "finding-").filter((id) => id.endsWith("-header"))).toEqual([
    "finding-state-header",
    "finding-facts-header",
  ]);
  expect([
    text(get(root, "finding-state-header")),
    text(get(root, "finding-state")),
    get(root, "finding-status").styles.text_color,
  ]).toEqual(["Status", "Open", "#737373"]);
  expect(
    ["fact-kind", "fact-detail", "fact-path", "fact-origin"].map((id) => text(get(root, id))),
  ).toEqual(["Kind Opportunity", "Detail None", "Path None", "Origin ◆ i1 Base work"]);
  expect([ids(root, "fact-outcome"), ids(root, "fact-closed")]).toEqual([[], []]);
  press(root, "crumb-findings", ctx.cx);
  root = render();
  expect([ids(root, "screen-finding"), ids(root, "screen-page"), trail(root)]).toEqual([
    [],
    ["screen-page"],
    "⌂ › alpha › Findings",
  ]);
  expect(text(get(root, "findings-opportunity"))).toContain("f3 Share the validator");
  get(root, "finding-f3").click!({}, ctx.cx);
  root = render();
  expect(trail(root)).toBe("⌂ › alpha › Findings › f3");
  get(root, "fact-origin-link").click!({}, ctx.cx);
  root = render();
  expect([ids(root, "screen-finding"), ids(root, "screen-item")]).toEqual([[], ["screen-item"]]);
  expect(trail(root)).toBe("⌂ › alpha › i1");
});

test("the domain crumb returns from a finding detail to the domain list", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withFindings()));
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f3").click!({}, ctx.cx);
  let root = render();
  expect(trail(root)).toBe("⌂ › alpha › Findings › f3");
  press(root, "crumb-domain-alpha", ctx.cx);
  root = render();
  expect([
    ids(root, "screen-finding"),
    ids(root, "screen-page"),
    ids(root, "item-"),
    trail(root),
  ]).toEqual([[], [], ["item-i1"], "⌂ › alpha"]);
  expect(ids(root, "finding-")).toEqual([]);
});

const cliPrefix = [
  "/usr/bin/env",
  "-u",
  "HC_TERMINAL_ID",
  "bun",
  "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
];
const findingExecs = () =>
  host.execs
    .filter(({ args }) => args.includes("finding"))
    .map(({ command, args }) => [command, ...args]);
const openFindingDetail = async (id: string) => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withFindings()));
  const mounted = await mount();
  openPage(mounted.render(), "findings", mounted.ctx.cx);
  get(mounted.render(), `finding-${id}`).click!({}, mounted.ctx.cx);
  return mounted;
};

test("an open finding's detail has Approve then Dismiss in one right-aligned row below its facts", async () => {
  const { render } = await openFindingDetail("f3");
  const root = render();
  expect(ids(root, "finding-actions")).toEqual([
    "finding-actions",
    "finding-actions-approve",
    "finding-actions-dismiss",
  ]);
  expect([
    text(get(root, "finding-actions-approve")),
    text(get(root, "finding-actions-dismiss")),
  ]).toEqual(["Approve", "Dismiss"]);
  expect(get(root, "finding-actions").styles.justify_end).toBe(true);
  expect(get(root, "finding-actions-dismiss").styles.bg).toBe(theme().raised);
  expect(ids(root, "finding-action-error")).toEqual([]);
});

test("Approve promotes the finding through the CLI with the exact arguments, then shows it promoted with a link to the new item", async () => {
  const { ctx, render } = await openFindingDetail("f3");
  const promoted = promoteFinding(withFindings(), { id: "f3", title: undefined, now: NOW });
  if (!promoted.ok) throw new Error(promoted.reason);
  host.files.set(DOC, JSON.stringify(promoted.backlog));
  get(render(), "finding-actions-approve").click!({}, ctx.cx);
  const busy = render();
  expect([
    text(get(busy, "finding-actions-approve")),
    get(busy, "finding-actions-approve").click,
    get(busy, "finding-actions-dismiss").click,
  ]).toEqual(["Approving…", undefined, undefined]);
  await settle();
  expect(findingExecs()).toEqual([
    [...cliPrefix, "finding", "promote", "--domain", "alpha", "--", "f3"],
  ]);
  let root = render();
  expect([
    text(get(root, "finding-status")),
    get(root, "finding-status").styles.text_color,
    text(get(root, "finding-state")),
    ids(root, "fact-outcome"),
    ids(root, "finding-actions"),
  ]).toEqual(["Promoted", theme().ansi4, "Promoted ◆ i5 Share the validator", [], []]);
  get(root, "finding-promoted-link").click!({}, ctx.cx);
  root = render();
  expect([ids(root, "screen-finding"), ids(root, "screen-item")]).toEqual([[], ["screen-item"]]);
  expect(trail(root)).toBe("⌂ › alpha › i5");
});

// Open a finding's detail, then close it in the document the watcher reports changed.
const closeOpenFinding = async (id: string, outcome: string) => {
  const mounted = await openFindingDetail(id);
  const closed = closeFinding(withFindings(), { id, outcome, dismissed: false, now: NOW });
  if (!closed.ok) throw new Error(closed.reason);
  host.files.set(DOC, JSON.stringify(closed.backlog));
  backlogWatch()!.fire([DOC]);
  await settle();
  return mounted;
};

test("a promoted finding's long item title wraps beside its status", async () => {
  const title =
    "A promoted item whose title is long enough to wrap across several lines of the panel";
  const { render } = await openFindingDetail("f2");
  const closed = closeFinding(add(withFindings(), title), {
    id: "f2",
    outcome: "promoted to i5",
    dismissed: false,
    now: NOW,
  });
  if (!closed.ok) throw new Error(closed.reason);
  host.files.set(DOC, JSON.stringify(closed.backlog));
  backlogWatch()!.fire([DOC]);
  await settle();
  const root = render();
  expect(text(get(root, "finding-state"))).toBe("Promoted ◆ i5 A promoted item whose…");
  expect(get(root, "finding-state-line").styles).toMatchObject({ w_full: true, min_w_0: true });
  expect(get(root, "finding-status").styles.flex_none).toBe(true);
  expect(get(root, "finding-promoted").styles).toMatchObject({ flex_1: true, min_w_0: true });
});

test("a finding acted on another way keeps Acted on with its Outcome and no item beside its status", async () => {
  const { render } = await closeOpenFinding("f2", "fixed");
  const root = render();
  expect([
    text(get(root, "finding-status")),
    get(root, "finding-status").styles.text_color,
    text(get(root, "finding-state")),
    text(get(root, "fact-outcome")),
    ids(root, "finding-promoted-link"),
  ]).toEqual(["Acted on", theme().ansi2, "Acted on", "Outcome fixed", []]);
});

test("a finding promoted into an item the document no longer has shows the bare item id", async () => {
  const { render } = await closeOpenFinding("f2", "promoted to i9");
  const root = render();
  expect([
    text(get(root, "finding-status")),
    text(get(root, "finding-state")),
    ids(root, "finding-promoted-link"),
    ids(root, "fact-outcome"),
  ]).toEqual(["Promoted", "Promoted i9", [], []]);
});

test("Dismiss closes the finding as dismissed through the CLI with the exact arguments", async () => {
  const { ctx, render } = await openFindingDetail("f2");
  const dismissed = closeFinding(withFindings(), {
    id: "f2",
    outcome: "Dismissed from the Backlog panel",
    dismissed: true,
    now: NOW,
  });
  if (!dismissed.ok) throw new Error(dismissed.reason);
  host.files.set(DOC, JSON.stringify(dismissed.backlog));
  get(render(), "finding-actions-dismiss").click!({}, ctx.cx);
  expect(text(get(render(), "finding-actions-dismiss"))).toBe("Dismissing…");
  await settle();
  expect(findingExecs()).toEqual([
    [
      ...cliPrefix,
      "finding",
      "close",
      "--domain",
      "alpha",
      "--dismissed",
      "--outcome",
      "Dismissed from the Backlog panel",
      "--",
      "f2",
    ],
  ]);
  const root = render();
  expect([
    text(get(root, "finding-status")),
    text(get(root, "fact-outcome")),
    ids(root, "finding-actions"),
  ]).toEqual(["Dismissed", "Outcome Dismissed from the Backlog panel", []]);
});

test("a refused Approve shows the CLI's message below the actions and keeps both enabled", async () => {
  const { ctx, render } = await openFindingDetail("f3");
  host.execExit = { code: 1, stdout: "", stderr: "refused: f3 is already acted" };
  get(render(), "finding-actions-approve").click!({}, ctx.cx);
  await settle();
  const root = render();
  expect(text(get(root, "finding-action-error"))).toBe("refused: f3 is already acted");
  expect([
    text(get(root, "finding-actions-approve")),
    typeof get(root, "finding-actions-approve").click,
    typeof get(root, "finding-actions-dismiss").click,
  ]).toEqual(["Approve", "function", "function"]);
});

test("while one finding's action runs, another finding's Approve and Dismiss are inert", async () => {
  const { ctx, render } = await openFindingDetail("f3");
  get(render(), "finding-actions-approve").click!({}, ctx.cx);
  press(render(), "crumb-findings", ctx.cx);
  get(render(), "finding-f2").click!({}, ctx.cx);
  const root = render();
  expect([
    text(get(root, "finding-actions-approve")),
    get(root, "finding-actions-approve").click,
    get(root, "finding-actions-dismiss").click,
  ]).toEqual(["Approve", undefined, undefined]);
  await settle();
});

test("a finding action's error stays on its finding", async () => {
  const { ctx, render } = await openFindingDetail("f3");
  host.execExit = { code: 1, stdout: "", stderr: "refused: f3 is already acted" };
  get(render(), "finding-actions-dismiss").click!({}, ctx.cx);
  await settle();
  press(render(), "crumb-findings", ctx.cx);
  get(render(), "finding-f2").click!({}, ctx.cx);
  expect(ids(render(), "finding-action-error")).toEqual([]);
});

const statusExecs = () =>
  host.execs
    .filter(({ args }) => args.includes("update"))
    .map(({ command, args }) => [command, ...args]);
const withStatus = (backlog: Backlog, id: string, status: Item["status"]): Backlog => {
  const updated = updateItem(backlog, {
    id,
    status,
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
    now: NOW,
  });
  if (!updated.ok) throw new Error(updated.reason);
  return updated.backlog;
};
const openStatusDetail = async (id: string) => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const mounted = await mount();
  openDetail(mounted.view, id, mounted.ctx.cx);
  return mounted;
};

// Drive the controlled Popover callback recorded by the renderer, as native press/dismiss do.
const setStatusMenuOpen = (root: Node, open: boolean, cx: unknown) =>
  (get(root, "item-status-menu").styles.on_open_change as (open: boolean, cx: unknown) => void)(
    open,
    cx,
  );

test("the full-width item footer sits outside the detail scroll, with an upward status Popover", async () => {
  const { ctx, render } = await openStatusDetail("i6");
  const root = render();
  const footer = get(root, "item-footer");
  expect(get(root, "coordinate-panel").children.at(-1)).toBe(footer);
  expect(footer.styles).toMatchObject({ flex_none: true, w_full: true });
  expect(get(root, "detail-scroll").styles.overflow_y_scroll).toBe(true);
  expect(ids(get(root, "screen-item"), "item-actions")).toEqual([]);
  expect(ids(footer, "item-actions")).toEqual([
    "item-actions",
    "item-actions-start",
    "item-actions-status",
  ]);
  expect(get(footer, "item-status-menu").styles).toMatchObject({
    ctor: "item-status-menu",
    anchor: "bottom_right",
    open: false,
  });
  expect(get(footer, "item-actions-status").click).toBe(undefined);
  expect(ids(footer, "item-status-options")).toEqual([]);

  const measure = get(root, "detail-scroll-frame").styles.on_size_change as (
    size: { width: number; height: number },
    cx: unknown,
  ) => void;
  measure({ width: 300, height: 160 }, ctx.cx);
  setStatusMenuOpen(render(), true, ctx.cx);
  const open = render();
  const menu = get(get(open, "item-footer"), "item-status-menu");
  const choices = get(menu, "item-status-options");
  expect(menu.styles.open).toBe(true);
  expect(choices.styles).toMatchObject({ max_h: 80, overflow_y_scrollbar: true });
  expect(ids(choices, "item-status-option-")).toEqual([
    "item-status-option-open",
    "item-status-option-building",
    "item-status-option-in-review",
    "item-status-option-dismissed",
  ]);
  expect(
    ["open", "building", "in-review", "dismissed"].map((status) =>
      text(get(choices, `item-status-option-${status}`)),
    ),
  ).toEqual(["Open", "Building", "In review", "Dismissed"]);
  expect(ids(get(open, "screen-item"), "item-status-options")).toEqual([]);
  setStatusMenuOpen(open, false, ctx.cx);
  expect(ids(render(), "item-status-options")).toEqual([]);
});

test("done and dismissed items keep both footer actions visibly disabled", async () => {
  const { ctx, view, render } = await openStatusDetail("i7");
  for (const id of ["i7", "i8"]) {
    openDetail(view, id, ctx.cx);
    const footer = get(render(), "item-footer");
    const start = get(footer, "item-actions-start");
    const status = get(footer, "item-actions-status");
    expect([text(start), start.styles.disabled, start.click]).toEqual(["Start", true, undefined]);
    expect([text(status), status.styles.disabled, status.click]).toEqual([
      "Change status",
      true,
      undefined,
    ]);
    expect(ids(footer, "item-status-menu")).toEqual([]);
    expect(ids(footer, "item-start-note")).toEqual([]);
  }
});

test("choosing a status runs item update with the exact arguments, then reloads to show it", async () => {
  const { ctx, render } = await openStatusDetail("i6");
  setStatusMenuOpen(render(), true, ctx.cx);
  host.files.set(DOC, JSON.stringify(withStatus(everyStatus(), "i6", "open")));
  get(render(), "item-status-option-open").click!({}, ctx.cx);
  const busy = render();
  expect([
    text(get(busy, "item-actions-status")),
    get(busy, "item-actions-status").click,
    ids(busy, "item-status-option-"),
  ]).toEqual(["Moving to Open…", undefined, []]);
  await settle();
  expect(statusExecs()).toEqual([
    [...cliPrefix, "item", "update", "--domain", "alpha", "--status", "open", "--", "i6"],
  ]);
  const root = render();
  expect([
    text(get(root, "detail-status")),
    text(get(root, "item-actions-status")),
    ids(root, "item-status-error"),
  ]).toEqual(["Open", "Change status", []]);
  setStatusMenuOpen(root, true, ctx.cx);
  expect(ids(render(), "item-status-option-")).toEqual([
    "item-status-option-building",
    "item-status-option-in-review",
    "item-status-option-parked",
    "item-status-option-dismissed",
  ]);
});

test("choosing Dismissed closes through the CLI with an outcome, and reloads the closed detail", async () => {
  const { ctx, render } = await openStatusDetail("i6");
  setStatusMenuOpen(render(), true, ctx.cx);
  const closed = closeItem(everyStatus(), {
    id: "i6",
    outcome: "Dismissed from item detail",
    dismissed: true,
    now: NOW,
  });
  if (!closed.ok) throw new Error(closed.reason);
  host.files.set(DOC, JSON.stringify(closed.backlog));
  get(render(), "item-status-option-dismissed").click!({}, ctx.cx);
  const busy = render();
  expect(text(get(busy, "item-actions-status"))).toBe("Moving to Dismissed…");
  expect(ids(busy, "item-status-options")).toEqual([]);
  await settle();
  expect(
    host.execs
      .filter(({ args }) => args.includes("close"))
      .map(({ command, args }) => [command, ...args]),
  ).toEqual([
    [
      ...cliPrefix,
      "item",
      "close",
      "--domain",
      "alpha",
      "--dismissed",
      "--outcome",
      "Dismissed from item detail",
      "--",
      "i6",
    ],
  ]);
  expect(statusExecs()).toEqual([]);
  const root = render();
  expect(text(get(root, "detail-status"))).toBe("Dismissed");
  expect(text(get(root, "fact-outcome"))).toBe("Outcome Dismissed from item detail");
  expect(get(root, "item-actions-status").styles.disabled).toBe(true);
  expect(ids(root, "item-status-menu")).toEqual([]);
});

const startExecs = () =>
  host.execs
    .filter(({ args }) => args.includes("start"))
    .map(({ command, args }) => [command, ...args]);
const withStart = (backlog: Backlog, id: string): Backlog => {
  const started = requestStart(backlog, { id, now: NOW });
  if (!started.ok) throw new Error(started.reason);
  return started.backlog;
};

test("Start is visible but inert when delegated, while Change status remains available", async () => {
  const { ctx, view, render } = await openStatusDetail("i3");
  const delegated = render();
  const disabledStart = get(delegated, "item-actions-start");
  expect([text(disabledStart), disabledStart.styles.disabled, disabledStart.click]).toEqual([
    "Start",
    true,
    undefined,
  ]);
  expect(ids(delegated, "item-start-note")).toEqual([]);
  expect(get(delegated, "item-actions-status").styles.disabled).toBe(false);
  openDetail(view, "i6", ctx.cx);
  const root = render();
  expect([
    text(get(root, "item-actions-start")),
    get(root, "item-actions-start").styles.bg,
    typeof get(root, "item-actions-start").click,
  ]).toEqual(["Start", theme().solid, "function"]);
});

test("Start runs item start with the exact arguments, shows Starting…, then returns to the domain", async () => {
  const { ctx, view, render } = await openStatusDetail("i6");
  host.files.set(DOC, JSON.stringify(withStart(everyStatus(), "i6")));
  get(render(), "item-actions-start").click!({}, ctx.cx);
  const busy = render();
  expect([
    text(get(busy, "item-actions-start")),
    get(busy, "item-actions-start").click,
    get(busy, "item-actions-status").styles.disabled,
  ]).toEqual(["Starting…", undefined, true]);
  await settle();
  expect(startExecs()).toEqual([[...cliPrefix, "item", "start", "--domain", "alpha", "--", "i6"]]);
  expect([view.shownScreen(), view.history.back.at(-1), view.history.forward]).toEqual([
    { kind: "domain", domain: "alpha" },
    { kind: "item", domain: "alpha", id: "i6" },
    [],
  ]);
  expect(ids(render(), "starting-i6")).toEqual(["starting-i6"]);
  view.stepHistory("back", ctx.cx as never);
  await settle();
  const root = render();
  expect([
    text(get(root, "item-actions-start")),
    get(root, "item-actions-start").click,
    get(root, "item-actions-start").styles.bg,
    text(get(root, "fact-start")),
    get(root, "item-actions-status").styles.disabled,
  ]).toEqual([
    "Start requested",
    undefined,
    theme().raised,
    `Start requested ${NOW.slice(0, 10)}`,
    false,
  ]);
});

test("Start sends the optional note inline, empties the field after exit 0, and hides it while pending", async () => {
  const { ctx, view, render } = await openStatusDetail("i6");
  const root = render();
  expect([ids(root, "item-start-note"), get(root, "item-start-note").styles.border_color]).toEqual([
    ["item-start-note"],
    theme().border,
  ]);
  view.startNoteInput!.set_value("  Also cover **logout**  ");
  host.files.set(DOC, JSON.stringify(withStart(everyStatus(), "i6")));
  get(render(), "item-actions-start").click!({}, ctx.cx);
  await settle();
  expect(startExecs()).toEqual([
    [
      ...cliPrefix,
      "item",
      "start",
      "--domain",
      "alpha",
      "--note-md=Also cover **logout**",
      "--",
      "i6",
    ],
  ]);
  expect([view.startNoteInput!.value(), ids(render(), "item-start-note")]).toEqual(["", []]);
});

test("a refused Start keeps the note, and opening another item empties it", async () => {
  const { ctx, view, render } = await openStatusDetail("i6");
  host.execExit = { code: 1, stdout: "", stderr: "refused: no item i6 in alpha" };
  view.startNoteInput!.set_value("keep me");
  get(render(), "item-actions-start").click!({}, ctx.cx);
  await settle();
  host.execExit = undefined;
  expect([text(get(render(), "item-start-error")), view.startNoteInput!.value()]).toEqual([
    "refused: no item i6 in alpha",
    "keep me",
  ]);
  expect(view.shownScreen()).toEqual({ kind: "item", domain: "alpha", id: "i6" });
  openDetail(view, "i1", ctx.cx);
  expect(view.startNoteInput!.value()).toBe("");
});

test("a Start finishing after another screen opened stays on that screen", async () => {
  const { ctx, view, render } = await openStatusDetail("i6");
  host.files.set(DOC, JSON.stringify(withStart(everyStatus(), "i6")));
  get(render(), "item-actions-start").click!({}, ctx.cx);
  openDetail(view, "i1", ctx.cx);
  await settle();
  expect(startExecs()).toEqual([[...cliPrefix, "item", "start", "--domain", "alpha", "--", "i6"]]);
  expect([view.shownScreen(), view.history.back.at(-1)]).toEqual([
    { kind: "item", domain: "alpha", id: "i1" },
    { kind: "item", domain: "alpha", id: "i6" },
  ]);
});

test("a pending start request reads Starting on the item's row and detail until it clears", async () => {
  const { ctx, view, render } = await openStatusDetail("i6");
  host.files.set(DOC, JSON.stringify(withStart(everyStatus(), "i6")));
  backlogWatch()!.fire([DOC]);
  await settle();
  const pending = render();
  const chip = get(pending, "starting-i6");
  expect([
    text(get(pending, "detail-status")),
    get(pending, "detail-status").styles.text_color,
    text(chip),
    chip.styles.text_color,
    ids(get(pending, "alpha-group-parked-body"), "starting-"),
  ]).toEqual(["Starting", "#3b82f6", "Starting", "#3b82f6", ["starting-i6"]]);
  host.files.set(DOC, JSON.stringify(everyStatus()));
  backlogWatch()!.fire([DOC]);
  await settle();
  openDetail(view, "i6", ctx.cx);
  const cleared = render();
  expect([text(get(cleared, "detail-status")), ids(cleared, "starting-")]).toEqual(["Parked", []]);
});

test("a refused Start shows the CLI's message and keeps the button", async () => {
  const { ctx, render } = await openStatusDetail("i6");
  host.execExit = {
    code: 1,
    stdout: "",
    stderr: "refused: i6 is delegated, so there is nothing to start",
  };
  get(render(), "item-actions-start").click!({}, ctx.cx);
  await settle();
  host.execExit = undefined;
  const root = render();
  expect([
    text(get(root, "item-start-error")),
    text(get(root, "item-actions-start")),
    typeof get(root, "item-actions-start").click,
    ids(root, "fact-start"),
  ]).toEqual(["refused: i6 is delegated, so there is nothing to start", "Start", "function", []]);
});

test.each(["building", "dismissed"])(
  "a refused move to %s shows the CLI's message in the footer and keeps the item",
  async (status) => {
    const { ctx, render } = await openStatusDetail("i6");
    host.execExit = { code: 1, stdout: "", stderr: "refused: no item i6 in alpha" };
    setStatusMenuOpen(render(), true, ctx.cx);
    get(render(), `item-status-option-${status}`).click!({}, ctx.cx);
    await settle();
    host.execExit = undefined;
    const root = render();
    const footer = get(root, "item-footer");
    expect([
      text(get(footer, "item-status-error")),
      text(get(root, "detail-status")),
      text(get(footer, "item-actions-status")),
      get(footer, "item-actions-status").styles.disabled,
    ]).toEqual(["refused: no item i6 in alpha", "Parked", "Change status", false]);
  },
);

test("a finding that leaves the document falls back to the lists", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withFindings()));
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f2").click!({}, ctx.cx);
  host.files.set(DOC, JSON.stringify({ ...withFindings(), findings: [] }));
  backlogWatch()!.fire([DOC]);
  await settle();
  const root = render();
  expect([ids(root, "screen-finding"), trail(root)]).toEqual([[], "⌂ › alpha › Findings"]);
});

test("shows a closed item's closing date beside its creation date", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(everyStatus()));
  const { ctx, render } = await mount();
  get(render(), "group-done-toggle").click!({}, ctx.cx);
  get(render(), "item-i7").click!({}, ctx.cx);
  const root = render();
  expect(["fact-created", "fact-closed", "fact-outcome"].map((id) => text(get(root, id)))).toEqual([
    "Created 2026-11-17",
    "Closed 2026-11-17",
    "Outcome wrapped up",
  ]);
});

test("migrates legacy approvals and opens Policies and Boundary from count rows", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      schemaVersion: 1,
      domain: "alpha",
      focus: null,
      legacy: "/old/backlog.md",
      boundary: { owned: ["skills/coordinate", "plugins/coordinate"], adjacent: [] },
      standingYes: [
        { text: "Merge doc fixes", at: NOW },
        { text: "Rebase local branches", at: "2026-11-15T09:00:00.000Z" },
      ],
      items: [],
      findings: [],
      nextId: 1,
    }),
  );
  const { ctx, render } = await mount();
  let root = render();
  expect([text(get(root, "page-policies")), text(get(root, "page-boundary"))]).toEqual([
    "Policies 2",
    "Boundary 2",
  ]);
  expect(ids(root, "policy-")).toEqual([]);
  expect(ids(root, "boundary-")).toEqual([]);

  openPage(root, "policies", ctx.cx);
  root = render();
  expect(trail(root)).toBe("⌂ › alpha › Policies");
  expect(["policy-p1", "policy-p2"].map((id) => text(get(root, id)))).toEqual([
    "Merge doc fixes 2026-11-17",
    "Rebase local branches 2026-11-15",
  ]);
  press(root, "crumb-domain-alpha", ctx.cx);
  root = render();
  expect([ids(root, "screen-page"), trail(root)]).toEqual([[], "⌂ › alpha"]);

  openPage(root, "boundary", ctx.cx);
  root = render();
  expect(trail(root)).toBe("⌂ › alpha › Boundary");
  expect(ids(root, "boundary-")).toEqual([
    "boundary-owned-header",
    "boundary-alpha-owned-add",
    "boundary-owned",
    "boundary-alpha-owned-skills/coordinate",
    "boundary-alpha-owned-plugins/coordinate",
    "boundary-adjacent-header",
    "boundary-alpha-adjacent-add",
    "boundary-adjacent",
    "boundary-alpha-adjacent-empty",
  ]);
  expect(
    ["boundary-owned-header", "boundary-adjacent-header"].map((id) => text(get(root, id))),
  ).toEqual(["Owned +", "Adjacent +"]);
  expect(
    [
      "boundary-alpha-owned-skills/coordinate",
      "boundary-alpha-owned-plugins/coordinate",
      "boundary-alpha-adjacent-empty",
    ].map((id) => text(get(root, id))),
  ).toEqual(["skills/coordinate", "plugins/coordinate", "None"]);
});

test("shows each owned path's machine checkouts beside it", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      boundary: {
        owned: ["/repo", "/docs"],
        adjacent: [],
        checkouts: { "/repo": { strix: "/home/me/repo", nigelsheldon: "/Users/me/repo" } },
      },
    }),
  );
  const { ctx, render } = await mount();
  openPage(render(), "boundary", ctx.cx);
  const root = render();
  expect(ids(root, "boundary-alpha-owned-/")).toEqual([
    "boundary-alpha-owned-/repo",
    "boundary-alpha-owned-/repo-on-nigelsheldon",
    "boundary-alpha-owned-/repo-on-strix",
    "boundary-alpha-owned-/docs",
  ]);
  expect(
    [
      "boundary-alpha-owned-/repo",
      "boundary-alpha-owned-/repo-on-nigelsheldon",
      "boundary-alpha-owned-/repo-on-strix",
      "boundary-alpha-owned-/docs",
    ].map((id) => text(get(root, id))),
  ).toEqual([
    "/repo nigelsheldon: /Users/me/repo strix: /home/me/repo",
    "nigelsheldon: /Users/me/repo",
    "strix: /home/me/repo",
    "/docs",
  ]);
});

test("shows an always-present X on boundary rows and, after Delete?, runs rm with the row path and domain", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      boundary: { owned: ["plugins/coordinate"], adjacent: [] },
    }),
  );
  const { ctx, render } = await mount();
  openPage(render(), "boundary", ctx.cx);
  let root = render();
  expect([
    typeof get(root, "boundary-alpha-owned-plugins/coordinate").styles.on_hover,
    ids(get(root, "edit-chin-boundary-owned-plugins/coordinate"), "").slice(1),
  ]).toEqual([
    "undefined",
    ["delete-boundary-owned-plugins/coordinate", "edit-boundary-owned-plugins/coordinate"],
  ]);
  const remove = get(root, "delete-boundary-owned-plugins/coordinate");
  expect((remove.nodes[0] as Node).styles.asset).toBe("mods/workspace-chrome/x.svg");
  expect(remove.calls).toContain("on_click");
  remove.click!({}, ctx.cx);
  root = render();
  expect([text(get(root, "delete-ask-boundary-owned-plugins/coordinate")), host.execs]).toEqual([
    "Delete?",
    [],
  ]);
  get(root, "delete-confirm-boundary-owned-plugins/coordinate").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    {
      command: "/usr/bin/env",
      args: [
        "-u",
        "HC_TERMINAL_ID",
        "bun",
        "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
        "backlog",
        "boundary",
        "rm",
        "plugins/coordinate",
        "--domain",
        "alpha",
        "--json",
      ],
    },
  ]);
  expect(host.reads).toContain(DOC);
});

test("Escape cancels an inline boundary input", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, render } = await mount();
  openPage(render(), "boundary", ctx.cx);
  get(render(), "boundary-alpha-owned-add").click!({}, ctx.cx);
  const field = get(render(), "boundary-alpha-owned-input");
  const keyDown = (field.nodes[0] as Node).styles.on_key_down;
  if (typeof keyDown !== "function") throw new Error("boundary input has no key handler");
  (keyDown as (event: { keystroke: string }, cx: unknown) => void)({ keystroke: "escape" }, ctx.cx);
  expect(ids(render(), "boundary-alpha-owned-input")).toEqual([]);
  expect(host.execs).toEqual([]);
});

test("opens the Adjacent inline input and adds with --adjacent and the focused domain", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, render } = await mount();
  openPage(render(), "boundary", ctx.cx);
  get(render(), "boundary-alpha-adjacent-add").click!({}, ctx.cx);
  const root = render();
  expect(get(root, "boundary-alpha-adjacent-input")).toBeDefined();
  const input = host.inputs.at(-1)!;
  typeInto(input, "/tmp/new-adjacent-path", ctx.cx);
  input.handlers.get("submit")?.({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    {
      command: "/usr/bin/env",
      args: [
        "-u",
        "HC_TERMINAL_ID",
        "bun",
        "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
        "backlog",
        "boundary",
        "add",
        "/tmp/new-adjacent-path",
        "--adjacent",
        "--domain",
        "alpha",
        "--json",
      ],
    },
  ]);
  expect(host.reads).toContain(DOC);
});

test("shows the boundary CLI refusal on the card and refuses a blank path locally", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, render } = await mount();
  openPage(render(), "boundary", ctx.cx);
  get(render(), "boundary-alpha-owned-add").click!({}, ctx.cx);
  const input = host.inputs.at(-1)!;
  input.handlers.get("submit")?.({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([]);
  expect(text(get(render(), "boundary-alpha-owned-error"))).toBe("refused: path must not be blank");

  typeInto(input, "/tmp/duplicate-boundary-path", ctx.cx);
  host.execExit = { code: 1, stderr: "refused: duplicate path" };
  input.handlers.get("submit")?.({}, ctx.cx);
  await settle();
  expect(host.execs.length).toBe(1);
  expect(text(get(render(), "boundary-alpha-owned-error-/tmp/duplicate-boundary-path"))).toBe(
    "refused: duplicate path",
  );
});

test("shows None on an empty Policies page", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, render } = await mount();
  openPage(render(), "policies", ctx.cx);
  expect(text(get(render(), "policies-empty"))).toBe("None");
});

test("keeps a domain's ended records while another domain's are looked up", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify(
      add(emptyBacklog("alpha", null), "Alpha work", {
        status: "delegated",
        delegates: [ref("closer", "s-a")],
      }),
    ),
  );
  host.files.set(
    `${STATE}/backlogs/beta.json`,
    JSON.stringify(
      add(emptyBacklog("beta", null), "Beta work", {
        status: "delegated",
        delegates: [ref("other", "s-b")],
      }),
    ),
  );
  host.files.set(`${ENDED}/s-a.json`, JSON.stringify({ ended_at: "2026-11-16T08:00:00.000Z" }));
  host.files.set(`${ENDED}/s-b.json`, JSON.stringify({ ended_at: "2026-11-15T08:00:00.000Z" }));
  const { ctx, render } = await mount();
  expect(lineOf(render(), "i1")).toEqual(["ended", "#737373"]);
  focusDomain("beta");
  ctx.tick(1_000);
  await settle();
  expect(lineOf(render(), "i1")).toEqual(["ended", "#737373"]);
  focusDomain("alpha");
  expect(lineOf(render(), "i1")).toEqual(["ended", "#737373"]);
});

const manyItems = (domain: string, count: number) => {
  let backlog = emptyBacklog(domain, null);
  for (let index = 1; index <= count; index++) backlog = add(backlog, `Work ${index}`);
  return backlog;
};

test("reveals item rows ten at a time and resets pagination when the domain changes", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(manyItems("alpha", 25)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(manyItems("beta", 15)));
  const { ctx, render } = await mount();
  let root = render();
  expect([ids(root, "item-").length, ids(root, "load-more-")]).toEqual([
    10,
    ["load-more-group-open"],
  ]);
  get(root, "load-more-group-open").click!({}, ctx.cx);
  root = render();
  expect([ids(root, "item-").length, ids(root, "load-more-")]).toEqual([
    20,
    ["load-more-group-open"],
  ]);
  get(root, "load-more-group-open").click!({}, ctx.cx);
  root = render();
  expect([ids(root, "item-").length, ids(root, "load-more-")]).toEqual([25, []]);

  focusDomain("beta");
  ctx.tick(1_000);
  await settle();
  expect([ids(render(), "item-").length, ids(render(), "load-more-")]).toEqual([
    10,
    ["load-more-group-open"],
  ]);
  focusDomain("alpha");
  ctx.tick(1_000);
  await settle();
  expect([ids(render(), "item-").length, ids(render(), "load-more-")]).toEqual([
    10,
    ["load-more-group-open"],
  ]);
});

test("paginates open findings while leaving closed findings off the Findings page", async () => {
  let backlog = emptyBacklog("alpha", null);
  for (let index = 1; index <= 25; index++) backlog = find(backlog, "issue", `Finding ${index}`);
  const allIds = backlog.findings.map((finding) => finding.id);
  for (const id of allIds.slice(0, 12)) {
    const closed = closeFinding(backlog, {
      id,
      outcome: "fixed",
      dismissed: false,
      now: NOW,
    });
    if (!closed.ok) throw new Error(closed.reason);
    backlog = closed.backlog;
  }
  const openIds = allIds.slice(12).map((id) => `finding-${id}`);
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  let root = render();
  expect([ids(root, "finding-"), ids(root, "load-more-")]).toEqual([
    openIds.slice(0, 10),
    ["load-more-findings-issue"],
  ]);

  get(root, "load-more-findings-issue").click!({}, ctx.cx);
  root = render();
  expect([ids(root, "finding-"), ids(root, "load-more-")]).toEqual([openIds, []]);
});

test("paginates Unfiled delegates while preserving nested rows", async () => {
  focusDomain("alpha");
  host.terminals.push(
    ...Array.from({ length: 9 }, (_, index) => agent(`t${index + 2}`, `s${index + 2}`, "idle")),
    agent("t11", "s11", "idle"),
    agent("t12", "s12", "working", { parent: "t11" }),
  );
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, render } = await mount();
  let root = render();
  expect([ids(get(root, "unfiled"), "term-").length, ids(root, "load-more-")]).toEqual([
    10,
    ["load-more-unfiled"],
  ]);
  get(root, "load-more-unfiled").click!({}, ctx.cx);
  root = render();
  expect([ids(get(root, "unfiled"), "term-").length, ids(root, "load-more-")]).toEqual([11, []]);
});

test("shows a policy's wiki citation beside it", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      policies: [
        { id: "p1", text: "Poll every 5s", at: "2026-11-23", wiki: "poll-interval" },
        { id: "p2", text: "Plain rule", at: "2026-11-23" },
      ],
      nextPolicyId: 3,
    }),
  );
  const { ctx, render } = await mount();
  openPage(render(), "policies", ctx.cx);
  const root = render();
  expect(["policy-p1", "policy-p2"].map((id) => text(get(root, id)))).toEqual([
    "Poll every 5s wiki: [[poll-interval]] 2026-11-23",
    "Plain rule 2026-11-23",
  ]);
  expect(ids(root, "policy-wiki-")).toEqual(["policy-wiki-p1"]);
});

test("paginates Policies ten at a time", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      policies: Array.from({ length: 12 }, (_, index) => ({
        id: `p${index + 1}`,
        text: `Policy ${index + 1}`,
        at: NOW,
      })),
      nextPolicyId: 13,
    }),
  );
  const { ctx, render } = await mount();
  openPage(render(), "policies", ctx.cx);
  let root = render();
  const policyRows = () => ids(root, "policy-");
  expect([policyRows().length, ids(root, "load-more-")]).toEqual([10, ["load-more-policies"]]);
  get(root, "load-more-policies").click!({}, ctx.cx);
  root = render();
  expect([policyRows().length, ids(root, "load-more-")]).toEqual([12, []]);
});

test("shows every domain in listing order without Load more", async () => {
  for (let index = 11; index >= 0; index--) {
    const domain = `domain-${String.fromCharCode(97 + index)}`;
    host.files.set(`${STATE}/backlogs/${domain}.json`, JSON.stringify(emptyBacklog(domain, null)));
  }
  const { render } = await mount();
  const root = render();
  expect(ids(root, "domain-")).toEqual(
    Array.from({ length: 12 }, (_, index) => `domain-domain-${String.fromCharCode(97 + index)}`),
  );
  expect(ids(root, "load-more-")).toEqual([]);
});

test("paginates the Done status group ten rows at a time", async () => {
  let backlog = emptyBacklog("alpha", null);
  for (let index = 1; index <= 12; index++) {
    backlog = add(backlog, `Work ${index}`);
    backlog = close(backlog, `i${index}`, false);
  }
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, render } = await mount();
  get(render(), "group-done-toggle").click!({}, ctx.cx);
  let root = render();
  expect([ids(root, "item-").length, ids(root, "load-more-")]).toEqual([
    10,
    ["load-more-group-done"],
  ]);
  get(root, "load-more-group-done").click!({}, ctx.cx);
  root = render();
  expect([ids(root, "item-").length, ids(root, "load-more-")]).toEqual([12, []]);
});

// Herdr hands an overlay's props to its copy of the mod through props(), not through init: what
// the opener passed, plus the overlay's own id. Mount the copy the way the app starts it.
const dialogPropsFor = (spec: unknown, overlay: string) => ({
  ...(spec as { props: Record<string, unknown> }).props,
  overlay,
});
const mountDialog = (domain: string | undefined) => {
  useRenderer({
    herdr: {
      exec: watchAwareExec,
      props: () => dialogPropsFor(policyDialogSpec(domain), "overlay-1"),
    },
  });
  return mount(true);
};
const harnessPolicyCalls = () => host.execs.filter(({ args }) => args.includes("harness-policy"));
const policyCommandArgs = (args: string[]) => args.slice(args.indexOf("harness-policy"));

test("builds scoped policy CLI commands with revision checks", () => {
  const home = "/Users/test";
  expect(harnessPolicyShowCommand(home, undefined)).toEqual({
    command: "/usr/bin/env",
    args: [
      "-u",
      "HC_TERMINAL_ID",
      "bun",
      `${home}/.claude/skills/coordinate/scripts/coordinate.ts`,
      "harness-policy",
      "show",
      "--json",
    ],
  });
  expect(
    harnessPolicySetCommand(
      home,
      undefined,
      { enabled: [], default: null, machines: ANY_MACHINE, roles: DEFAULT_ROLES },
      4,
    ).args.slice(4),
  ).toEqual([
    "harness-policy",
    "global-set",
    "--enabled",
    "none",
    "--no-default",
    "--machines",
    "any",
    "--no-default-machine",
    "--roles-json",
    JSON.stringify(DEFAULT_ROLES),
    "--expected-revision",
    "4",
    "--json",
  ]);
  expect(
    harnessPolicySetCommand(
      home,
      "alpha",
      {
        enabled: ["pi"],
        default: "pi",
        machines: { enabled: ["nuc", "here"], default: "nuc" },
        roles: DEFAULT_ROLES,
      },
      5,
    ).args.slice(4),
  ).toEqual([
    "harness-policy",
    "domain-set",
    "alpha",
    "--enabled",
    "pi",
    "--default",
    "pi",
    "--machines",
    "nuc,here",
    "--default-machine",
    "nuc",
    "--roles-json",
    JSON.stringify(DEFAULT_ROLES),
    "--expected-revision",
    "5",
    "--json",
  ]);
  expect(harnessPolicyResetCommand(home, "alpha", 6).args.slice(4)).toEqual([
    "harness-policy",
    "domain-reset",
    "alpha",
    "--expected-revision",
    "6",
    "--json",
  ]);
});

test("uses the selected domain's first owned boundary for model discovery", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      boundary: { owned: ["/repo/first", "/repo/second"], adjacent: [] },
    }),
  );
  const { view } = await mount();
  expect([view.policyCwd("alpha"), view.policyCwd(undefined)]).toEqual([
    "/repo/first",
    "/Users/test",
  ]);
});

test("model discovery uses the newly selected domain's first owned boundary", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      boundary: { owned: ["/repo/alpha"], adjacent: [] },
    }),
  );
  host.files.set(
    `${STATE}/backlogs/beta.json`,
    JSON.stringify({
      ...emptyBacklog("beta", null),
      boundary: { owned: ["/repo/beta", "/repo/other"], adjacent: [] },
    }),
  );
  setPolicyOutput(policyOutput({ revision: 4, domain: "alpha" }));
  const { ctx, view } = await mountDialog("alpha");
  view.setPolicyModelMenu("reviewer", "pi", true, ctx.cx);
  await settle();
  view.selectPolicyDomain("beta", ctx.cx);
  setPolicyOutput(policyOutput({ revision: 4, domain: "beta" }));
  await settle();
  view.setPolicyModelMenu("reviewer", "pi", true, ctx.cx);
  await settle();
  expect(policyWrites().filter((args) => args.includes("models"))).toEqual([
    ["harness-policy", "models", "--cwd", "/repo/alpha", "--json"],
    ["harness-policy", "models", "--cwd", "/repo/beta", "--json"],
  ]);
});

test("validates canonical policy views and classifies stale and older CLI errors", () => {
  const global = harnessPolicyOutput(policyOutput(), undefined);
  expect(global?.global).toEqual({ source: "legacy", policy: LEGACY_POLICY });
  const inherited = harnessPolicyOutput(policyOutput({ domain: "alpha" }), "alpha");
  expect(inherited?.domain?.effective).toEqual(LEGACY_POLICY);
  const invalid = JSON.parse(policyOutput()) as {
    global: { policy: PolicySelection };
  };
  invalid.global.policy = { enabled: ["pi"], default: "claude", machines: ANY_MACHINE };
  expect(harnessPolicyOutput(JSON.stringify(invalid), undefined)).toBeUndefined();
  expect(harnessPolicyOutput(policyOutput({ domain: "alpha" }), undefined)).toBeUndefined();
  expect(changedHarnessPolicy([`${STATE}/delegate-harness-policy.json`], STATE)).toBe(true);
  expect(changedHarnessPolicy([`${STATE}/ended/s-a.json`], STATE)).toBe(false);
  expect(
    harnessPolicyFailure({
      code: 1,
      stdout: "",
      stderr: "stale harness policy revision: expected 4, current 5",
    }),
  ).toBe("Policy changed elsewhere. The latest is shown; reapply your change.");
  expect(
    harnessPolicyFailure({ code: 1, stdout: "", stderr: "Unknown command: harness-policy" }),
  ).toBe(
    "The installed Coordinate CLI is too old for harness policy. Update the Coordinate skill, then reopen this panel.",
  );
});

// A role's model picker: the Popover built as `Popover.new(<id>)`, which keeps its id as ctor.
const modelPicker = (root: Parameters<typeof walk>[0], role: string, harness: string) => {
  const found = walk(root).find(
    (node) => node.styles.ctor === `harness-policy-role-${role}-${harness}-picker`,
  );
  if (found === undefined) throw new Error(`no model picker for ${role} ${harness}`);
  return found;
};

// Open or close the policy dialog's scope menu as its Popover does on a press on the trigger or
// a click outside.
const setScopeMenuOpen = (root: Node, open: boolean, cx: unknown) =>
  (
    get(root, "harness-policy-scope-menu").styles.on_open_change as (
      open: boolean,
      cx: unknown,
    ) => void
  )(open, cx);

// Open a role's model picker as its Popover does when the trigger is pressed.
const openModelMenu = (
  root: ReturnType<typeof get>,
  role: string,
  harness: string,
  ctx: { cx: unknown },
) =>
  (modelPicker(root, role, harness).styles.on_open_change as (open: boolean, cx: unknown) => void)(
    true,
    ctx.cx,
  );

// What the CLI is asked to write for a selection, built by the same command the panel uses.
const setArgs = (domain: string | undefined, selection: PolicySelection, revision: number) =>
  policyCommandArgs(
    harnessPolicySetCommand("/Users/test", domain, withMachines(selection), revision).args,
  );
const showArgs = (domain?: string) =>
  domain === undefined
    ? ["harness-policy", "show", "--json"]
    : ["harness-policy", "show", "--domain", domain, "--json"];
const policyWrites = () => harnessPolicyCalls().map(({ args }) => policyCommandArgs(args));

test("the Global pane lists each harness on its own row with a switch, and the default as Make default buttons", async () => {
  setPolicyOutput(policyOutput({ revision: 4 }));
  const { render } = await mountDialog(undefined);
  const root = render();
  expect(text(get(root, "harness-policy-pane-head"))).toBe("HARNESSES Global");
  expect(text(get(root, "harness-policy-source"))).toBe("Legacy defaults");
  expect(ids(root, "harness-policy-row-")).toEqual([
    "harness-policy-row-enabled",
    "harness-policy-row-default",
  ]);
  expect(ids(root, "harness-policy-inherit")).toEqual([]);
  expect(text(get(root, "harness-policy-row-enabled"))).toBe(
    "Enabled harnesses Harnesses delegates may be launched with. A disabled harness is refused, including on resume. Pi Claude Code Codex Unavailable",
  );
  expect(get(root, "harness-policy-enabled-pi").styles.bg).toBe(theme().accent);
  expect(get(root, "harness-policy-enabled-claude").styles.bg).toBe(theme().accent);
  expect(get(root, "harness-policy-enabled-codex").styles.bg).toBe(theme().hover);
  expect(get(root, "harness-policy-enabled-codex").styles.disabled).toBe(true);
  expect(
    ["pi", "claude", "codex"].map(
      (harness) => get(root, `harness-policy-enabled-${harness}`).styles.accessibility_label,
    ),
  ).toEqual(["Pi", "Claude Code", "Codex"]);
  expect(ids(root, "harness-policy-enabled-row-")).toEqual([
    "harness-policy-enabled-row-pi",
    "harness-policy-enabled-row-claude",
    "harness-policy-enabled-row-codex",
  ]);
  expect(text(get(root, "harness-policy-row-default"))).toBe(
    "Default harness Used when a delegate is launched without naming a harness. Only enabled harnesses can be the default. No default Default Pi Make default Claude Code Make default",
  );
  expect(get(root, "harness-policy-default-none").click).toBe(undefined);
  expect(get(root, "harness-policy-default-pi").click).toBeDefined();
});

test("a switch edits the draft only: nothing is written and Save lights up until it is pressed", async () => {
  setPolicyOutput(policyOutput({ revision: 4 }));
  const { ctx, render } = await mountDialog(undefined);
  let root = render();
  expect(get(root, "harness-policy-save").click).toBe(undefined);
  expect(get(root, "harness-policy-save").styles.bg).toBe(theme().raised);
  expect(text(get(root, "harness-policy-source"))).toBe("Legacy defaults");
  flip(get(root, "harness-policy-enabled-pi"), ctx.cx);
  root = render();
  expect(get(root, "harness-policy-enabled-pi").styles.bg).toBe(theme().hover);
  expect(text(get(root, "harness-policy-source"))).toBe("Legacy defaults · Unsaved changes");
  expect(get(root, "harness-policy-save").click).toBeDefined();
  expect(get(root, "harness-policy-save").styles.bg).toBe(theme().solid);
  expect(get(root, "harness-policy-cancel").styles.bg).toBe(theme().raised);
  expect(policyWrites()).toEqual([showArgs()]);
});

test("Save writes the exact selection with the revision it was read at, then shows the saved state and stays open", async () => {
  setPolicyOutput(policyOutput({ revision: 4 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  setPolicyOutput(
    policyOutput({
      revision: 5,
      source: "configured",
      global: { enabled: ["claude"], default: null },
    }),
  );
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites()).toEqual([
    showArgs(),
    setArgs(undefined, { enabled: ["claude"], default: null }, 4),
    showArgs(),
  ]);
  const root = render();
  expect(text(get(root, "harness-policy-source"))).toBe("Global policy");
  expect(get(root, "harness-policy-save").click).toBe(undefined);
  expect(view.harnessPolicyDraft).toBe(undefined);
  expect(closedOverlays).toEqual([]);
});

test("manages roles and per-harness model mappings through the revision-checked CLI", async () => {
  setPolicyOutput(policyOutput({ revision: 4 }));
  const { ctx, view, render } = await mountDialog(undefined);
  get(render(), "harness-policy-nav-agents").click!({}, ctx.cx);
  let root = render();
  expect(ids(root, "harness-policy-role-").filter((id) => !id.includes("-models"))).toContain(
    "harness-policy-role-implementer",
  );

  expect(text(get(root, "harness-policy-role-reviewer"))).toBe(
    "reviewer No description Edit Remove Pi Harness default Claude Code Harness default",
  );
  expect(ids(root, "harness-policy-role-reviewer-pi-options")).toEqual([]);
  openModelMenu(root, "reviewer", "pi", ctx);
  await settle();
  root = render();
  expect(modelPicker(root, "reviewer", "pi").styles.open).toBe(true);
  expect(modelPicker(root, "reviewer", "pi").styles.anchor).toBe("top_right");
  expect(ids(root, "harness-policy-role-reviewer-pi-").filter((id) => id.includes("/"))).toEqual([
    "harness-policy-role-reviewer-pi-anthropic/claude-sonnet-4",
    "harness-policy-role-reviewer-pi-openai/gpt-5",
  ]);
  typeInto(view.policyModelFilterInput as never, "GPT", ctx.cx);
  root = render();
  expect(text(get(root, "harness-policy-role-reviewer-pi-list"))).toBe("openai/gpt-5");
  typeInto(view.policyModelFilterInput as never, "gemini", ctx.cx);
  expect(text(get(render(), "harness-policy-role-reviewer-pi-list"))).toBe("No models match.");
  typeInto(view.policyModelFilterInput as never, "", ctx.cx);
  root = render();
  expect(policyWrites().filter((args) => args.includes("models"))).toEqual([
    ["harness-policy", "models", "--cwd", "/Users/test", "--json"],
  ]);
  get(root, "harness-policy-role-reviewer-pi-openai/gpt-5").click!({}, ctx.cx);

  root = render();
  get(root, "harness-policy-role-implementer-rename").click!({}, ctx.cx);
  view.policyRoleNameInput!.set_value("builder");
  get(render(), "harness-policy-role-name-submit").click!({}, ctx.cx);
  view.policyRoleNameInput!.set_value("analyst");
  get(render(), "harness-policy-role-name-submit").click!({}, ctx.cx);
  expect(text(get(render(), "harness-policy-role-error"))).toBe(
    "Describe when a coordinator should choose this role.",
  );
  view.policyRoleDescriptionInput!.set_value("Analyzes logs and metrics.");
  get(render(), "harness-policy-role-name-submit").click!({}, ctx.cx);
  expect(text(get(render(), "harness-policy-role-analyst-description"))).toBe(
    "Analyzes logs and metrics.",
  );
  get(render(), "harness-policy-role-retro-remove").click!({}, ctx.cx);

  const roles: PolicyRole[] = [
    { name: "builder", models: {} },
    { name: "reviewer", models: { pi: "openai/gpt-5" } },
    { name: "researcher", models: {} },
    { name: "analyst", description: "Analyzes logs and metrics.", models: {} },
  ];
  setPolicyOutput(
    policyOutput({
      revision: 5,
      source: "configured",
      global: { ...LEGACY_POLICY, roles },
    }),
  );
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites()).toEqual([
    showArgs(),
    ["harness-policy", "models", "--cwd", "/Users/test", "--json"],
    setArgs(undefined, { ...LEGACY_POLICY, roles }, 4),
    showArgs(),
  ]);
  expect(view.harnessPolicyDraft).toBeUndefined();
});

test("turning off the default's harness clears the default in the draft, and only enabled harnesses can be chosen", async () => {
  setPolicyOutput(
    policyOutput({ revision: 2, global: { enabled: ["pi", "claude"], default: "pi" } }),
  );
  const { ctx, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  let root = render();
  expect(text(get(root, "harness-policy-default-none"))).toBe("Default");
  expect(get(root, "harness-policy-default-pi").click).toBe(undefined);
  expect(get(root, "harness-policy-default-claude").click).toBeDefined();
  get(root, "harness-policy-default-claude").click!({}, ctx.cx);
  root = render();
  expect(text(get(root, "harness-policy-default-claude"))).toBe("Default");
  expect(text(get(root, "harness-policy-default-none"))).toBe("Make default");
  get(root, "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites()[1]).toEqual(
    setArgs(undefined, { enabled: ["claude"], default: "claude" }, 2),
  );
});

test("a draft equal to the saved policy is clean again, so Save is inert", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  expect(view.harnessPolicyDraft).toBeDefined();
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  expect(view.policyDirty(undefined)).toBe(false);
  expect(view.harnessPolicyDraft).toBe(undefined);
  expect(get(render(), "harness-policy-save").click).toBe(undefined);
  // With no edits left, a change on disk is not a conflict.
  setPolicyOutput(policyOutput({ revision: 3, source: "configured" }));
  policyWatch()!.fire([`${STATE}/delegate-harness-policy.json`]);
  await settle();
  expect(ids(render(), "harness-policy-failure")).toEqual([]);
  expect(get(render(), "harness-policy-enabled-pi").styles.disabled).toBe(false);
});

test("turning Inherit global on previews the global policy the domain will use", async () => {
  setPolicyOutput(
    policyOutput({
      revision: 10,
      source: "configured",
      domain: "alpha",
      mode: "replace",
      override: { enabled: ["claude"], default: "claude" },
    }),
  );
  const { ctx, render } = await mountDialog("alpha");
  expect(get(render(), "harness-policy-enabled-pi").styles.bg).toBe(theme().hover);
  flip(get(render(), "harness-policy-inherit-toggle"), ctx.cx);
  const root = render();
  expect(get(root, "harness-policy-enabled-pi").styles.bg).toBe(theme().accent);
  expect(text(get(root, "harness-policy-default-none"))).toBe("Default");
  expect(get(root, "harness-policy-enabled-pi").styles.disabled).toBe(true);
});

test("the machine rows edit Any machine, each known machine and the default, and Save sends them", async () => {
  setPolicyOutput(policyOutput({ revision: 4 }));
  const { ctx, render } = await mountDialog(undefined);
  get(render(), "harness-policy-nav-machines").click!({}, ctx.cx);
  let root = render();
  expect(text(get(root, "harness-policy-row-machines"))).toBe(
    "Enabled machines Herdr machines delegates may start on. A disabled machine is refused, including on resume. Any machine here nuc studio unreachable",
  );
  expect(get(root, "harness-policy-machines-any").styles.bg).toBe(theme().accent);
  expect(get(root, "harness-policy-machine-nuc").styles.disabled).toBe(true);
  expect(text(get(root, "harness-policy-default-machine-none"))).toBe("Default");

  flip(get(root, "harness-policy-machines-any"), ctx.cx);
  flip(get(render(), "harness-policy-machine-here"), ctx.cx);
  get(render(), "harness-policy-default-machine-nuc").click!({}, ctx.cx);
  root = render();
  expect(get(root, "harness-policy-machines-any").styles.bg).toBe(theme().hover);
  expect(get(root, "harness-policy-machine-here").styles.bg).toBe(theme().hover);
  expect(get(root, "harness-policy-machine-nuc").styles.bg).toBe(theme().accent);
  expect(text(get(root, "harness-policy-default-machine-nuc"))).toBe("Default");
  expect(text(get(root, "harness-policy-default-machine-here"))).toBe("Make default");
  expect(get(root, "harness-policy-default-machine-here").click).toBe(undefined);

  setPolicyOutput(policyOutput({ revision: 5, source: "configured" }));
  get(root, "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites()).toEqual([
    showArgs(),
    setArgs(
      undefined,
      { ...LEGACY_POLICY, machines: { enabled: ["nuc", "studio"], default: "nuc" } },
      4,
    ),
    showArgs(),
  ]);
});

test("machines Herdr no longer lists are not offered, and a machine edit drops them from the draft", async () => {
  const machines = { enabled: ["here", "gone"], default: "gone" };
  setPolicyOutput(
    policyOutput({ revision: 4, source: "configured", global: { ...LEGACY_POLICY, machines } }),
  );
  const { ctx, render } = await mountDialog(undefined);
  get(render(), "harness-policy-nav-machines").click!({}, ctx.cx);
  const root = render();
  expect(ids(root, "harness-policy-machine-row-")).toEqual([
    "harness-policy-machine-row-here",
    "harness-policy-machine-row-nuc",
    "harness-policy-machine-row-studio",
  ]);
  expect(ids(root, "harness-policy-default-machine-row-")).toEqual([
    "harness-policy-default-machine-row-none",
    "harness-policy-default-machine-row-here",
    "harness-policy-default-machine-row-nuc",
    "harness-policy-default-machine-row-studio",
  ]);
  // An unreachable machine says so beside an inert Make default.
  expect(text(get(root, "harness-policy-default-machine-row-studio"))).toBe(
    "studio unreachable Make default",
  );
  expect(get(root, "harness-policy-default-machine-studio").click).toBe(undefined);
  expect(text(get(root, "harness-policy-default-machine-row-nuc"))).toBe(
    "nuc Not enabled Make default",
  );
  flip(get(root, "harness-policy-machine-nuc"), ctx.cx);
  setPolicyOutput(policyOutput({ revision: 5, source: "configured" }));
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites()[1]).toEqual(
    setArgs(
      undefined,
      { ...LEGACY_POLICY, machines: { enabled: ["here", "nuc"], default: null } },
      4,
    ),
  );
});

test("a domain pane starts inherited: Inherit global is on, the other rows and Save are inert", async () => {
  setPolicyOutput(policyOutput({ revision: 7, domain: "alpha" }));
  const { render } = await mountDialog("alpha");
  const root = render();
  expect(text(get(root, "harness-policy-pane-head"))).toBe("HARNESSES alpha");
  expect(text(get(root, "harness-policy-source"))).toBe("Inherits legacy defaults");
  expect(ids(root, "harness-policy-row-")).toEqual([
    "harness-policy-row-inherit",
    "harness-policy-row-enabled",
    "harness-policy-row-default",
  ]);
  expect(ids(root, "harness-policy-machines")).toEqual([]);
  expect(ids(root, "harness-policy-default-machine")).toEqual([]);
  expect(get(root, "harness-policy-inherit-toggle").styles.bg).toBe(theme().accent);
  expect(get(root, "harness-policy-enabled-pi").styles.disabled).toBe(true);
  expect(get(root, "harness-policy-default-pi").click).toBe(undefined);
  expect(get(root, "harness-policy-save").click).toBe(undefined);
});

test("Inherit global is part of the draft: off then Save is a domain-set seeded from the effective policy, on then Save a domain-reset", async () => {
  setPolicyOutput(policyOutput({ revision: 7, domain: "alpha" }));
  const { ctx, render } = await mountDialog("alpha");
  flip(get(render(), "harness-policy-inherit-toggle"), ctx.cx);
  let root = render();
  expect(text(get(root, "harness-policy-source"))).toBe("Domain override · Unsaved changes");
  expect(get(root, "harness-policy-enabled-pi").styles.disabled).toBe(false);
  expect(policyWrites()).toEqual([showArgs("alpha")]);
  setPolicyOutput(
    policyOutput({
      revision: 8,
      source: "configured",
      domain: "alpha",
      mode: "replace",
      override: LEGACY_POLICY,
    }),
  );
  get(root, "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites()).toEqual([
    showArgs("alpha"),
    setArgs("alpha", LEGACY_POLICY, 7),
    showArgs("alpha"),
  ]);
  root = render();
  expect(text(get(root, "harness-policy-source"))).toBe("Domain override");
  expect(get(root, "harness-policy-inherit-toggle").styles.bg).toBe(theme().hover);

  flip(get(root, "harness-policy-inherit-toggle"), ctx.cx);
  setPolicyOutput(policyOutput({ revision: 9, source: "configured", domain: "alpha" }));
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites().slice(3)).toEqual([
    ["harness-policy", "domain-reset", "alpha", "--expected-revision", "8", "--json"],
    showArgs("alpha"),
  ]);
  expect(text(get(render(), "harness-policy-source"))).toBe("Inherits global policy");
});

test("a domain override's switches are saved as the domain's own selection", async () => {
  setPolicyOutput(
    policyOutput({
      revision: 10,
      source: "configured",
      domain: "alpha",
      mode: "replace",
      override: { enabled: ["claude"], default: "claude" },
    }),
  );
  const { ctx, render } = await mountDialog("alpha");
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites()[1]).toEqual(
    setArgs("alpha", { enabled: ["pi", "claude"], default: "claude" }, 10),
  );
});

test("a refused save shows the CLI's message inline, keeps the draft and offers Reload", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  setPolicyOutput("", 1, "refused: policy default must be enabled");
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  let root = render();
  expect(text(get(root, "harness-policy-failure"))).toBe("refused: policy default must be enabled");
  expect(text(get(root, "harness-policy-reload"))).toBe("Reload policy");
  for (const nav of ["harness-policy-nav-agents", "harness-policy-nav-machines"]) {
    get(root, nav).click!({}, ctx.cx);
    root = render();
    expect(text(get(root, "harness-policy-failure"))).toBe(
      "refused: policy default must be enabled",
    );
    expect(get(root, "harness-policy-reload").click).toBeDefined();
  }
  get(root, "harness-policy-nav-harness").click!({}, ctx.cx);
  root = render();
  expect(get(root, "harness-policy-enabled-pi").styles.bg).toBe(theme().hover);
  expect(view.policyDirty(undefined)).toBe(true);
  expect(get(root, "harness-policy-save").click).toBeDefined();
});

test("a stale save rereads the policy, marks the draft stale and Reload discards it", async () => {
  setPolicyOutput(policyOutput({ revision: 3 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  setPolicyOutput("", 1, "stale harness policy revision: expected 3, current 4");
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  setPolicyOutput(
    policyOutput({ revision: 4, source: "configured", global: { enabled: ["pi"], default: null } }),
  );
  await settle();
  const root = render();
  expect(text(get(root, "harness-policy-failure"))).toBe(
    "Policy changed while you were editing. Reload to discard your changes, then make them again.",
  );
  expect(get(root, "harness-policy-save").click).toBe(undefined);
  expect(get(root, "harness-policy-enabled-pi").styles.disabled).toBe(true);
  get(root, "harness-policy-reload").click!({}, ctx.cx);
  await settle();
  expect(view.harnessPolicyDraft).toBe(undefined);
  expect(ids(render(), "harness-policy-failure")).toEqual([]);
  expect(text(get(render(), "harness-policy-source"))).toBe("Global policy");
});

test("a policy change on disk while the draft is dirty marks the draft stale", async () => {
  setPolicyOutput(policyOutput({ revision: 1 }));
  const { ctx, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  setPolicyOutput(
    policyOutput({ revision: 2, source: "configured", global: { enabled: ["pi"], default: null } }),
  );
  policyWatch()!.fire([`${STATE}/delegate-harness-policy.json`]);
  await settle();
  const root = render();
  expect(text(get(root, "harness-policy-failure"))).toBe(
    "Policy changed while you were editing. Reload to discard your changes, then make them again.",
  );
  expect(get(root, "harness-policy-save").click).toBe(undefined);
});

test("an older CLI shows its error in the pane with a Reload button", async () => {
  setPolicyOutput("", 1, "Unknown command: harness-policy");
  const { render } = await mountDialog(undefined);
  const root = render();
  expect(text(get(root, "harness-policy-failure"))).toBe(
    "The installed Coordinate CLI is too old for harness policy. Update the Coordinate skill, then reopen this panel.",
  );
  expect(get(root, "harness-policy-reload").click).toBeDefined();
});

// What dismissing the window does with and without unsaved changes. Each way out goes through the
// same request, which asks first when the draft is dirty.
const dismissals = {
  Cancel: (render: () => Node, ctx: { cx: unknown }) =>
    get(render(), "harness-policy-cancel").click!({}, ctx.cx),
  Escape: (render: () => Node, ctx: { cx: unknown }) =>
    (
      get(render(), "harness-policy-dialog").styles.on_key_down as (
        event: { key: string },
        cx: unknown,
      ) => void
    )({ key: "escape" }, ctx.cx),
  "Click beside": (render: () => Node, ctx: { cx: unknown }) =>
    get(render(), "harness-policy-backdrop").click!({}, ctx.cx),
} as const;

test("a click inside the settings window stays there", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, render } = await mountDialog(undefined);
  let stopped = 0;
  get(render(), "harness-policy-dialog").click!(
    {},
    {
      ...(ctx.cx as object),
      stop_propagation: () => {
        stopped += 1;
      },
    },
  );
  expect([stopped, closedOverlays]).toEqual([1, []]);
});

for (const [way, dismiss] of Object.entries(dismissals)) {
  test(`${way} closes at once when nothing changed`, async () => {
    setPolicyOutput(policyOutput({ revision: 2 }));
    const { ctx, render } = await mountDialog(undefined);
    dismiss(render, ctx);
    expect(closedOverlays).toEqual(["overlay-1"]);
    expect(ids(render(), "harness-policy-confirm")).toEqual([]);
  });

  test(`${way} with unsaved changes asks to discard them instead of closing`, async () => {
    setPolicyOutput(policyOutput({ revision: 2 }));
    const { ctx, view, render } = await mountDialog(undefined);
    flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
    dismiss(render, ctx);
    const root = render();
    expect(closedOverlays).toEqual([]);
    expect(text(get(root, "harness-policy-confirm"))).toBe(
      "Discard changes? Your harness setting changes will be lost. Keep editing Discard",
    );
    expect(get(root, "harness-policy-discard").styles.bg).toBe(theme().blocked);
    expect(get(root, "harness-policy-discard").styles.text_color).toBe(theme().solid_foreground);
    expect(view.policyDirty(undefined)).toBe(true);
  });
}

test("Keep editing returns to the window with the draft intact", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  dismissals.Cancel(render, ctx);
  get(render(), "harness-policy-keep-editing").click!({}, ctx.cx);
  const root = render();
  expect(ids(root, "harness-policy-confirm")).toEqual([]);
  expect(closedOverlays).toEqual([]);
  expect(view.policyDirty(undefined)).toBe(true);
  expect(get(root, "harness-policy-enabled-pi").styles.bg).toBe(theme().hover);
});

test("Escape on the confirm keeps editing", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  dismissals.Escape(render, ctx);
  dismissals.Escape(render, ctx);
  expect(ids(render(), "harness-policy-confirm")).toEqual([]);
  expect(closedOverlays).toEqual([]);
  expect(view.policyDirty(undefined)).toBe(true);
});

test("Discard drops the draft and closes the dialog", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  dismissals.Cancel(render, ctx);
  get(render(), "harness-policy-discard").click!({}, ctx.cx);
  expect(closedOverlays).toEqual(["overlay-1"]);
  expect(view.harnessPolicyDraft).toBe(undefined);
  expect(policyWrites()).toEqual([showArgs()]);
});

test("switching scope keeps each scope's draft and asks nothing; a click beside asks while any scope has one", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, view, render } = await mountDialog(undefined);
  setPolicyOutput(policyOutput({ revision: 2 }));
  policyWatch()!.fire([`${STATE}/delegate-harness-policy.json`]);
  await settle();
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  setPolicyOutput(policyOutput({ revision: 2, domain: "alpha" }));
  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-domain-alpha").click!({}, ctx.cx);
  await settle();
  expect(ids(render(), "harness-policy-confirm")).toEqual([]);
  expect(view.policyDialog?.domain).toBe("alpha");
  expect(text(get(render(), "harness-policy-source"))).toBe("Inherits legacy defaults");
  expect([view.policyDirty(undefined), view.policyDirty("alpha")]).toEqual([true, false]);

  dismissals["Click beside"](render, ctx);
  expect(text(get(render(), "harness-policy-confirm-title"))).toBe("Discard changes?");
  get(render(), "harness-policy-keep-editing").click!({}, ctx.cx);

  setPolicyOutput(policyOutput({ revision: 2 }));
  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-global").click!({}, ctx.cx);
  await settle();
  const root = render();
  expect(text(get(root, "harness-policy-source"))).toBe("Legacy defaults · Unsaved changes");
  expect(get(root, "harness-policy-enabled-pi").styles.bg).toBe(theme().hover);
  expect(closedOverlays).toEqual([]);
});

test("a save on one scope keeps another scope's draft, carried onto the new revision", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, view, render } = await mountDialog(undefined);
  setPolicyOutput(policyOutput({ revision: 2 }));
  policyWatch()!.fire([`${STATE}/delegate-harness-policy.json`]);
  await settle();
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  setPolicyOutput(policyOutput({ revision: 2, domain: "alpha" }));
  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-domain-alpha").click!({}, ctx.cx);
  await settle();
  flip(get(render(), "harness-policy-inherit-toggle"), ctx.cx);
  setPolicyOutput(
    policyOutput({ revision: 3, domain: "alpha", mode: "replace", override: LEGACY_POLICY }),
  );
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(view.policyDirty("alpha")).toBe(false);

  setPolicyOutput(policyOutput({ revision: 3 }));
  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-global").click!({}, ctx.cx);
  await settle();
  const root = render();
  expect(ids(root, "harness-policy-failure")).toEqual([]);
  expect(view.harnessPolicyDraft?.revision).toBe(3);
  expect(text(get(root, "harness-policy-source"))).toBe("Legacy defaults · Unsaved changes");
  get(root, "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(policyWrites().filter((args) => args[1] === "global-set")).toEqual([
    setArgs(undefined, { enabled: ["claude"], default: null }, 3),
  ]);
});

test("after Save on a domain, switching to another scope goes at once without asking", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(emptyBacklog("beta", null)));
  const { ctx, view, render } = await mountDialog(undefined);
  setPolicyOutput(policyOutput({ revision: 2, domain: "alpha" }));
  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-domain-alpha").click!({}, ctx.cx);
  await settle();
  flip(get(render(), "harness-policy-inherit-toggle"), ctx.cx);
  expect(view.policyDirty("alpha")).toBe(true);
  setPolicyOutput(
    policyOutput({ revision: 3, domain: "alpha", mode: "replace", override: LEGACY_POLICY }),
  );
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  expect(view.policyDirty("alpha")).toBe(false);
  setPolicyOutput(policyOutput({ revision: 3, domain: "beta" }));
  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-domain-beta").click!({}, ctx.cx);
  await settle();
  expect(ids(render(), "harness-policy-confirm")).toEqual([]);
  expect(view.policyDialog?.domain).toBe("beta");
  expect(text(get(render(), "harness-policy-pane-head"))).toBe("HARNESSES beta");
});

test("switching scope with nothing changed goes at once", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const { ctx, view, render } = await mountDialog(undefined);
  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-domain-alpha").click!({}, ctx.cx);
  expect(ids(render(), "harness-policy-confirm")).toEqual([]);
  expect(view.policyDialog?.domain).toBe("alpha");
});

test("dismissing is ignored while a save is running", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, render } = await mountDialog(undefined);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  expect(view.harnessPolicyBusy).toBe(true);
  expect(text(get(render(), "harness-policy-save"))).toBe("Saving…");
  expect(get(render(), "harness-policy-cancel").click).toBe(undefined);
  dismissals.Escape(render, ctx);
  expect(closedOverlays).toEqual([]);
  expect(ids(render(), "harness-policy-confirm")).toEqual([]);
});

test("the dialog reloads when the state-directory watcher sees the policy file", async () => {
  setPolicyOutput(policyOutput({ revision: 1 }));
  const { render } = await mountDialog(undefined);
  setPolicyOutput(
    policyOutput({
      revision: 2,
      source: "configured",
      global: { enabled: ["claude"], default: "claude" },
    }),
  );
  policyWatch()!.fire([`${STATE}/delegate-harness-policy.json`]);
  await settle();
  const root = render();
  expect(text(get(root, "harness-policy-source"))).toBe("Global policy");
  expect(text(get(root, "harness-policy-default-claude"))).toBe("Default");
});

test("the sidebar has navigation for each policy page, and the scope dropdown lists Global then every domain", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(emptyBacklog("beta", null)));
  // The fake host answers every exec alike, so the listing is read before any policy output is set.
  const { ctx, render, view } = await mountDialog(undefined);
  expect(view.policyDomains).toEqual(["alpha", "beta"]);
  let root = render();
  expect(text(get(root, "harness-policy-nav"))).toBe("Backlog Harnesses Agents Machines");
  await settle();
  expect(get(root, "harness-policy-nav").styles.w).toBe(190);
  expect(get(root, "harness-policy-nav-harness").styles.bg).toBe(theme().raised);
  expect(text(get(root, "harness-policy-pane-head"))).toBe("HARNESSES Global");
  expect(ids(root, "harness-policy-scope-")).toEqual([
    "harness-policy-scope-menu",
    "harness-policy-scope-trigger",
  ]);
  setScopeMenuOpen(root, true, ctx.cx);
  root = render();
  expect(ids(root, "harness-policy-scope-")).toEqual([
    "harness-policy-scope-menu",
    "harness-policy-scope-trigger",
    "harness-policy-scope-options",
    "harness-policy-scope-list",
    "harness-policy-scope-global",
    "harness-policy-scope-global-icon",
    "harness-policy-scope-domain-alpha",
    "harness-policy-scope-domain-beta",
  ]);
  expect(checkedRows(root, "harness-policy-scope-")).toEqual(["harness-policy-scope-global"]);
  setPolicyOutput(policyOutput({ revision: 1, domain: "beta" }));
  get(root, "harness-policy-scope-domain-beta").click!({}, ctx.cx);
  await settle();
  root = render();
  expect(ids(root, "harness-policy-scope-")).toEqual([
    "harness-policy-scope-menu",
    "harness-policy-scope-trigger",
  ]);
  expect(text(get(root, "harness-policy-pane-head"))).toBe("HARNESSES beta");
  expect(policyWrites().at(-1)).toEqual(showArgs("beta"));
  setScopeMenuOpen(root, true, ctx.cx);
  setPolicyOutput(policyOutput({ revision: 1 }));
  get(render(), "harness-policy-scope-global").click!({}, ctx.cx);
  await settle();
  expect(text(get(render(), "harness-policy-pane-head"))).toBe("HARNESSES Global");
});

test("each policy page raises its sidebar entry, isolates content, and keeps the scope menu available", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(emptyBacklog("beta", null)));
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, render } = await mountDialog(undefined);
  await settle();
  const pages = [
    {
      nav: "harness-policy-nav-harness",
      heading: "HARNESSES Global",
      content: "harness-policy-row-enabled",
      other: ["harness-policy-row-machines", "harness-policy-role-heading"],
    },
    {
      nav: "harness-policy-nav-agents",
      heading: "AGENTS Global",
      content: "harness-policy-role-heading",
      other: ["harness-policy-row-enabled", "harness-policy-row-machines"],
    },
    {
      nav: "harness-policy-nav-machines",
      heading: "MACHINES Global",
      content: "harness-policy-row-machines",
      other: ["harness-policy-row-enabled", "harness-policy-role-heading"],
    },
  ] as const;

  expect(ids(render(), "harness-policy-nav-")).toEqual(pages.map(({ nav }) => nav));
  for (const page of pages) {
    get(render(), page.nav).click!({}, ctx.cx);
    let root = render();
    expect(get(root, page.nav).styles.bg).toBe(theme().raised);
    expect(text(get(root, "harness-policy-pane-head"))).toBe(page.heading);
    expect(ids(root, page.content)).toEqual([page.content]);
    for (const other of page.other) expect(ids(root, other)).toEqual([]);

    setScopeMenuOpen(root, true, ctx.cx);
    root = render();
    expect(ids(root, "harness-policy-scope-global")).toEqual([
      "harness-policy-scope-global",
      "harness-policy-scope-global-icon",
    ]);
    setScopeMenuOpen(root, false, ctx.cx);
  }

  get(render(), "harness-policy-nav-harness").click!({}, ctx.cx);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  for (const nav of [
    "harness-policy-nav-harness",
    "harness-policy-nav-agents",
    "harness-policy-nav-machines",
  ]) {
    get(render(), nav).click!({}, ctx.cx);
    dismissals.Cancel(render, ctx);
    expect(ids(render(), "harness-policy-confirm")).toContain("harness-policy-confirm");
    get(render(), "harness-policy-keep-editing").click!({}, ctx.cx);
  }
});

test("a domain override that enables a harness global disables shows a warning", async () => {
  setPolicyOutput(
    policyOutput({
      revision: 4,
      source: "configured",
      global: { enabled: ["claude"], default: "claude" },
      domain: "alpha",
      mode: "replace",
      override: LEGACY_POLICY,
    }),
  );
  const { ctx, render } = await mountDialog("alpha");
  const root = render();
  expect(ids(root, "harness-policy-notice-")).toEqual(["harness-policy-notice-reenabled"]);
  expect(text(get(root, "harness-policy-notice-reenabled"))).toBe(
    "This override enables Pi, which the global policy disables. Turn on Inherit global to follow it.",
  );
  expect(get(root, "harness-policy-notice-reenabled").styles.text_color).toBe(theme().blocked);
  for (const nav of ["harness-policy-nav-agents", "harness-policy-nav-machines"]) {
    get(render(), nav).click!({}, ctx.cx);
    expect(ids(render(), "harness-policy-notice-")).toEqual(["harness-policy-notice-reenabled"]);
  }
});

test("turning Inherit global off on a copy of global notes that the override stops following it", async () => {
  setPolicyOutput(policyOutput({ revision: 7, domain: "alpha" }));
  const { ctx, render } = await mountDialog("alpha");
  expect(ids(render(), "harness-policy-notice-")).toEqual([]);
  flip(get(render(), "harness-policy-inherit-toggle"), ctx.cx);
  const root = render();
  expect(ids(root, "harness-policy-notice-")).toEqual(["harness-policy-notice-frozen"]);
  expect(text(get(root, "harness-policy-notice-frozen"))).toBe(
    "This override matches the global policy now, but it will not follow later global changes.",
  );
  flip(get(root, "harness-policy-enabled-pi"), ctx.cx);
  expect(ids(render(), "harness-policy-notice-")).toEqual([]);
});

test("the global scope lists each domain whose override keeps a harness the draft disables", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(emptyBacklog("beta", null)));
  const global: PolicySelection = { enabled: ["pi", "claude"], default: "claude" };
  const exec = (command: string, args: string[] = []) => {
    host.execs.push({ command, args });
    const at = args.indexOf("harness-policy");
    if (at === -1) return { code: 0, stdout: "alpha\0beta\0", stderr: "" };
    const domainAt = args.indexOf("--domain");
    const domain = domainAt === -1 ? undefined : args[domainAt + 1];
    const replace = domain === "beta";
    return {
      code: 0,
      stderr: "",
      stdout: policyOutput({
        revision: 5,
        source: "configured",
        global,
        domain,
        mode: replace ? "replace" : "inherit",
        override: replace ? { enabled: ["pi"], default: "pi" } : null,
      }),
    };
  };
  useRenderer({
    herdr: { props: () => dialogPropsFor(policyDialogSpec(undefined), "overlay-1"), exec },
  });
  const { ctx, render } = await mount(true);
  expect(ids(render(), "harness-policy-notice-")).toEqual([]);
  flip(get(render(), "harness-policy-enabled-pi"), ctx.cx);
  const root = render();
  expect(ids(root, "harness-policy-notice-")).toEqual(["harness-policy-notice-kept-beta"]);
  expect(text(get(root, "harness-policy-notice-kept-beta"))).toBe(
    "beta keeps Pi enabled through its own override.",
  );
});

test("the scope menu marks Global with the globe and each domain with its own policy with an Override tag, refreshed after a save", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(emptyBacklog("beta", null)));
  // Each domain's saved mode, which a domain-set changes, answered per scoped show.
  const modes = new Map<string, "inherit" | "replace">([
    ["alpha", "inherit"],
    ["beta", "replace"],
  ]);
  let revision = 3;
  const exec = (command: string, args: string[] = []) => {
    host.execs.push({ command, args });
    const at = args.indexOf("harness-policy");
    if (at === -1) return { code: 0, stdout: "alpha\0beta\0", stderr: "" };
    if (args[at + 1] === "domain-set") {
      modes.set(args[at + 2]!, "replace");
      revision += 1;
      return { code: 0, stdout: "", stderr: "" };
    }
    const domainAt = args.indexOf("--domain");
    const domain = domainAt === -1 ? undefined : args[domainAt + 1];
    const mode = domain === undefined ? "inherit" : (modes.get(domain) ?? "inherit");
    return {
      code: 0,
      stderr: "",
      stdout: policyOutput({
        revision,
        domain,
        mode,
        override: mode === "replace" ? LEGACY_POLICY : null,
      }),
    };
  };
  useRenderer({
    herdr: { props: () => dialogPropsFor(policyDialogSpec("alpha"), "overlay-1"), exec },
  });
  const { ctx, render } = await mount(true);
  expect(policyWrites()).toEqual([showArgs("alpha"), showArgs("alpha"), showArgs("beta")]);
  setScopeMenuOpen(render(), true, ctx.cx);
  let root = render();
  expect(get(root, "harness-policy-scope-global").children[0]).toMatchObject({
    kind: "svg",
    styles: { asset: "mods/coordinate-panel/globe.svg" },
  });
  expect(text(get(root, "harness-policy-scope-global"))).toBe("Global");
  expect(text(get(root, "harness-policy-scope-domain-alpha"))).toBe("alpha");
  expect(text(get(root, "harness-policy-scope-domain-beta"))).toBe("beta Override");
  expect(ids(root, "harness-policy-scope-override-")).toEqual([
    "harness-policy-scope-override-beta",
  ]);
  expect(checkedRows(root, "harness-policy-scope-")).toEqual(["harness-policy-scope-domain-alpha"]);

  setScopeMenuOpen(root, false, ctx.cx);
  flip(get(render(), "harness-policy-inherit-toggle"), ctx.cx);
  get(render(), "harness-policy-save").click!({}, ctx.cx);
  await settle();
  setScopeMenuOpen(render(), true, ctx.cx);
  root = render();
  expect(ids(root, "harness-policy-scope-override-")).toEqual([
    "harness-policy-scope-override-alpha",
    "harness-policy-scope-override-beta",
  ]);
  expect(text(get(root, "harness-policy-scope-domain-alpha"))).toBe("alpha Override");

  // A change written elsewhere refreshes the tags through the policy watch.
  modes.set("beta", "inherit");
  revision += 1;
  policyWatch()!.fire([`${STATE}/delegate-harness-policy.json`]);
  await settle();
  expect(ids(render(), "harness-policy-scope-override-")).toEqual([
    "harness-policy-scope-override-alpha",
  ]);
});

test("the scope dropdown is a controlled Popover, open until a choice, Escape or a click outside", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, render } = await mountDialog(undefined);
  const menuIds = () => ids(render(), "harness-policy-scope-options");

  // The Popover owns the press on its trigger. A click handler on the trigger as well toggled the
  // menu open on the press and closed it again on release.
  expect(get(render(), "harness-policy-scope-trigger").click).toBe(undefined);
  expect(get(render(), "harness-policy-scope-menu").styles).toMatchObject({
    ctor: "harness-policy-scope-menu",
    anchor: "top_right",
    open: false,
  });
  expect(menuIds()).toEqual([]);
  setScopeMenuOpen(render(), true, ctx.cx);
  expect(view.policyDomainMenuOpen).toBe(true);
  for (let frame = 0; frame < 3; frame += 1)
    expect(menuIds()).toEqual(["harness-policy-scope-options"]);
  ctx.tick(30_000);
  await settle();
  expect(menuIds()).toEqual(["harness-policy-scope-options"]);

  setScopeMenuOpen(render(), false, ctx.cx);
  expect(menuIds()).toEqual([]);
  expect(closedOverlays).toEqual([]);

  setScopeMenuOpen(render(), true, ctx.cx);
  get(render(), "harness-policy-scope-global").click!({}, ctx.cx);
  expect(menuIds()).toEqual([]);
  expect(view.harnessPolicyBusy).toBe(false);
  // The slow refresh read the policy again; nothing wrote it.
  expect(policyWrites().map((args) => args[1])).toEqual(["show", "show"]);
});

test("the scope menu is the Popover's content and scrolls inside it, with no backdrop over the window", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, render } = await mountDialog(undefined);
  setScopeMenuOpen(render(), true, ctx.cx);
  const root = render();
  const popover = get(root, "harness-policy-scope-menu");
  expect(popover.styles.open).toBe(true);
  expect(
    popover.children.map((child) => (typeof child === "string" ? child : child.elementId)),
  ).toEqual(["harness-policy-scope-trigger", "harness-policy-scope-options"]);
  const options = get(popover, "harness-policy-scope-options");
  expect(options.styles).toMatchObject({ role: "menu", accessibility_label: "Scope" });
  expect(options.styles.absolute).toBe(undefined);
  // The rows scroll in their own native list under the wheel, as the model picker's do.
  const list = get(options, "harness-policy-scope-list");
  expect(list.styles).toMatchObject({ max_h: 240, overflow_y_scroll: true });
  expect(ids(root, "harness-policy-scope-backdrop")).toEqual([]);
});

test("Escape closes the scope dropdown first, then the dialog, and the dialog takes the keyboard", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { ctx, view, focusHandles, render } = await mountDialog(undefined);
  expect(view.policyDialogFocus?.is_focused()).toBe(true);
  expect(focusHandles.length).toBe(1);
  setScopeMenuOpen(render(), true, ctx.cx);
  const escape = () =>
    (
      get(render(), "harness-policy-dialog").styles.on_key_down as (
        event: { key: string },
        cx: unknown,
      ) => void
    )({ key: "escape" }, ctx.cx);
  escape();
  expect(view.policyDomainMenuOpen).toBe(false);
  expect(closedOverlays).toEqual([]);
  escape();
  expect(closedOverlays).toEqual(["overlay-1"]);
});

test("the dialog is Finbar-sized and drawn as a sidebar beside a scrolling pane", async () => {
  setPolicyOutput(policyOutput({ revision: 2 }));
  const { render } = await mountDialog(undefined);
  const root = render();
  expect(get(root, "harness-policy-dialog").styles).toMatchObject({
    w: HARNESS_DIALOG.width,
    h: HARNESS_DIALOG.height,
    bg: theme().popover,
    border_color: theme().border,
  });
  expect([HARNESS_DIALOG.width, HARNESS_DIALOG.height]).toEqual([880, 620]);
  expect(get(root, "harness-policy-pane").styles.px).toBe(28);
  expect(get(root, "harness-policy-enabled-row-pi").styles.border_b).toBe(1);
});

test("the dialog copy reads only its policy and domain names, and starts nothing under herdr-app check", async () => {
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  setPolicyOutput(policyOutput({ revision: 1, domain: "alpha" }));
  const { ctx, render } = await mountDialog("alpha");
  expect(ids(render(), "harness-policy-title")).toEqual(["harness-policy-title"]);
  expect(host.reads.filter((path) => path === DOC)).toEqual([]);
  expect(host.watches.map((watch) => watch.path)).toEqual([STATE]);
  expect(ctx.timers.map((timer) => timer.ms)).toEqual([30_000]);

  resetHost();
  host.checking = true;
  const checked = await mountDialog("alpha");
  expect([
    checked.ctx.timers.length,
    host.reads.length,
    host.watches.length,
    host.execs.length,
  ]).toEqual([0, 0, 0, 0]);
});

const POLICY_SPEC = {
  mod: "coordinate-panel",
  kind: "dialog",
  modal: true,
  frame: "none",
  width: 1,
  height: 1,
};

test("the header cog replaces the domain label and opens the global policy on Domains", async () => {
  focusPlain();
  const { ctx, render } = await mount();
  const root = render();
  expect([ids(root, "domain-"), text(get(root, "no-backlogs"))]).toEqual([
    [],
    "No backlogs yet Run coordinate start <domain> to create one.",
  ]);
  expect(ids(root, "harness-policy-")).toEqual(["harness-policy-open"]);
  expect(text(get(root, "toolbar"))).toBe("Backlog");
  expect(get(root, "harness-policy-open").styles.tooltip).toBe("Delegate harness policy");
  expect(get(root, "harness-policy-open").styles.bg).toBe(theme().chrome);
  get(root, "harness-policy-open").click!({}, ctx.cx);
  expect(overlays).toEqual([
    {
      id: "overlay-1",
      spec: { ...POLICY_SPEC, props: { harnessPolicy: { domain: null } } },
    },
  ]);
  expect(harnessPolicyCalls()).toEqual([]);
});

test("on a domain page the cog opens that domain's policy, from the overview, a subpage and a detail", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(add(emptyBacklog("alpha", null), "A work item")));
  const { ctx, render } = await mount();
  expect(text(get(render(), "toolbar"))).toBe("Backlog alpha");
  expect(ids(render(), "harness-policy-")).toEqual(["harness-policy-open"]);
  openPage(render(), "policies", ctx.cx);
  get(render(), "harness-policy-open").click!({}, ctx.cx);
  press(render(), "crumb-domain-alpha", ctx.cx);
  get(render(), "item-i1").click!({}, ctx.cx);
  get(render(), "harness-policy-open").click!({}, ctx.cx);
  const domains = overlays.map(
    ({ spec }) =>
      (spec as { props: { harnessPolicy: { domain: string | null } } }).props.harnessPolicy.domain,
  );
  expect(domains).toEqual(["alpha", "alpha"]);
});

test("the Domains listing and the domain overview carry no policy button", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(add(emptyBacklog("alpha", null), "A work item")));
  const { ctx, render } = await mount();
  expect(ids(get(render(), "domain"), "harness-policy-")).toEqual([]);
  press(render(), "crumb-home", ctx.cx);
  await settle();
  expect(ids(get(render(), "panel-scroll"), "harness-policy-")).toEqual([]);
});

test("the opener's spec round-trips through props() into the dialog copy", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const opener = await mount();
  get(opener.render(), "harness-policy-open").click!({}, opener.ctx.cx);
  const [opened] = overlays;
  resetHost();
  setPolicyOutput(policyOutput({ revision: 3, domain: "alpha" }));
  useRenderer({ herdr: { props: () => dialogPropsFor(opened!.spec, opened!.id) } });
  const dialog = await mount(true);
  const root = dialog.render();
  expect(ids(root, "harness-policy-dialog")).toEqual(["harness-policy-dialog"]);
  expect(ids(root, "toolbar")).toEqual([]);
  expect(text(get(root, "harness-policy-pane-head"))).toBe("HARNESSES alpha");
  expect(text(get(root, "harness-policy-source"))).toBe("Inherits legacy defaults");
});

test("a copy given the panel's own props shows the panel, not the dialog", async () => {
  useRenderer({ herdr: { props: () => ({ tab: "pane", overlay: "overlay-9" }) } });
  focusPlain();
  const { render } = await mount();
  expect(ids(render(), "harness-policy-dialog")).toEqual([]);
  expect(ids(render(), "toolbar")).toEqual(["toolbar"]);
});

test("a card's remeasured size is kept when it arrives during an answer motion", async () => {
  focusDomain("alpha");
  const backlog = withManyAsks(2);
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  let root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 300 },
    { id: "i2", expandedHeight: 300 },
  ]);
  const expandedWidth = 360 * ANSWER_CAROUSEL.compactWidthRatio;
  const key = view.flowCardSizeKey("alpha", "i1");
  get(root, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  await settle();
  expect(view.answerFlowMotion?.action).toBe("answered");

  // The card remeasures mid-motion, and that size waits for the motion to end.
  reportSize(render(), "answer-flow-measure-expanded-i1", ctx.cx, 100, expandedWidth);
  expect(view.answerFlowCardSizes.get(key)?.expanded?.height).toBe(300);

  ctx.tick(600);
  await settle();
  expect(view.answerFlowCardSizes.get(key)?.expanded?.height).toBe(100);

  root = render();
  get(root, "answer-flow-card-i1").click!({}, ctx.cx);
  root = render();
  expect(get(root, "answer-flow-card-i1").styles.h).toBe(100);
});

const flowSetup = async (count: number) => {
  focusDomain("alpha");
  let backlog = withManyAsks(count);
  host.files.set(DOC, JSON.stringify(backlog));
  const mounted = await mount();
  get(mounted.render(), "item-i1").click!({}, mounted.ctx.cx);
  const questionIds = Array.from({ length: count }, (_, index) => `i${index + 1}`);
  const root = measureFlow(
    mounted.render(),
    mounted.ctx.cx,
    mounted.render,
    questionIds.map((id) => ({ id, expandedHeight: 300 })),
  );
  return { ...mounted, root, backlog, questionIds };
};

const flowCardIds = (root: Node) =>
  ids(root, "answer-flow-card-").filter((id) => !id.includes("-content-"));

test("a question answered outside the flow is dropped wherever it sits, with its sizes", async () => {
  const { ctx, view, render, backlog } = await flowSetup(3);
  const key = view.flowCardSizeKey("alpha", "i2");
  expect(view.answerFlowCardSizes.has(key)).toBe(true);

  host.files.set(DOC, JSON.stringify(recordAnswer(backlog, "i2", "Yes")));
  backlogWatch()!.fire([DOC]);
  await settle();
  const root = render();

  expect(flowCardIds(root)).toEqual([
    "answer-flow-card-i1",
    "answer-flow-card-i3",
    "answer-flow-card-done",
  ]);
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 2");
  expect(view.answerFlow?.ids).toEqual(["i1", "i3"]);
  expect(view.answerFlowCardSizes.has(key)).toBe(false);
  expect(ids(root, "answer-flow-detail-i2")).toEqual([]);
  expect(ctx.notified > 0).toBe(true);
});

test("a current question answered outside the flow is dropped and the next open one is shown", async () => {
  const { view, render, backlog } = await flowSetup(3);

  host.files.set(DOC, JSON.stringify(recordAnswer(backlog, "i1", "Yes")));
  backlogWatch()!.fire([DOC]);
  await settle();
  const root = render();

  expect(view.answerFlow?.ids).toEqual(["i2", "i3"]);
  expect([view.answerFlow?.current, view.answerFlow?.answered]).toEqual([0, []]);
  expect(view.selected).toEqual({ kind: "item", domain: "alpha", id: "i2" });
  expect(text(get(root, "answer-flow-progress"))).toBe("Question 1 of 2");
});

test("the summary counts only what was answered or skipped in the flow", async () => {
  const { ctx, view, render, backlog } = await flowSetup(3);

  host.files.set(DOC, JSON.stringify(recordAnswer(backlog, "i3", "No")));
  backlogWatch()!.fire([DOC]);
  await settle();
  get(render(), "answer-flow-card-i2").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  get(render(), "answer-flow-card-done").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  const root = render();

  expect(view.answerFlow?.ids).toEqual(["i1", "i2"]);
  expect(text(get(root, "answer-flow-progress"))).toBe("Done");
  expect(text(get(root, "answer-flow-detail-done-count"))).toBe("0 answered, 2 skipped.");
});

test("a question cleared while the flow is not looking is dropped before a skip chooses its target", async () => {
  const { ctx, view, render, backlog } = await flowSetup(3);

  // A read the flow has not reconciled yet, as one that arrived during a motion would be.
  view.doc = { kind: "loaded", backlog: recordAnswer(backlog, "i2", "Yes") };
  get(render(), "answer-flow-card-i2").click!({}, ctx.cx);

  expect(view.answerFlow?.ids).toEqual(["i1", "i3"]);
  expect(view.answerFlowMotion?.targetFlow?.current).toBe(1);
  expect(flowCardIds(render())).toEqual([
    "answer-flow-card-i1",
    "answer-flow-card-i3",
    "answer-flow-card-done",
  ]);
});

test("a flow opened with multiple questions still batches when only one remains", async () => {
  const { ctx, view, render, backlog } = await flowSetup(2);

  host.files.set(DOC, JSON.stringify(recordAnswer(backlog, "i2", "No")));
  backlogWatch()!.fire([DOC]);
  await settle();
  expect(view.answerFlow?.ids).toEqual(["i1"]);

  get(render(), "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();

  expect(host.execs.filter(({ args }) => args.includes("answer"))).toEqual([]);
  const batch = render();
  expect(ids(batch, "answer-flow-queue-page")).toEqual(["answer-flow-queue-page"]);
  expect(flowCardIds(batch)).toEqual(["answer-flow-card-i1", "answer-flow-card-done"]);
  expect(text(get(batch, "answer-flow-send-row"))).toBe("1 queued Send all and back");
  expect(ids(batch, "answer-flow-send")).toEqual(["answer-flow-send-row", "answer-flow-send"]);

  press(batch, "crumb-domain-alpha", ctx.cx);
  ctx.tick(600);
  await settle();
  get(render(), "item-i1").click!({}, ctx.cx);
  expect(view.queueFor("alpha").map(({ id }) => id)).toEqual(["i1"]);
  const single = render();
  expect(flowCardIds(single)).toEqual(["answer-flow-card-i1"]);
  expect(ids(single, "answer-flow-queue-page")).toEqual([]);
  expect(ids(single, "answer-flow-footer")).toEqual([]);
  expect(ids(single, "answer-flow-send")).toEqual([]);
});

test("answering the current question keeps it, even when the document already shows it answered", async () => {
  const { ctx, view, render, backlog } = await flowSetup(3);

  get(render(), "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  const answeredBacklog = recordAnswer(backlog, "i1", "No");
  host.files.set(DOC, JSON.stringify(answeredBacklog));
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  // A read that already shows the question answered lands during the motion: the flow leaves
  // its own question alone, then keeps it when it moves on.
  view.reconcileAnswerFlow("alpha", { kind: "loaded", backlog: answeredBacklog });
  expect([view.answerFlow?.ids, view.answerFlow?.current]).toEqual([["i1", "i2", "i3"], 0]);
  view.doc = { kind: "loaded", backlog: answeredBacklog };
  await settle();

  expect(view.answerFlowMotion?.action).toBe("answered");
  expect(view.answerFlowMotion?.targetFlow?.answered).toEqual(["i1"]);
  expect(view.answerFlow?.ids).toEqual(["i1", "i2", "i3"]);
});

test("a queued question stays editable on Back, and answering it again replaces the queued answer", async () => {
  const { ctx, view, render, root: measured } = await flowSetup(2);

  get(measured, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  expect([view.answerFlow?.current, view.draft?.choice]).toEqual([1, undefined]);
  get(render(), "answer-flow-card-i1").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  let root = render();

  expect(view.answerFlow?.current).toBe(0);
  expect(view.draft?.choice).toBe("No");
  expect(get(root, "answer-flow-ask-i1-option-1-selection-marker").styles).toMatchObject({
    asset: HERDR_ICONS.circleCheck,
    text_color: "#f5f5f5",
  });
  expect(typeof get(root, "answer-flow-ask-i1-answer-submit").click).toBe("function");

  get(root, "answer-flow-ask-i1-option-0").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  root = render();
  expect(view.answerQueues.get("alpha")?.map(({ id, answer }) => [id, answer])).toEqual([
    ["i1", "Yes"],
  ]);
  expect(view.answerFlow?.current).toBe(1);
  expect(text(get(root, "answer-flow-send-row"))).toBe("1 queued Send all and back");
  expect(host.execs).toEqual([]);
});

test("moving on from a queued question keeps it queued, and leaving the flow keeps the queue", async () => {
  const { ctx, view, render, root: measured } = await flowSetup(3);

  get(measured, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  get(render(), "answer-flow-card-i1").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  get(render(), "answer-flow-ask-i1-answer-skip").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  expect([view.answerFlow?.current, view.answerFlow?.answered, view.answerFlow?.skipped]).toEqual([
    1,
    ["i1"],
    [],
  ]);

  view.go({ kind: "domain", domain: "alpha" }, ctx.cx as never);
  await settle();
  let root = render();
  expect(view.answerFlow).toBe(undefined);
  expect(view.answerQueues.get("alpha")?.map(({ id }) => id)).toEqual(["i1"]);

  get(root, "item-i1").click!({}, ctx.cx);
  root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 300 },
    { id: "i2", expandedHeight: 300 },
    { id: "i3", expandedHeight: 300 },
  ]);
  expect(view.answerFlow?.answered).toEqual(["i1"]);
  expect(view.draft?.choice).toBe("No");
  expect(text(get(root, "answer-flow-send-row"))).toBe("1 queued Send all and back");
});

test("Discuss queues like any other answer and sends as Discuss", async () => {
  const { ctx, view, render, root } = await flowSetup(2);

  get(root, "answer-flow-ask-i1-discuss").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  expect(view.answerQueues.get("alpha")?.map(({ id, answer }) => [id, answer])).toEqual([
    ["i1", "Discuss"],
  ]);
  get(render(), "answer-flow-send").click!({}, ctx.cx);
  await settle();
  expect(host.execs).toEqual([
    {
      command: "/usr/bin/env",
      args: answerArgs("i1", "Discuss", undefined, expectedAsk("Question 1?")),
    },
  ]);
});

test("a queued question answered outside the flow leaves the queue and the flow", async () => {
  const { ctx, view, render, root, backlog } = await flowSetup(3);

  get(root, "answer-flow-ask-i1-option-1").click!({}, ctx.cx);
  get(render(), "answer-flow-ask-i1-answer-submit").click!({}, ctx.cx);
  ctx.tick(600);
  await settle();
  host.files.set(DOC, JSON.stringify(recordAnswer(backlog, "i1", "Yes")));
  backlogWatch()!.fire([DOC]);
  await settle();

  expect(view.answerQueues.size).toBe(0);
  expect(view.answerFlow?.ids).toEqual(["i2", "i3"]);
  expect(ids(render(), "answer-flow-footer")).toEqual([]);
});

test("a missing item's card still says the question is unavailable", async () => {
  const { view, render, backlog } = await flowSetup(3);

  view.doc = {
    kind: "loaded",
    backlog: { ...backlog, items: backlog.items.filter((item) => item.id !== "i2") },
  };
  const root = render();

  expect(text(get(root, "answer-flow-measure-expanded-i2-detail-missing"))).toBe(
    "Question unavailable. Go back to the domain.",
  );
});

test("the flow card's input has its own full-width row above one right-aligned row: Answer, Skip, Dismiss", async () => {
  const { root } = await flowSetup(2);
  expect(ids(root, "answer-flow-ask-i1-answer")).toEqual([
    "answer-flow-ask-i1-answer",
    "answer-flow-ask-i1-answer-field",
    "answer-flow-ask-i1-answer-actions",
    "answer-flow-ask-i1-answer-submit",
    "answer-flow-ask-i1-answer-skip",
    "answer-flow-ask-i1-answer-dismiss",
  ]);
  expect(ids(get(root, "answer-flow-ask-i1-answer"), "answer-flow-ask-i1-answer-")).toEqual([
    "answer-flow-ask-i1-answer-field",
  ]);
  expect(ids(get(root, "answer-flow-ask-i1-answer-actions"), "answer-flow-ask-i1-answer-")).toEqual(
    [
      "answer-flow-ask-i1-answer-actions",
      "answer-flow-ask-i1-answer-submit",
      "answer-flow-ask-i1-answer-skip",
      "answer-flow-ask-i1-answer-dismiss",
    ],
  );
  const buttons = get(root, "answer-flow-ask-i1-answer-actions").children[0] as Node;
  expect(buttons.styles.justify_end).toBe(true);
  expect(get(root, "answer-flow-ask-i1-answer-skip").styles.bg).toBe(theme().raised);
  expect(get(root, "answer-flow-ask-i1-answer-dismiss").styles.bg).toBe(theme().raised);
  expect(get(root, "answer-flow-ask-i1-answer-field").styles.pt).toBe(4);
});

test("Skip advances to the next question with the skip transition and counts it as skipped", async () => {
  const { ctx, view, render, root } = await flowSetup(3);
  get(root, "answer-flow-ask-i1-answer-skip").click!({}, ctx.cx);
  expect(view.answerFlowMotion?.action).toBe("skipped");
  ctx.tick(600);
  await settle();
  expect([view.answerFlow?.current, view.answerFlow?.skipped, view.answerFlow?.answered]).toEqual([
    1,
    ["i1"],
    [],
  ]);
  expect(text(get(render(), "answer-flow-progress"))).toBe("Question 2 of 3");
  expect(host.execs.filter(({ args }) => args.includes("item"))).toEqual([]);
});

test("Dismiss closes the item through the CLI with the exact arguments, then the flow drops its card and moves on", async () => {
  const { ctx, view, render, root, backlog } = await flowSetup(3);
  host.files.set(DOC, JSON.stringify(close(backlog, "i1", true)));
  get(root, "answer-flow-ask-i1-answer-dismiss").click!({}, ctx.cx);
  expect(view.draft?.busy).toBe(true);
  await settle();
  expect(
    host.execs
      .filter(({ args }) => args.includes("close"))
      .map(({ command, args }) => [command, ...args]),
  ).toEqual([
    [
      "/usr/bin/env",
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
      "i1",
    ],
  ]);
  expect(view.answerFlow?.ids).toEqual(["i2", "i3"]);
  expect(view.answerFlow?.answered).toEqual([]);
  expect(view.answerFlow?.skipped).toEqual([]);
  expect(flowCardIds(render())).toEqual([
    "answer-flow-card-i2",
    "answer-flow-card-i3",
    "answer-flow-card-done",
  ]);
  expect(text(get(render(), "answer-flow-progress"))).toBe("Question 1 of 2");
});

test("dismissing the lone question returns to the domain without a summary", async () => {
  focusDomain("alpha");
  const backlog = withManyAsks(1);
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  host.files.set(DOC, JSON.stringify(close(backlog, "i1", true)));
  get(render(), "answer-flow-ask-i1-answer-dismiss").click!({}, ctx.cx);
  await settle();

  expect(view.answerFlowMotion?.action).toBe("exit");
  expect(ids(render(), "answer-flow-card-")).toEqual(["answer-flow-card-i1"]);
  ctx.tick(600);
  await settle();
  expect(ids(render(), "screen-answer-flow")).toEqual([]);
  expect(trail(render())).toBe("⌂ › alpha");
});

test("a refused Dismiss shows the CLI's message inline and stays on the question", async () => {
  const { ctx, view, render, root } = await flowSetup(2);
  host.execExit = { code: 1, stderr: "refused: i1 is already dismissed" };
  get(root, "answer-flow-ask-i1-answer-dismiss").click!({}, ctx.cx);
  await settle();
  const after = render();
  expect(text(get(after, "answer-flow-ask-i1-answer-error"))).toBe(
    "refused: i1 is already dismissed",
  );
  expect(view.answerFlow?.ids).toEqual(["i1", "i2"]);
  expect(view.draft?.busy).toBe(false);
  expect(get(after, "answer-flow-ask-i1-answer-dismiss").click).toBeDefined();
  expect(get(after, "answer-flow-ask-i1-answer-skip").click).toBeDefined();
});

test("Skip and Dismiss are inert while an answer or dismissal is running", async () => {
  const { ctx, view, render, root } = await flowSetup(2);
  get(root, "answer-flow-ask-i1-answer-dismiss").click!({}, ctx.cx);
  const busy = render();
  expect(view.draft?.busy).toBe(true);
  expect(get(busy, "answer-flow-ask-i1-answer-skip").click).toBe(undefined);
  expect(get(busy, "answer-flow-ask-i1-answer-dismiss").click).toBe(undefined);
});

test("the detail page's answer row is unchanged: the field and Answer on one row, no Skip or Dismiss", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withAsk()));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const root = render();
  expect(ids(root, "ask-answer")).toEqual(["ask-answer", "ask-answer-field", "ask-answer-submit"]);
});

// i1 and i2 open, i3 building, i4 done; the queue holds i2 and i1 (on two machines), the closed
// i4, and an id the document no longer has.
const withQueue = (): Backlog => {
  let backlog = add(emptyBacklog("alpha", null), "First");
  backlog = add(backlog, "Second");
  backlog = add(backlog, "Third", { status: "building" });
  backlog = add(backlog, "Fourth");
  return close(backlog, "i4", false);
};
const OUTBOX = JSON.stringify({
  domain: "alpha",
  events: [
    {
      id: "4",
      kind: "settled",
      attrs: { delegate: "fix", address: "t9" },
      fields: { title: "Fix it", wiki: ["a", "b"] },
      text: "verify the report",
    },
    { id: "5", kind: "legacy", attrs: {}, fields: {}, text: "an old line" },
  ],
});

test("shows a visible error when a CLI read reports that hc cannot run", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  watchFailures.set("snapshot:alpha", { code: 127, stderr: "hc: executable not found" });
  const { render } = await mount();
  await settle();
  expect(text(get(render(), "coordinate-cli-error"))).toContain("hc: executable not found");
});

test("keeps healthy snapshot sources when another source fails", async () => {
  host.files.set(CONFIG_PATH, JSON.stringify({ state_backend: "herdr-doc", state_home: "finbar" }));
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  watchData.set("queue:alpha", JSON.stringify({ ok: false, error: "queue unavailable" }));
  watchData.set("outbox:alpha", OUTBOX);
  watchData.set("wiki:alpha", JSON.stringify({ domain: "alpha", pages: [], invalid: [] }));
  const { view } = await mount();
  expect(view.queues.get("alpha")).toEqual([]);
  expect(view.outboxes.get("alpha")).toHaveLength(2);
  expect(view.wikis.get("alpha")).toEqual([]);
  expect(watchReads.filter((args) => args.includes("snapshot"))).toHaveLength(1);
});

test("reads queue, outbox and wiki in one CLI snapshot after each domain load", async () => {
  host.files.set(CONFIG_PATH, JSON.stringify({ state_backend: "herdr-doc", state_home: "finbar" }));
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  const { ctx, view } = await mount();
  expect(watchReads.filter((args) => args.includes("snapshot"))).toEqual([
    [...cliPrefix.slice(1), "panel", "snapshot", "--json", "--domain", "alpha"],
  ]);
  view.load(ctx.cx);
  await settle();
  expect(watchReads.filter((args) => args.includes("snapshot"))).toHaveLength(2);
});

test("lists queued items only in a Queued group in routing order, with machine and position", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  host.files.set(
    `${STATE}/capacity/alpha.json`,
    JSON.stringify({
      version: 1,
      nextOrder: 5,
      entries: [
        { item: "i2", machine: "local", order: 1 },
        { item: "i4", machine: "local", order: 2 },
        { item: "i1", machine: "box", order: 3 },
        { item: "i9", machine: "local", order: 4 },
      ],
    }),
  );
  const { render } = await mount();
  const root = render();
  expect(ids(root, "group-").filter((id) => !id.includes("-", "group-".length))).toEqual([
    "group-building",
    "group-queued",
    "group-done",
  ]);
  expect(ids(root, "item-")).toEqual(["item-i3", "item-i2", "item-i1", "item-i4"]);
  expect([text(get(root, "queued-i2")), text(get(root, "queued-i1"))]).toEqual([
    "local · #1",
    "box · #1",
  ]);
  expect(ids(root, "queued-")).toEqual(["queued-i2", "queued-i1"]);
});

test("shows no Queued group and an empty Outbox when the files are invalid", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  host.files.set(`${STATE}/capacity/alpha.json`, "not json");
  host.files.set(`${STATE}/watch/alpha.json`, "not json");
  const { render } = await mount();
  const root = render();
  expect(ids(root, "group-queued")).toEqual([]);
  expect(ids(root, "item-")).toEqual(["item-i3", "item-i2", "item-i1", "item-i4"]);
  expect(text(get(root, "page-outbox"))).toBe("Outbox 0");
});

test("opens the Outbox page from the Lists card, listing each undelivered event", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  host.files.set(
    `${STATE}/watch/alpha.json`,
    JSON.stringify({ outbox: JSON.parse(OUTBOX).events, unreachable: [] }),
  );
  const { ctx, render } = await mount();
  expect(text(get(render(), "page-outbox"))).toBe("Outbox 2");
  openPage(render(), "outbox", ctx.cx);
  const root = render();
  expect(trail(root)).toBe("⌂ › alpha › Outbox");
  expect(text(get(root, "outbox-header"))).toBe("Undelivered watcher events");
  expect(text(get(root, "outbox-4"))).toBe(
    "e4 settled delegate=fix address=t9 title: Fix it wiki: a wiki: b verify the report",
  );
  expect(text(get(root, "outbox-5"))).toBe("e5 legacy an old line");
});

test("shows None on the Outbox page when nothing waits for delivery", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  const { ctx, render } = await mount();
  openPage(render(), "outbox", ctx.cx);
  expect(text(get(render(), "outbox-empty"))).toBe("None");
});

// TextView.markdown is the only factory the renderer records `styles.markdown` for.
const markdownOf = (root: Node, id: string) => get(root, id).styles.markdown;

test("renders Markdown siblings natively on the detail screen and keeps text fields plain", async () => {
  focusDomain("alpha");
  const ask = {
    questionMarkdown: "- Which `store`?",
    context: null,
    contextMarkdown: "Two parts:\n\n- speed\n- size",
    options: ["json", "sqlite"],
    optionDetailsMarkdown: ["Plain `JSON`", ""],
    rec: "json",
    recReason: null,
    recReasonMarkdown: "**simple**",
    discuss: { note: "", noteMarkdown: "- why", at: "2026-11-17" },
  };
  const backlog = add(emptyBacklog("alpha", null), "Pick a store", {
    status: "waiting-user",
    ask,
    answered: [
      {
        ...ask,
        discuss: null,
        answerMarkdown: "use `json`",
        note: null,
        noteMarkdown: "because\n\n- safe",
        answeredAt: "2026-11-16",
      },
    ],
    decided: [
      { markdown: "## Plan\n\n1. a", at: "2026-11-16" },
      { text: "Keep it read-only", at: "2026-11-16" },
    ],
  });
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  toggleAnswered(render, 0, ctx.cx);
  const root = render();

  expect(
    [
      "ask-question-markdown",
      "ask-context-markdown",
      "ask-detail-0-markdown",
      "ask-rec-reason-markdown",
      "ask-discuss-note-markdown",
      "ask-answered-0-answer-markdown",
      "ask-answered-0-answer-note-markdown",
      "decided-0-markdown",
    ].map((id) => markdownOf(root, id)),
  ).toEqual([
    "\\- Which `store`?",
    "Two parts:\n\n- speed\n- size",
    "Plain `JSON`",
    "**simple**",
    "- why",
    "use `json`",
    "because\n\n- safe",
    "## Plan\n\n1. a",
  ]);
  expect(ids(root, "ask-detail-1")).toEqual([]);
  expect(ids(root, "decided-1-markdown")).toEqual([]);
  expect(text(get(root, "decided-1"))).toBe("Keep it read-only 2026-11-16");
});

test("renders Markdown focus, policies and outcomes, and text when there is none", async () => {
  focusDomain("alpha");
  const closed = closeItem(add(emptyBacklog("alpha", null), "Ship it"), {
    id: "i1",
    outcome: "",
    outcomeMarkdown: "Shipped:\n\n- green",
    dismissed: false,
    now: NOW,
  });
  if (!closed.ok) throw new Error(closed.reason);
  const backlog: Backlog = {
    ...closed.backlog,
    focusMarkdown: "Ship `v2`",
    policies: [
      { id: "p1", markdown: "Green only:\n\n- lint", at: "2026-11-01" },
      { id: "p2", text: "Plain policy", at: "2026-11-02" },
    ],
    nextPolicyId: 3,
  };
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  let root = render();
  expect(markdownOf(root, "focus-markdown")).toEqual("Ship `v2`");

  openPage(root, "policies", ctx.cx);
  root = render();
  expect(markdownOf(root, "policy-p1-markdown")).toEqual("Green only:\n\n- lint");
  expect(ids(root, "policy-p2-markdown")).toEqual([]);
  expect(text(get(root, "policy-p2"))).toBe("Plain policy 2026-11-02");

  openDetail(view, "i1", ctx.cx);
  root = render();
  expect(markdownOf(root, "fact-outcome-markdown")).toEqual("Shipped:\n\n- green");
});

test("renders a finding's Markdown detail natively", async () => {
  focusDomain("alpha");
  const original = withFindings();
  host.files.set(
    DOC,
    JSON.stringify({
      ...original,
      findings: original.findings.map((finding) =>
        finding.id === "f3" ? { ...finding, detail: null, detailMarkdown: "- step one" } : finding,
      ),
    }),
  );
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f3").click!({}, ctx.cx);
  expect(markdownOf(render(), "fact-detail-markdown")).toEqual("- step one");
});

const markdownAsk = (questionMarkdown: string) => ({
  questionMarkdown,
  context: null,
  contextMarkdown: "Because **speed**",
  options: ["A", "B"],
  rec: null,
  recReason: null,
  discuss: null,
});

test("renders a Markdown question in the answer flow and a plain caption on its preview", async () => {
  focusDomain("alpha");
  let backlog = add(emptyBacklog("alpha", null), "First", {
    status: "waiting-user",
    ask: markdownAsk("Pick `one`?"),
  });
  backlog = add(backlog, "Second", {
    status: "waiting-user",
    ask: markdownAsk("Use **this** one?"),
  });
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  const root = measureFlow(render(), ctx.cx, render, [
    { id: "i1", expandedHeight: 248 },
    { id: "i2", expandedHeight: 176 },
  ]);
  expect([
    markdownOf(root, "answer-flow-ask-i1-question-markdown"),
    markdownOf(root, "answer-flow-ask-i1-context-markdown"),
    text(get(root, "answer-flow-preview-i2-question")),
  ]).toEqual(["Pick `one`?", "Because **speed**", "a2 Use this one?"]);
});

test("renders a finding's Markdown outcome natively", async () => {
  focusDomain("alpha");
  const original = withFindings();
  const backlog: Backlog = {
    ...original,
    findings: original.findings.map((finding) =>
      finding.id === "f4"
        ? { ...finding, outcome: null, outcomeMarkdown: "Fixed in `abc`" }
        : finding,
    ),
  };
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  const closed = backlog.findings.find((finding) => finding.id === "f4");
  if (closed === undefined) throw new Error("missing finding f4");
  view.openFinding(closed, ctx.cx as never);
  expect(markdownOf(render(), "fact-outcome-markdown")).toBe("Fixed in `abc`");
});

const WIKI = JSON.stringify({
  domain: "alpha",
  path: `${STATE}/wiki/alpha`,
  lastLint: "2026-11-22",
  pages: [
    {
      name: "poll-interval",
      description: "Why the watcher polls every 5s",
      type: "decision",
      covers: [{ repo: "github.com/acme/widgets", globs: ["src/*.ts", "lib/**"] }],
      created: "2026-11-20",
      updated: "2026-11-21",
      sources: ["item:i1", "policy:p1"],
      supersedes: [],
    },
    {
      name: "flaky-ci",
      description: "CI times out under load",
      type: "problem",
      covers: [],
      created: "2026-11-19",
      updated: "2026-11-19",
      sources: [],
      supersedes: ["old-ci"],
    },
  ],
  invalid: [],
});
const wikiShow = (name: string, body: string) =>
  JSON.stringify({
    domain: "alpha",
    name,
    file: `${STATE}/wiki/alpha/${name}.md`,
    meta: null,
    errors: [],
    body,
  });
const withPolicies = (): Backlog => ({
  ...withQueue(),
  policies: [
    { id: "p1", text: "poll every 5s", at: "2026-11-23", wiki: "poll-interval" },
    { id: "p2", text: "never push", at: "2026-11-23", wiki: "no-push" },
  ],
  nextPolicyId: 3,
});

test("opens the Wiki page from the Lists card, listing each page in index order", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  watchData.set("wiki:alpha", WIKI);
  const { ctx, render } = await mount();
  expect(text(get(render(), "page-wiki"))).toBe("Wiki 2");
  openPage(render(), "wiki", ctx.cx);
  const root = render();
  expect(trail(root)).toBe("⌂ › alpha › Wiki");
  expect(text(get(root, "wiki-header"))).toBe("Wiki pages");
  expect(ids(root, "wiki-row-")).toEqual(["wiki-row-poll-interval", "wiki-row-flaky-ci"]);
  expect(text(get(root, "wiki-row-poll-interval"))).toBe(
    "poll-interval decision Why the watcher polls every 5s",
  );
  expect(text(get(root, "wiki-row-flaky-ci"))).toBe("flaky-ci problem CI times out under load");
});

test("shows None on the Wiki page and a 0 count when the wiki read fails", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  watchData.set("wiki:alpha", "not json");
  const { ctx, render } = await mount();
  expect(text(get(render(), "page-wiki"))).toBe("Wiki 0");
  openPage(render(), "wiki", ctx.cx);
  expect(text(get(render(), "wiki-empty"))).toBe("None");
});

test("opens a wiki page with its frontmatter facts and its body as Markdown", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  watchData.set("wiki:alpha", WIKI);
  watchData.set(
    "wiki-show:alpha:poll-interval",
    wikiShow("poll-interval", "# Poll\n\nWhy **5s**.\n"),
  );
  const { ctx, render } = await mount();
  openPage(render(), "wiki", ctx.cx);
  press(render(), "wiki-row-poll-interval", ctx.cx);
  await settle();
  expect(watchReads.at(-1)).toEqual([
    ...cliPrefix.slice(1),
    "wiki",
    "show",
    "--domain",
    "alpha",
    "--json",
    "--",
    "poll-interval",
  ]);
  const root = render();
  expect(trail(root)).toBe("⌂ › alpha › Wiki › poll-interval");
  expect(
    [
      "wiki-fact-description",
      "wiki-fact-type",
      "wiki-fact-created",
      "wiki-fact-updated",
      "wiki-fact-covers",
      "wiki-fact-sources",
      "wiki-fact-supersedes",
    ].map((id) => text(get(root, id))),
  ).toEqual([
    "Description Why the watcher polls every 5s",
    "Type decision",
    "Created 2026-11-20",
    "Updated 2026-11-21",
    "Covers github.com/acme/widgets: src/*.ts, lib/**",
    "Sources policy:p1",
    "Supersedes None",
  ]);
  expect(markdownOf(root, "wiki-fact-sources-0-markdown")).toBe(
    "item\\:[◆ i1 First](coordinate-panel:i1)",
  );
  expect(get(root, "wiki-page-markdown-poll-interval").styles.markdown).toBe(
    "# Poll\n\nWhy **5s**.\n",
  );
  press(root, "crumb-wiki", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › Wiki");
});

test("shows a wiki page's facts and no body when its read fails", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  watchData.set("wiki:alpha", WIKI);
  const { ctx, render } = await mount();
  openPage(render(), "wiki", ctx.cx);
  press(render(), "wiki-row-flaky-ci", ctx.cx);
  await settle();
  const root = render();
  expect(trail(root)).toBe("⌂ › alpha › Wiki › flaky-ci");
  expect(text(get(root, "wiki-fact-supersedes"))).toBe("Supersedes old-ci");
  expect(ids(root, "wiki-page-body")).toEqual([]);
});

test("links a policy's wiki citation to the page the domain wiki lists, else leaves it plain", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPolicies()));
  watchData.set("wiki:alpha", WIKI);
  watchData.set("wiki-show:alpha:poll-interval", wikiShow("poll-interval", "Why.\n"));
  const { ctx, render } = await mount();
  openPage(render(), "policies", ctx.cx);
  let root = render();
  expect([text(get(root, "policy-wiki-p1")), text(get(root, "policy-wiki-p2"))]).toEqual([
    "wiki: [[poll-interval]]",
    "wiki: [[no-push]]",
  ]);
  expect(get(root, "policy-wiki-p1").styles.text_color).toBe(theme().accent);
  expect(get(root, "policy-wiki-p2").click).toBe(undefined);
  press(root, "policy-wiki-p1", ctx.cx);
  await settle();
  root = render();
  expect(trail(root)).toBe("⌂ › alpha › Wiki › poll-interval");
  expect(get(root, "wiki-page-markdown-poll-interval").styles.markdown).toBe("Why.\n");
});

const retroRef = (name: string, session: string) => ({
  name,
  session,
  branch: null,
  worktree: "/wiki",
  brief: "",
  report: "",
});
const withRetros = (): Backlog => ({
  ...withQueue(),
  minimumReaderVersion: 2,
  findings: [
    {
      id: "f5",
      kind: "opportunity",
      title: "Brief the stop point",
      detail: "Say when to stop.",
      path: null,
      from: null,
      source: "retro:retro-fix-a",
      status: "open",
      closedAt: null,
      outcome: null,
    },
  ],
  nextId: 6,
  retros: [
    {
      id: "r1",
      item: "i1",
      session: "s-impl",
      reason: "problem",
      status: "done",
      delegate: retroRef("retro-fix-a", "s-retro-1"),
      createdAt: "2026-12-01T10:00:00.000Z",
      closedAt: "2026-12-01T12:00:00.000Z",
      wiki: "poll-interval",
      findings: ["f5"],
      outcomeMarkdown: "One finding.",
    },
    {
      id: "r2",
      session: "s-other",
      reason: "every-5th",
      status: "running",
      delegate: retroRef("retro-other", "s-retro-2"),
      createdAt: "2026-12-02T10:00:00.000Z",
      closedAt: null,
      findings: [],
    },
  ],
  nextRetroId: 3,
});

test("opens the Retros page from the Lists card, newest first, with linked subjects, wiki and findings", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withRetros()));
  watchData.set("wiki:alpha", WIKI);
  watchData.set("wiki-show:alpha:poll-interval", wikiShow("poll-interval", "Why.\n"));
  const { ctx, render } = await mount();
  expect(text(get(render(), "page-retros"))).toBe("Retros 1");
  openPage(render(), "retros", ctx.cx);
  let root = render();
  expect(trail(root)).toBe("⌂ › alpha › Retros");
  expect(text(get(root, "retros-header"))).toBe("Retros");
  expect(ids(root, "retro-").filter((id) => /^retro-r\d+$/.test(id))).toEqual([
    "retro-r2",
    "retro-r1",
  ]);
  expect(text(get(root, "retro-r2"))).toBe(
    "r2 retro-other Running gone Reviews session s-other Reason: every-5th",
  );
  expect(markdownOf(root, "retro-subject-r1")).toBe(
    "Reviews [◆ i1 First](coordinate-panel:i1)\\, session s\\-impl",
  );
  expect(markdownOf(root, "retro-findings-r1")).toBe(
    "Findings\\: [✦ f5 Brief the stop point](coordinate-panel:f5)",
  );
  expect([text(get(root, "retro-reason-r1")), text(get(root, "retro-wiki-r1"))]).toEqual([
    "Reason: problem",
    "wiki: [[poll-interval]]",
  ]);
  expect(ids(root, "retro-wiki-r2")).toEqual([]);
  press(root, "retro-wiki-r1", ctx.cx);
  await settle();
  root = render();
  expect(trail(root)).toBe("⌂ › alpha › Wiki › poll-interval");
});

test("shows a live retro delegate on its retro row, never under Unfiled delegates", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withRetros()));
  host.terminals.push(
    agent("t2", "s-retro-2", "idle", { name: "retro-other" }),
    agent("t3", "s-child", "working", { name: "retro-child", parent: "t2" }),
  );
  const { ctx, render } = await mount();
  expect(ids(render(), "unfiled")).toEqual([]);
  openPage(render(), "retros", ctx.cx);
  const root = render();
  expect([
    text(get(root, "retro-delegate-r2")),
    get(root, "retro-delegate-r2").styles.text_color,
    text(get(root, "retro-delegate-r1")),
    text(get(root, "retro-child-t3")),
  ]).toEqual(["idle", "#737373", "gone", "retro-child working"]);
});

test("shows None on the Retros page of a backlog from before retros", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  const { ctx, render } = await mount();
  expect(text(get(render(), "page-retros"))).toBe("Retros 0");
  openPage(render(), "retros", ctx.cx);
  expect(text(get(render(), "retros-empty"))).toBe("None");
});

const withPrLinks = (): Backlog => {
  const base = withQueue();
  return {
    ...base,
    items: base.items.map((item) =>
      item.id === "i1"
        ? { ...item, prs: ["github.com/a/b#7", "github.com/a/b#9"] }
        : item.id === "i2"
          ? { ...item, prs: ["github.com/a/b#7"] }
          : item,
    ),
    prSubscriptions: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        pr: "github.com/a/b#7",
        linked: true as const,
        baseline: {
          status: {
            state: "open" as const,
            checks: "none" as const,
            review: "none" as const,
            url: "u",
          },
          ids: [],
        },
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        pr: "github.com/a/b#8",
        baseline: {
          status: {
            state: "open" as const,
            checks: "none" as const,
            review: "none" as const,
            url: "u",
          },
          ids: [],
        },
      },
    ],
  };
};

test("lists the domain's PR subscriptions on the Subscriptions page with their linked items", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  const { ctx, render } = await mount();
  expect(text(get(render(), "page-subscriptions"))).toBe("Subscriptions 2");
  openPage(render(), "subscriptions", ctx.cx);
  const root = render();
  expect(trail(root)).toBe("⌂ › alpha › Subscriptions");
  expect(text(get(root, "subscription-github.com/a/b#7"))).toBe("a/b#7 Linked");
  expect(text(get(root, "subscription-pr-github.com/a/b#7"))).toBe("a/b#7");
  expect(markdownOf(root, "subscription-items-github.com/a/b#7")).toBe(
    "Items\\: [◆ i1 First](coordinate-panel:i1)\\, [◆ i2 Second](coordinate-panel:i2)",
  );
  expect(text(get(root, "subscription-github.com/a/b#8"))).toBe("a/b#8 Manual Items: none");
});

test("shows each subscription's last and next check on its row, with a snooze icon when idle", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  const now = Date.now();
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      {
        pr: "github.com/a/b#7",
        status: { state: "open", url: "u" },
        lastCheckedAt: new Date(now - 4 * 60_000 - 5_000).toISOString(),
        nextCheckAt: new Date(now + 11 * 60_000 + 5_000).toISOString(),
        paceReason: "quiet",
      },
      {
        pr: "github.com/a/b#8",
        status: { state: "merged", url: "u" },
        lastCheckedAt: new Date(now - 30 * 60_000).toISOString(),
        nextCheckAt: new Date(now + 30 * 60_000 + 5_000).toISOString(),
        paceReason: "idle item (hourly)",
      },
    ]),
  );
  const { ctx, render } = await mount();
  openPage(render(), "subscriptions", ctx.cx);
  const root = render();
  expect(text(get(root, "subscription-watch-github.com/a/b#7"))).toBe("4m ago · next 11m · quiet");
  expect((get(root, "subscription-watch-github.com/a/b#7").nodes[0] as Node).styles.asset).toBe(
    undefined,
  );
  expect(text(get(root, "subscription-watch-github.com/a/b#8"))).toBe("30m ago · next 30m");
  expect((get(root, "subscription-watch-github.com/a/b#8").nodes[0] as Node).styles.asset).toBe(
    "mods/coordinate-panel/moon.svg",
  );
});

test("opens a subscribed PR from the Subscriptions page: the status URL when known, else derived", async () => {
  focusDomain("alpha");
  const doc = withPrLinks();
  host.files.set(DOC, JSON.stringify(doc));
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      { pr: "github.com/a/b#7", status: { state: "open", url: "https://x.test/p7" } },
    ]),
  );
  const { ctx, render } = await mount();
  const opened: string[] = [];
  Object.assign(ctx.cx, { open_url: (url: string) => opened.push(url) });
  openPage(render(), "subscriptions", ctx.cx);
  const root = render();
  press(root, "subscription-pr-github.com/a/b#7", ctx.cx);
  press(root, "subscription-pr-github.com/a/b#8", ctx.cx);
  expect(opened).toEqual(["https://x.test/p7", "https://github.com/a/b/pull/8"]);
});

test("opens an item's PR from its Details with the status URL when known", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      { pr: "github.com/a/b#7", status: { state: "open", url: "https://x.test/p7" } },
    ]),
  );
  const { ctx, render, view } = await mount();
  const opened: string[] = [];
  Object.assign(ctx.cx, { open_url: (url: string) => opened.push(url) });
  openDetail(view, "i1", ctx.cx);
  expect(text(get(render(), "fact-prs-0"))).toBe("a/b#7");
  press(render(), "fact-prs-0", ctx.cx);
  expect(opened).toEqual(["https://x.test/p7"]);
});

test("shows None on the Subscriptions page of a domain with no subscriptions", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  const { ctx, render } = await mount();
  expect(text(get(render(), "page-subscriptions"))).toBe("Subscriptions 0");
  openPage(render(), "subscriptions", ctx.cx);
  expect(text(get(render(), "subscriptions-empty"))).toBe("None");
});

test("shows an item's linked pull requests in its Details, one per row", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  const { ctx, render, view } = await mount();
  openDetail(view, "i1", ctx.cx);
  expect([text(get(render(), "fact-prs-0")), text(get(render(), "fact-prs-1"))]).toEqual([
    "a/b#7",
    "a/b#9",
  ]);
  const opened: string[] = [];
  Object.assign(ctx.cx, { open_url: (url: string) => opened.push(url) });
  press(render(), "fact-prs-0", ctx.cx);
  press(render(), "fact-prs-1", ctx.cx);
  expect(opened).toEqual(["https://github.com/a/b/pull/7", "https://github.com/a/b/pull/9"]);
  openDetail(view, "i3", ctx.cx);
  expect(ids(render(), "fact-prs")).toEqual([]);
});

test("an item with one PR keeps a single badge that opens it without opening the item", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  const { ctx, render } = await mount();
  const opened: string[] = [];
  Object.assign(ctx.cx, { open_url: (url: string) => opened.push(url) });
  const root = render();
  expect([
    ids(root, "pr-i2-"),
    text(get(root, "pr-i2-github.com/a/b#7")),
    ids(root, "pr-i3-"),
    ids(root, "prs-i2"),
  ]).toEqual([["pr-i2-github.com/a/b#7-hover", "pr-i2-github.com/a/b#7"], "#7", [], []]);
  let stopped = 0;
  const cx = Object.assign(ctx.cx, { stop_propagation: () => (stopped += 1) });
  press(root, "pr-i2-github.com/a/b#7", cx);
  expect([opened, stopped]).toEqual([["https://github.com/a/b/pull/7"], 1]);
});

test("an item with several PRs draws one stacked badge with the count and no per-PR badges", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      { pr: "github.com/a/b#7", status: { state: "merged", url: "https://x.test/7" } },
      { pr: "github.com/a/b#9", status: { state: "closed", url: "https://x.test/9" } },
    ]),
  );
  const { render } = await mount();
  const root = render();
  expect([
    ids(root, "pr-i1-"),
    text(get(root, "prs-i1")),
    get(root, "prs-i1-menu").styles.open,
    ids(root, "prs-i1-options"),
  ]).toEqual([[], "2", false, []]);
});

test("the PR stack menu lists each PR with its title and a row opens its page without opening the item", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      {
        pr: "github.com/a/b#7",
        status: { state: "open", url: "https://x.test/7", title: "Fix the thing" },
      },
    ]),
  );
  const { ctx, render } = await mount();
  const opened: string[] = [];
  let stopped = 0;
  const cx = Object.assign(ctx.cx, {
    open_url: (url: string) => opened.push(url),
    stop_propagation: () => (stopped += 1),
  });
  const setOpen = (open: boolean) =>
    (get(render(), "prs-i1-menu").styles.on_open_change as (open: boolean, cx: unknown) => void)(
      open,
      cx,
    );
  setOpen(true);
  const root = render();
  expect([
    get(root, "prs-i1-menu").styles.open,
    ids(root, "prs-i1-option-"),
    text(get(root, "prs-i1-option-github.com/a/b#7")),
    text(get(root, "prs-i1-option-github.com/a/b#9")),
  ]).toEqual([
    true,
    ["prs-i1-option-github.com/a/b#7", "prs-i1-option-github.com/a/b#9"],
    "a/b#7 Fix the thing",
    "a/b#9",
  ]);
  press(root, "prs-i1-option-github.com/a/b#7", cx);
  expect([opened, stopped >= 1, get(render(), "prs-i1-menu").styles.open]).toEqual([
    ["https://x.test/7"],
    true,
    false,
  ]);
});

const listed = (pr: string, number: number, title: string) => ({
  id: "33333333-3333-4333-8333-333333333333",
  pr,
  baseline: {
    status: {
      state: "open",
      url: `https://git.trex-neon.ts.net/wyattjoh/x/pulls/${number}`,
      draft: false,
      checks: "unknown",
      review: "none",
    },
    ids: [],
  },
  linked: true,
  status: {
    state: "merged",
    url: `https://git.trex-neon.ts.net/wyattjoh/x/pulls/${number}`,
    draft: false,
    checks: "unknown",
    review: "none",
    title,
  },
  statusSource: "watch",
  lastCheckedAt: "2026-12-11T02:43:18.796Z",
  paceReason: "not polled: merged",
});

test("the PR stack menu shows the titles of a real pr list --json output for a Forgejo domain", async () => {
  focusDomain("alpha");
  const refs = [
    "git.trex-neon.ts.net/wyattjoh/tailscale#76",
    "git.trex-neon.ts.net/wyattjoh/nix#179",
  ];
  const base = withPrLinks();
  host.files.set(
    DOC,
    JSON.stringify({
      ...base,
      items: base.items.map((item) => (item.id === "i1" ? { ...item, prs: refs } : item)),
    }),
  );
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      listed(refs[0]!, 76, "feat(policy): grant Strix access to the media MCP Service"),
      listed(refs[1]!, 179, "feat(deepthought): retire the old Langfuse stack"),
    ]),
  );
  const { ctx, render } = await mount();
  (get(render(), "prs-i1-menu").styles.on_open_change as (open: boolean, cx: unknown) => void)(
    true,
    ctx.cx,
  );
  const root = render();
  expect([
    text(get(root, `prs-i1-option-${refs[0]}`)),
    text(get(root, `prs-i1-option-${refs[1]}`)),
  ]).toEqual([
    "wyattjoh/tailscale#76 feat(policy): grant Strix access to the media MCP Service",
    "wyattjoh/nix#179 feat(deepthought): retire the old Langfuse stack",
  ]);
});

test("tones a single PR badge by the PR's state, and mutes it on a failed read", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      { pr: "github.com/a/b#7", status: { state: "merged", url: "https://x.test/p" } },
    ]),
  );
  const { ctx, render } = await mount();
  const opened: string[] = [];
  Object.assign(ctx.cx, { open_url: (url: string) => opened.push(url) });
  expect(get(render(), "pr-i2-github.com/a/b#7").styles.bg).toBe("#f9731626");
  press(render(), "pr-i2-github.com/a/b#7", Object.assign(ctx.cx, { stop_propagation: () => {} }));
  expect(opened).toEqual(["https://x.test/p"]);
});

test("tones an open PR badge green", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      { pr: "github.com/a/b#7", status: { state: "open", url: "https://x.test/p" } },
    ]),
  );
  const { render } = await mount();
  expect(get(render(), "pr-i2-github.com/a/b#7").styles.bg).toBe("#22c55e26");
});

test("tones an open draft PR badge muted", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  watchData.set(
    "prs:alpha",
    JSON.stringify([
      { pr: "github.com/a/b#7", status: { state: "open", url: "https://x.test/p", draft: true } },
    ]),
  );
  const { render } = await mount();
  expect(get(render(), "pr-i2-github.com/a/b#7").styles.bg).toBe("#a3a3a326");
  expect(hoverText(render(), "pr-i2-github.com/a/b#7")).toContain("Draft draft");
});

test("keeps the muted PR badge when the PR read fails", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  watchFailures.set("prs:alpha", { code: 1, stderr: "boom" });
  const { render } = await mount();
  expect(get(render(), "pr-i2-github.com/a/b#7").styles.bg).toBe("#a3a3a326");
});

// The renderer's herdr mock reports /Users/test as the home folder.
test("stacks an item's Touches one per row and shows the home folder as ~", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify(
      add(emptyBacklog("alpha", null), "Long paths", {
        touches: ["/Users/test/Code/skills/view.ts", "/Users/test2/Code/b.ts", "/opt/c.ts"],
      }),
    ),
  );
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const root = render();
  const values = get(root, "fact-touches-values");
  expect(values.kind).toBe("v_flex");
  expect(ids(root, "fact-touches-value-")).toEqual([
    "fact-touches-value-0",
    "fact-touches-value-1",
    "fact-touches-value-2",
  ]);
  expect(
    [0, 1, 2].map((index) => {
      const value = get(root, `fact-touches-value-${index}`);
      return [text(value), value.styles.w_full, value.styles.flex_1];
    }),
  ).toEqual([
    ["~/Code/skills/view.ts", true, undefined],
    ["/Users/test2/Code/b.ts", true, undefined],
    ["/opt/c.ts", true, undefined],
  ]);
});

test("stacks a delegate's brief and report under their labels, home shown as ~", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify(
      add(emptyBacklog("alpha", null), "Delegated", {
        status: "delegated",
        delegates: [
          {
            ...ref("runner", "s-w"),
            brief: "/Users/test/Code/wt/.scratch/BRIEF.md",
            report: "/Users/test2/REPORT.md",
          },
        ],
      }),
    ),
  );
  const { ctx, render } = await mount();
  get(render(), "item-i1").click!({}, ctx.cx);
  const root = render();
  expect(get(root, "delegate-s-w-brief").kind).toBe("v_flex");
  expect([text(get(root, "delegate-s-w-brief")), text(get(root, "delegate-s-w-report"))]).toEqual([
    "Brief ~/Code/wt/.scratch/BRIEF.md",
    "Report /Users/test2/REPORT.md",
  ]);
});

test("shows a home boundary path as ~ but removes it by its full path", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      boundary: {
        owned: ["/Users/test/Code/repo"],
        adjacent: ["/Users/test2/repo"],
        checkouts: { "/Users/test/Code/repo": { strix: "/Users/test/src/repo" } },
      },
    }),
  );
  const { ctx, render } = await mount();
  openPage(render(), "boundary", ctx.cx);
  let root = render();
  expect(
    ["boundary-alpha-owned-/Users/test/Code/repo", "boundary-alpha-adjacent-/Users/test2/repo"].map(
      (id) => text(get(root, id)),
    ),
  ).toEqual(["~/Code/repo strix: ~/src/repo", "/Users/test2/repo"]);
  get(root, "delete-boundary-owned-/Users/test/Code/repo").click!({}, ctx.cx);
  get(render(), "delete-confirm-boundary-owned-/Users/test/Code/repo").click!({}, ctx.cx);
  await settle();
  expect(host.execs.map((exec) => exec.args.slice(4))).toEqual([
    ["backlog", "boundary", "rm", "/Users/test/Code/repo", "--domain", "alpha", "--json"],
  ]);
});

// A prose link's click, as the Markdown view reports it.
const clickLink = (root: Node, id: string, url: string, cx: unknown) => {
  const onLinkClick = get(root, id).styles.on_link_click;
  if (typeof onLinkClick !== "function") throw new Error(id + " has no link handler");
  onLinkClick(url, cx);
};

test("links a known id in a plain decision and opens that item when clicked", async () => {
  focusDomain("alpha");
  let backlog = add(emptyBacklog("alpha", null), "Pick a store", {
    decided: [
      { text: "Follow i2, not i99", at: "2026-11-16" },
      { text: "No ids here", at: "2026-11-16" },
    ],
  });
  backlog = add(backlog, "Write the store");
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, view, render } = await mount();
  openDetail(view, "i1", ctx.cx);
  const root = render();
  expect(markdownOf(root, "decided-0-markdown")).toBe(
    "Follow [◆ i2 Write the store](coordinate-panel:i2)\\, not i99",
  );
  expect(ids(root, "decided-1-markdown")).toEqual([]);
  expect(text(get(root, "decided-1"))).toBe("No ids here 2026-11-16");
  clickLink(root, "decided-0-markdown", "coordinate-panel:i2", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › i2");
  expect(text(get(render(), "detail-title"))).toBe("i2 Write the store Open");
});

test("links a finding id in a Markdown detail and opens that finding when clicked", async () => {
  focusDomain("alpha");
  const original = withFindings();
  host.files.set(
    DOC,
    JSON.stringify({
      ...original,
      findings: original.findings.map((finding) =>
        finding.id === "f3"
          ? { ...finding, detail: null, detailMarkdown: "Same as **f4**, see `f2`" }
          : finding,
      ),
    }),
  );
  const { ctx, render } = await mount();
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f3").click!({}, ctx.cx);
  const root = render();
  expect(markdownOf(root, "fact-detail-markdown")).toBe(
    "Same as **[▲ f4 Old crash](coordinate-panel:f4)**, see [▲ f2 Flaky watcher test](coordinate-panel:f2)",
  );
  clickLink(root, "fact-detail-markdown", "coordinate-panel:f4", ctx.cx);
  expect(text(get(render(), "finding-title"))).toBe("f4 Old crash");
});

test("opens the Policies page with a linked policy's row revealed", async () => {
  focusDomain("alpha");
  const policies = Array.from({ length: 12 }, (_, index) => ({
    id: "p" + (index + 1),
    text: "rule " + (index + 1),
    at: "2026-11-01",
  }));
  const backlog: Backlog = {
    ...emptyBacklog("alpha", null),
    focusMarkdown: "Follow p12",
    policies,
    nextPolicyId: 13,
  };
  host.files.set(DOC, JSON.stringify(backlog));
  const { ctx, render } = await mount();
  let root = render();
  expect(markdownOf(root, "focus-markdown")).toBe("Follow [§ p12 rule 12](coordinate-panel:p12)");
  clickLink(root, "focus-markdown", "coordinate-panel:p12", ctx.cx);
  root = render();
  expect(trail(root)).toBe("⌂ › alpha › Policies");
  expect(text(get(root, "policy-p12"))).toBe("rule 12 2026-11-01");
});

test("links ids in a wiki page body, and a web link still opens in the browser", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withQueue()));
  watchData.set("wiki:alpha", WIKI);
  watchData.set("wiki-show:alpha:poll-interval", wikiShow("poll-interval", "From i1.\n"));
  const opened: string[] = [];
  const { ctx, render } = await mount();
  Object.assign(ctx.cx, { open_url: (url: string) => opened.push(url) });
  openPage(render(), "wiki", ctx.cx);
  press(render(), "wiki-row-poll-interval", ctx.cx);
  await settle();
  const root = render();
  expect(markdownOf(root, "wiki-page-markdown-poll-interval")).toBe(
    "From [◆ i1 First](coordinate-panel:i1).\n",
  );
  clickLink(root, "wiki-page-markdown-poll-interval", "https://x.test/", ctx.cx);
  clickLink(root, "wiki-page-markdown-poll-interval", "file:///etc/passwd", ctx.cx);
  expect(opened).toEqual(["https://x.test/"]);
  clickLink(root, "wiki-page-markdown-poll-interval", "coordinate-panel:i1", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › i1");
});

// Edit and Delete on text fields.
const DECIDED_AT = "2026-11-20";
const editable = (): Backlog => {
  let backlog: Backlog = { ...emptyBacklog("alpha", null), focus: "Ship the panel" };
  backlog = add(backlog, "Pick a store", {
    decided: [
      { text: "api only", at: DECIDED_AT },
      { markdown: "**no** ui", at: DECIDED_AT },
      { text: 'Re "Ship it?": yes', at: DECIDED_AT },
    ],
  });
  backlog = add(backlog, "Old work");
  return close(backlog, "i2", false);
};
const openEditable = async (id: string) => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(editable()));
  const mounted = await mount();
  openDetail(mounted.view, id, mounted.ctx.cx);
  return mounted;
};
const keyAt = (index: number) => decisionKey(editable().items[0]!.decided[index]!, index);

// A field's chin: its buttons in order, with no hover handler on the field's row.
const chinOf = (root: Node, key: string, row: string) => [
  typeof get(root, row).styles.on_hover,
  ids(get(root, `edit-chin-${key}`), "").slice(1),
];

test("every editable field on an item shows its chin at once; only a decision has Delete", async () => {
  const { render } = await openEditable("i1");
  const root = render();
  const decision = `decision-i1-${keyAt(0)}`;
  expect([
    chinOf(root, decision, "decided-0"),
    chinOf(root, "item-i1-title", "detail-title"),
    ids(get(root, "detail"), "edit-chin-"),
  ]).toEqual([
    ["undefined", [`delete-${decision}`, `edit-${decision}`]],
    ["undefined", ["edit-item-i1-title"]],
    ["edit-chin-item-i1-title", `edit-chin-${decision}`, `edit-chin-decision-i1-${keyAt(1)}`],
  ]);
  // The answer record is read-only: no chin.
  expect(text(get(root, "decided-2"))).toBe('Re "Ship it?": yes 2026-11-20');
});

test("a closed item's outcome carries Edit alone in its chin", async () => {
  const { render } = await openEditable("i2");
  expect(chinOf(render(), "item-i2-outcome", "fact-outcome")).toEqual([
    "undefined",
    ["edit-item-i2-outcome"],
  ]);
});

test("chin buttons are ghost buttons: no fill at rest, the hover fill under the pointer", async () => {
  const { render } = await openEditable("i1");
  const root = render();
  const decision = `decision-i1-${keyAt(0)}`;
  const chin = get(root, `edit-chin-${decision}`);
  expect(
    [`edit-${decision}`, `delete-${decision}`].map((id) => [
      get(root, id).styles.bg,
      get(root, id).hoverStyles.bg,
    ]),
  ).toEqual([
    ["#00000000", theme().hover],
    ["#00000000", theme().hover],
  ]);
  expect([
    chin.styles.h,
    chin.styles.justify_content ?? chin.calls.includes("justify_end"),
  ]).toEqual([BUTTON_STYLE.height + EDIT_CHIN_INSET * 2, true]);
  expect(
    [`delete-${decision}`, `edit-${decision}`].map((id) => [
      (get(root, id).nodes[0] as Node).styles.asset,
      text(get(root, id)),
    ]),
  ).toEqual([
    ["mods/workspace-chrome/x.svg", ""],
    ["mods/coordinate-panel/pencil.svg", "Edit"],
  ]);
});

test("an open editor's chin holds Cancel then Save, and a refusal sits above the chin", async () => {
  const { ctx, view, render } = await openEditable("i1");
  const key = `decision-i1-${keyAt(0)}`;
  get(render(), `edit-${key}`).click!({}, ctx.cx);
  expect(ids(get(render(), `edit-chin-${key}`), "").slice(1)).toEqual([
    `editor-${key}-cancel`,
    `editor-${key}-save`,
  ]);
  view.fieldInput!.set_value("x");
  host.execExit = { code: 1, stdout: "", stderr: "refused" };
  get(render(), `editor-${key}-save`).click!({}, ctx.cx);
  await settle();
  host.execExit = undefined;
  const order = ids(render(), "").filter((id) =>
    [`editor-${key}`, `edit-error-row-${key}`, `edit-chin-${key}`].includes(id),
  );
  expect(order).toEqual([`editor-${key}`, `edit-error-row-${key}`, `edit-chin-${key}`]);
});

test("Delete? replaces the chin's buttons while it asks", async () => {
  const { ctx, render } = await openEditable("i1");
  const key = `decision-i1-${keyAt(0)}`;
  get(render(), `delete-${key}`).click!({}, ctx.cx);
  expect(ids(get(render(), `edit-chin-${key}`), "").slice(1)).toEqual([
    `delete-ask-${key}`,
    `delete-cancel-${key}`,
    `delete-confirm-${key}`,
  ]);
});

test("Edit opens the field's editor with its current Markdown, and Cancel closes it without a call", async () => {
  const { ctx, view, render } = await openEditable("i1");
  get(render(), `edit-decision-i1-${keyAt(1)}`).click!({}, ctx.cx);
  const key = `decision-i1-${keyAt(1)}`;
  expect([ids(render(), `editor-${key}-`), view.fieldInput?.value()]).toEqual([
    [`editor-${key}-field`, `editor-${key}-cancel`, `editor-${key}-save`],
    "**no** ui",
  ]);
  get(render(), `editor-${key}-cancel`).click!({}, ctx.cx);
  expect([ids(render(), `editor-${key}`), host.execs]).toEqual([[], []]);
});

test("Save runs item edit with the decision's key and the Markdown, then reloads", async () => {
  const { ctx, view, render } = await openEditable("i1");
  get(render(), `edit-decision-i1-${keyAt(0)}`).click!({}, ctx.cx);
  view.fieldInput!.set_value("api **and** cli");
  const reads = host.reads.length;
  get(render(), `editor-decision-i1-${keyAt(0)}-save`).click!({}, ctx.cx);
  expect(text(get(render(), `editor-decision-i1-${keyAt(0)}-save`))).toBe("Saving…");
  await settle();
  expect(host.execs.map(({ command, args }) => [command, ...args])).toEqual([
    [
      ...cliPrefix,
      "item",
      "edit",
      "--domain",
      "alpha",
      "--decision",
      keyAt(0),
      "--md=api **and** cli",
      "--",
      "i1",
    ],
  ]);
  expect([ids(render(), "editor-"), host.reads.length > reads]).toEqual([[], true]);
});

test("a title saves as plain text and a closed item's outcome as Markdown", async () => {
  const { ctx, view, render } = await openEditable("i2");
  get(render(), "edit-item-i2-title").click!({}, ctx.cx);
  expect(view.fieldInput?.value()).toBe("Old work");
  view.fieldInput!.set_value("Older work");
  get(render(), "editor-item-i2-title-save").click!({}, ctx.cx);
  await settle();
  expect(ids(render(), "delete-item-i2-outcome")).toEqual([]);
  get(render(), "edit-item-i2-outcome").click!({}, ctx.cx);
  expect(view.fieldInput?.value()).toBe("wrapped up");
  view.fieldInput!.set_value("wrapped **up**");
  get(render(), "editor-item-i2-outcome-save").click!({}, ctx.cx);
  await settle();
  expect(host.execs.map(({ args }) => args.slice(4))).toEqual([
    ["item", "edit", "--domain", "alpha", "--title=Older work", "--", "i2"],
    ["item", "edit", "--domain", "alpha", "--outcome-md=wrapped **up**", "--", "i2"],
  ]);
});

test("Delete asks Delete? first and removes the decision only after its Delete", async () => {
  const { ctx, render } = await openEditable("i1");
  const key = `decision-i1-${keyAt(0)}`;
  get(render(), `delete-${key}`).click!({}, ctx.cx);
  expect([text(get(render(), `delete-ask-${key}`)), host.execs]).toEqual(["Delete?", []]);
  get(render(), `delete-cancel-${key}`).click!({}, ctx.cx);
  expect(ids(render(), `delete-ask-${key}`)).toEqual([]);
  get(render(), `delete-${key}`).click!({}, ctx.cx);
  get(render(), `delete-confirm-${key}`).click!({}, ctx.cx);
  await settle();
  expect(host.execs.map(({ args }) => args.slice(4))).toEqual([
    ["item", "edit", "--domain", "alpha", "--decision", keyAt(0), "--remove", "--", "i1"],
  ]);
});

test("a refused save keeps the editor open and shows the CLI's message", async () => {
  const { ctx, view, render } = await openEditable("i1");
  const key = `decision-i1-${keyAt(0)}`;
  get(render(), `edit-${key}`).click!({}, ctx.cx);
  view.fieldInput!.set_value("x");
  host.execExit = { code: 1, stdout: "", stderr: "refused: i1 has no decision 0:x" };
  get(render(), `editor-${key}-save`).click!({}, ctx.cx);
  await settle();
  host.execExit = undefined;
  expect([text(get(render(), `edit-error-${key}`)), ids(render(), `editor-${key}-save`)]).toEqual([
    "refused: i1 has no decision 0:x",
    [`editor-${key}-save`],
  ]);
  // herdr-ui's danger tone line.
  expect(get(render(), `edit-error-${key}`).styles).toMatchObject({
    text_color: "#ef4444",
    text_size: 12,
  });
});

const withRecords = (): Backlog => {
  const policy = addPolicy(editable(), {
    text: undefined,
    markdown: "ship **it**",
    at: DECIDED_AT,
    wiki: undefined,
  });
  if (!policy.ok) throw new Error(policy.reason);
  const finding = addFinding(policy.backlog, {
    kind: "issue",
    title: "flaky",
    detail: "fails often",
    path: undefined,
    from: undefined,
    source: undefined,
    now: NOW,
  });
  if (!finding.ok) throw new Error(finding.reason);
  return finding.backlog;
};
const mountRecords = async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withRecords()));
  return mount();
};

test("the focus saves through backlog focus --md", async () => {
  const { ctx, view, render } = await mountRecords();
  expect(ids(render(), "delete-focus")).toEqual([]);
  get(render(), "edit-focus").click!({}, ctx.cx);
  expect(view.fieldInput?.value()).toBe("Ship the panel");
  view.fieldInput!.set_value("Ship **v2**");
  get(render(), "editor-focus-save").click!({}, ctx.cx);
  await settle();
  expect(host.execs.map(({ args }) => args.slice(4))).toEqual([
    ["backlog", "focus", "--domain", "alpha", "--md=Ship **v2**"],
  ]);
});

test("a policy saves through policy replace and deletes through policy rm after Delete?", async () => {
  const { ctx, view, render } = await mountRecords();
  openPage(render(), "policies", ctx.cx);
  get(render(), "edit-policy-p1").click!({}, ctx.cx);
  expect(view.fieldInput?.value()).toBe("ship **it**");
  view.fieldInput!.set_value("ship it **now**");
  get(render(), "editor-policy-p1-save").click!({}, ctx.cx);
  await settle();
  get(render(), "delete-policy-p1").click!({}, ctx.cx);
  get(render(), "delete-confirm-policy-p1").click!({}, ctx.cx);
  await settle();
  expect(host.execs.map(({ args }) => args.slice(4))).toEqual([
    ["backlog", "policy", "replace", "--domain", "alpha", "--md=ship it **now**", "--", "p1"],
    ["backlog", "policy", "rm", "--domain", "alpha", "--", "p1"],
  ]);
});

test("a finding's detail saves through finding edit --detail-md", async () => {
  const { ctx, view, render } = await mountRecords();
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f3").click!({}, ctx.cx);
  expect(ids(render(), "delete-finding-f3-detail")).toEqual([]);
  get(render(), "edit-finding-f3-detail").click!({}, ctx.cx);
  expect(view.fieldInput?.value()).toBe("fails often");
  view.fieldInput!.set_value("fails **often**");
  get(render(), "editor-finding-f3-detail-save").click!({}, ctx.cx);
  await settle();
  expect(host.execs.map(({ args }) => args.slice(4))).toEqual([
    ["finding", "edit", "--domain", "alpha", "--detail-md=fails **often**", "--", "f3"],
  ]);
});

test("the focus, a policy and a finding's title and detail each show a chin", async () => {
  const { ctx, render } = await mountRecords();
  expect(chinOf(render(), "focus", "focus")).toEqual(["undefined", ["edit-focus"]]);
  openPage(render(), "policies", ctx.cx);
  expect(chinOf(render(), "policy-p1", "policy-p1")).toEqual([
    "undefined",
    ["delete-policy-p1", "edit-policy-p1"],
  ]);
  press(render(), "crumb-domain-alpha", ctx.cx);
  openPage(render(), "findings", ctx.cx);
  get(render(), "finding-f3").click!({}, ctx.cx);
  const root = render();
  expect([
    chinOf(root, "finding-f3-title", "finding-title"),
    chinOf(root, "finding-f3-detail", "fact-detail"),
  ]).toEqual([
    ["undefined", ["edit-finding-f3-title"]],
    ["undefined", ["edit-finding-f3-detail"]],
  ]);
});

test("a closed finding's outcome shows a chin with Edit", async () => {
  const { render } = await closeOpenFinding("f2", "fixed");
  expect(chinOf(render(), "finding-f2-outcome", "fact-outcome")).toEqual([
    "undefined",
    ["edit-finding-f2-outcome"],
  ]);
});

test("a Boundary path's Edit saves through boundary replace", async () => {
  focusDomain("alpha");
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      boundary: { owned: [], adjacent: ["/repo"] },
    }),
  );
  const { ctx, view, render } = await mount();
  openPage(render(), "boundary", ctx.cx);
  get(render(), "edit-boundary-adjacent-/repo").click!({}, ctx.cx);
  expect(view.fieldInput?.value()).toBe("/repo");
  view.fieldInput!.set_value(" /repo2 ");
  get(render(), "editor-boundary-adjacent-/repo-save").click!({}, ctx.cx);
  await settle();
  expect(host.execs.map(({ args }) => args.slice(4))).toEqual([
    ["backlog", "boundary", "replace", "--domain", "alpha", "--adjacent", "--", "/repo", "/repo2"],
  ]);
});

// The panel's herdr-doc read of every domain, or one, with its document and lease.
const listArgs = (domain?: string) => [
  "-u",
  "HC_TERMINAL_ID",
  "bun",
  "/Users/test/.claude/skills/coordinate/scripts/coordinate.ts",
  "backlog",
  "list",
  "--json",
  "--documents",
  ...(domain === undefined ? [] : ["--domain", domain]),
];

// On the herdr-doc backend the panel reads backlogs, the domain list and ended records through
// `coordinate backlog list --json --documents` on its own machine, never from files.
describe("on the herdr-doc backend", () => {
  const CONFIG = "/Users/test/.config/coordinate/config.json";
  const LIVE = "2099-01-01T00:00:00.000Z";
  type Row = { domain: string; document: unknown; lease?: unknown; ended?: Record<string, string> };
  const listing = (rows: Row[]) =>
    JSON.stringify({
      machine: "strix",
      domains: rows.map(({ domain, document, lease = null, ended = {} }) => ({
        domain,
        lease,
        document,
        unreadable: null,
        ended,
      })),
    });
  const strixLease = {
    machine: "finbar",
    address: "t3",
    expiry: LIVE,
    live: true,
    terminal: "finbar/t3",
  };
  const useHerdrDoc = () =>
    host.files.set(CONFIG, JSON.stringify({ state_backend: "herdr-doc", state_home: "finbar" }));

  test("lists every domain from the CLI and watches no folder", async () => {
    useHerdrDoc();
    const alpha = add(emptyBacklog("alpha", null), "Open work");
    watchData.set(
      "list:*",
      listing([
        { domain: "alpha", document: alpha },
        { domain: "beta", document: emptyBacklog("beta", null) },
      ]),
    );
    const { render } = await mount();
    const root = render();
    expect(ids(root, "domain-")).toEqual(["domain-alpha", "domain-beta"]);
    expect(watchReads).toEqual([
      listArgs(),
      [...cliPrefix.slice(1), "panel", "snapshot", "--json"],
    ]);
    expect([host.reads, host.watches, host.execs]).toEqual([[CONFIG], [], []]);
  });

  test("groups domains by presence, folds either group, and sorts within them", async () => {
    useHerdrDoc();
    const now = Date.now() - 10_000;
    const date = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const backlog = (domain: string, minutes: number) =>
      add(emptyBacklog(domain, null), "Open work", { createdAt: date(minutes) });
    watchData.set(
      "list:*",
      listing([
        { domain: "alpha", document: backlog("alpha", 30) },
        { domain: "beta", document: backlog("beta", 4) },
        { domain: "gamma", document: emptyBacklog("gamma", null) },
        { domain: "zeta", document: backlog("zeta", 2), lease: strixLease },
      ]),
    );
    const { ctx, render } = await mount();
    const root = render();
    expect(text(get(root, "group-domain-online-toggle"))).toBe("Online 1");
    expect(text(get(root, "group-domain-offline-toggle"))).toBe("Offline 3");
    expect(ids(root, "domain-")).toEqual([
      "domain-zeta",
      "domain-alpha",
      "domain-beta",
      "domain-gamma",
    ]);
    expect(text(get(root, "activity-beta"))).toBe("4m ago");
    expect(text(get(root, "activity-gamma"))).toBe("No activity recorded");
    expect(ids(get(root, "domains-header"), "domains-")).toEqual([
      "domains-header",
      "domains-order",
    ]);
    expect(text(get(root, "domains-order"))).toBe("A-Z");

    get(root, "group-domain-offline-toggle").click!({}, ctx.cx);
    expect(get(render(), "domains-group-domain-offline-body").styles.h).toBe(0);
    get(render(), "domains-order").click!({}, ctx.cx);
    expect(text(get(render(), "domains-order"))).toBe("Recent");
    expect(get(render(), "domains-group-domain-offline-body").styles.h).toBe(0);
    get(render(), "group-domain-offline-toggle").click!({}, ctx.cx);
    get(render(), "group-domain-online-toggle").click!({}, ctx.cx);
    expect(get(render(), "domains-group-domain-offline-body").styles.h).toBe(
      3 * get(render(), "domain-alpha").styles.h,
    );
    expect(get(render(), "domains-group-domain-online-body").styles.h).toBe(0);
    expect(ids(render(), "domain-")).toEqual([
      "domain-zeta",
      "domain-beta",
      "domain-alpha",
      "domain-gamma",
    ]);
    get(render(), "domains-order").click!({}, ctx.cx);
    expect(ids(render(), "domain-")).toEqual([
      "domain-zeta",
      "domain-alpha",
      "domain-beta",
      "domain-gamma",
    ]);
  });

  test("does not label a remotely leased answered item offline", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    const backlog = add(emptyBacklog("alpha", null), "Answered", { status: "answered" });
    watchData.set(
      "list:alpha",
      listing([{ domain: "alpha", document: backlog, lease: strixLease }]),
    );
    const { render } = await mount();
    expect(text(get(render(), "group-answered-toggle"))).toBe(
      "Answered, waiting for coordinator 1",
    );
  });

  test("labels answered items offline when the herdr-doc lease is stale", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    const backlog = add(emptyBacklog("alpha", null), "Answered", { status: "answered" });
    watchData.set(
      "list:alpha",
      listing([{ domain: "alpha", document: backlog, lease: { ...strixLease, live: false } }]),
    );
    const { render } = await mount();
    expect(text(get(render(), "group-answered-toggle"))).toBe("Answered, coordinator offline 1");
  });

  test("labels answered items offline when the herdr-doc listing has no lease", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    const backlog = add(emptyBacklog("alpha", null), "Answered", { status: "answered" });
    watchData.set("list:alpha", listing([{ domain: "alpha", document: backlog }]));
    const { render } = await mount();
    expect(text(get(render(), "group-answered-toggle"))).toBe("Answered, coordinator offline 1");
  });

  test("shows a domain read through the CLI, with ended records from the same read", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    let backlog = add(emptyBacklog("alpha", null), "Finished work", {
      status: "delegated",
      delegates: [ref("closer", "s-end")],
    });
    backlog = add(backlog, "Lost work", {
      status: "delegated",
      delegates: [ref("lost", "s-lost")],
    });
    watchData.set(
      "list:alpha",
      listing([
        { domain: "alpha", document: backlog, ended: { "s-end": "2026-11-16T08:00:00.000Z" } },
      ]),
    );
    const { render } = await mount();
    const root = render();
    expect([lineOf(root, "i1"), lineOf(root, "i2")]).toEqual([
      ["ended", "#737373"],
      ["gone", "#eab308"],
    ]);
    expect(watchReads.filter((args) => args.includes("backlog"))).toEqual([listArgs("alpha")]);
    expect([host.reads, host.watches, host.execs]).toEqual([[CONFIG], [], []]);
  });

  test("shows the CLI's refusal when the home cannot be read", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    const { render } = await mount();
    expect(text(get(render(), "unreadable"))).toContain(
      "could not check: the state home finbar is unreachable",
    );
  });

  test("rereads the domain through the CLI on the slow refresh", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    watchData.set(
      "list:alpha",
      listing([{ domain: "alpha", document: emptyBacklog("alpha", null) }]),
    );
    const { ctx, render } = await mount();
    expect(ids(render(), "item-")).toEqual([]);
    watchData.set(
      "list:alpha",
      listing([
        { domain: "alpha", document: add(emptyBacklog("alpha", null), "Answered elsewhere") },
      ]),
    );
    ctx.tick(30_000);
    await settle();
    expect(ids(render(), "item-i1")).toEqual(["item-i1"]);
  });

  test("asks the CLI again when focus returns to a domain it showed before", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    host.terminals.push({
      address: "t2",
      state: "live",
      labels: { "fleet.role": "coordinator", "fleet.domain": "beta" },
    });
    watchData.set(
      "list:alpha",
      listing([{ domain: "alpha", document: emptyBacklog("alpha", null) }]),
    );
    watchData.set("list:beta", listing([{ domain: "beta", document: emptyBacklog("beta", null) }]));
    const { ctx, render } = await mount();
    expect(ids(render(), "item-")).toEqual([]);
    host.focused = { space: "s1", tab: "tab1", pane: "p2", terminal: "t2" };
    ctx.tick(1_000);
    await settle();
    watchData.set(
      "list:alpha",
      listing([{ domain: "alpha", document: add(emptyBacklog("alpha", null), "Added elsewhere") }]),
    );
    host.focused = { space: "s1", tab: "tab1", pane: "p1", terminal: "t1" };
    ctx.tick(1_000);
    await settle();
    expect(ids(render(), "item-i1")).toEqual(["item-i1"]);
  });

  test("Open coordinator focuses the lease holder's terminal on another machine", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    host.terminals.push({ address: "finbar/t3", state: "live", labels: {} });
    watchData.set(
      "list:alpha",
      listing([{ domain: "alpha", document: emptyBacklog("alpha", null), lease: strixLease }]),
    );
    const { ctx, render } = await mount();
    press(render(), "coordinator-open", ctx.cx);
    expect(host.runs).toEqual([{ command: "agent.focus", args: { terminal: "finbar/t3" } }]);
  });

  test("offers no Open coordinator while the lease holder's terminal is not live here", async () => {
    useHerdrDoc();
    focusDomain("alpha");
    watchData.set(
      "list:alpha",
      listing([{ domain: "alpha", document: emptyBacklog("alpha", null), lease: strixLease }]),
    );
    const { render } = await mount();
    expect(ids(get(render(), "toolbar"), "coordinator-")).toEqual([]);
  });

  test("the policy dialog lists its domains through the CLI", async () => {
    useHerdrDoc();
    watchData.set(
      "list:*",
      listing([
        { domain: "alpha", document: emptyBacklog("alpha", null) },
        { domain: "beta", document: emptyBacklog("beta", null) },
      ]),
    );
    useRenderer({
      herdr: {
        props: () => dialogPropsFor(policyDialogSpec(undefined), "overlay-1"),
        exec: watchAwareExec,
      },
    });
    const { view } = await mount(true);
    expect([view.policyDomains, host.watches]).toEqual([["alpha", "beta"], []]);
  });
});

test("Recheck PR subscriptions shows with a subscription and runs pr recheck for the focused domain", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  const empty = await mount();
  expect(ids(get(empty.render(), "toolbar"), "pr-recheck")).toEqual([]);
  const unsubscribed = withPrLinks();
  host.files.set(DOC, JSON.stringify({ ...unsubscribed, prSubscriptions: [] }));
  const linkOnly = await mount();
  expect(ids(get(linkOnly.render(), "toolbar"), "pr-recheck")).toEqual(["pr-recheck"]);
  host.files.set(DOC, JSON.stringify(withPrLinks()));
  const { ctx, render } = await mount();
  const button = get(render(), "pr-recheck");
  expect(button.styles.disabled).toBe(false);
  press(render(), "pr-recheck", ctx.cx);
  expect(get(render(), "pr-recheck").styles.disabled).toBe(true);
  await settle();
  expect(
    host.execs
      .filter(({ args }) => args.includes("recheck"))
      .map(({ command, args }) => [command, ...args]),
  ).toEqual([[...cliPrefix, "pr", "recheck", "--domain", "alpha"]]);
  expect(get(render(), "pr-recheck").styles.disabled).toBe(false);
});

test("Open coordinator focuses the terminal a files-backend lease names, on this machine", async () => {
  focusDomain("alpha");
  host.terminals.push({ address: "t5", state: "live", labels: {} });
  host.files.set(
    DOC,
    JSON.stringify({
      ...emptyBacklog("alpha", null),
      lease: { machine: "finbar", address: "t5", expiry: "2099-01-01T00:00:00.000Z" },
    }),
  );
  const { ctx, render } = await mount();
  const toolbar = get(render(), "toolbar");
  expect(ids(toolbar, "coordinator-")).toEqual(["coordinator-open"]);
  press(render(), "coordinator-open", ctx.cx);
  expect(host.runs).toEqual([{ command: "agent.focus", args: { terminal: "t5" } }]);
});

const LIVE_DOT = { size: 8, flex_none: true, rounded: 4, bg: "#22c55e" };
const leased = (backlog: Backlog, address: string): Backlog => ({
  ...backlog,
  lease: { machine: "finbar", address, expiry: "2099-01-01T00:00:00.000Z" },
});

test("the toolbar names the focused domain with a live dot, and Domains rows with a live coordinator carry one", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(leased(emptyBacklog("alpha", null), "t1")));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  host.files.set(`${STATE}/backlogs/gamma.json`, JSON.stringify(leased(betaBacklog(), "t9")));
  const { ctx, render } = await mount();
  const current = get(render(), "toolbar-domain");
  expect([text(current), (current.children[0] as Node).styles]).toEqual(["alpha", LIVE_DOT]);
  press(render(), "crumb-home", ctx.cx);
  await settle();
  const root = render();
  expect(ids(root, "domain-")).toEqual(["domain-alpha", "domain-beta", "domain-gamma"]);
  expect((get(root, "domain-alpha").children[0] as Node).styles).toEqual(LIVE_DOT);
  expect((get(root, "domain-beta").children[0] as Node).styles.bg).toBe(undefined);
  expect((get(root, "domain-gamma").children[0] as Node).styles.bg).toBe(undefined);
});

test("the toolbar's domain shows no dot while its coordinator's terminal is not live", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(leased(emptyBacklog("alpha", null), "t9")));
  const { render } = await mount();
  const current = get(render(), "toolbar-domain");
  expect(current.children.map((child) => text(child))).toEqual(["alpha"]);
});

test("pressing the toolbar's domain opens the focused domain's page from the listing", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(`${STATE}/backlogs/beta.json`, JSON.stringify(betaBacklog()));
  const { ctx, render } = await mount();
  press(render(), "crumb-home", ctx.cx);
  await settle();
  expect(trail(render())).toBe("⌂");
  press(render(), "toolbar-domain", ctx.cx);
  await settle();
  expect(trail(render())).toBe("⌂ › alpha");
});

// alpha: i1 waits on i2 and beta's i1, i2 is open, i3 (parked) waits on i2.
const withBlockers = (): Backlog => {
  let backlog = add(emptyBacklog("alpha", null), "Ship login", { blockedBy: ["i2", "beta:i1"] });
  backlog = add(backlog, "Migrate db");
  return add(backlog, "Write docs", { status: "parked", blockedBy: ["i2"] });
};
const BETA = `${STATE}/backlogs/beta.json`;

test("lists blocked items only in a Blocked group after Open, naming what each waits on", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withBlockers()));
  host.files.set(BETA, JSON.stringify(add(emptyBacklog("beta", null), "Cut release")));
  const { render } = await mount();
  await settle();
  const root = render();
  expect(ids(root, "group-").filter((id) => !id.includes("-", "group-".length))).toEqual([
    "group-open",
    "group-blocked",
  ]);
  expect(text(get(root, "group-blocked"))).toContain("Blocked");
  expect(ids(get(root, "alpha-group-blocked-body"), "item-")).toEqual(["item-i3", "item-i1"]);
  expect([text(get(root, "blocked-i1")), text(get(root, "blocked-i3"))]).toEqual([
    "waits on i2, beta:i1",
    "waits on i2",
  ]);
});

test("an item leaves Blocked for its status group once every blocker closes", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(close(withBlockers(), "i2", false)));
  host.files.set(
    BETA,
    JSON.stringify(close(add(emptyBacklog("beta", null), "Cut release"), "i1", true)),
  );
  const { render } = await mount();
  await settle();
  const root = render();
  expect(ids(root, "group-").filter((id) => !id.includes("-", "group-".length))).toEqual([
    "group-open",
    "group-parked",
    "group-done",
  ]);
  expect(ids(root, "blocked-")).toEqual([]);
});

test("a blocker in a backlog that cannot be read keeps its item Blocked, Not read", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(close(withBlockers(), "i2", false)));
  const { ctx, view, render } = await mount();
  await settle();
  expect(text(get(render(), "blocked-i1"))).toBe("waits on beta:i1");
  openDetail(view, "i1", ctx.cx);
  expect(text(get(render(), "fact-blocked-by-1"))).toBe("◆ beta:i1");
});

test("the detail lists each blocker linked with its state and what the item blocks", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withBlockers()));
  host.files.set(
    BETA,
    JSON.stringify(add(emptyBacklog("beta", null), "Cut release", { status: "building" })),
  );
  const { ctx, view, render } = await mount();
  await settle();
  openDetail(view, "i1", ctx.cx);
  const blocked = render();
  expect([
    text(get(blocked, "fact-blocked-by-0")),
    text(get(blocked, "fact-blocked-by-1")),
    ids(blocked, "fact-blocks"),
  ]).toEqual(["◆ i2 Migrate db", "◆ beta:i1 Cut release", []]);
  openDetail(view, "i2", ctx.cx);
  const blocker = render();
  expect([
    ids(blocker, "fact-blocked-by"),
    text(get(blocker, "fact-blocks-0")),
    text(get(blocker, "fact-blocks-1")),
  ]).toEqual([[], "◆ i1 Ship login", "◆ i3 Write docs"]);
  press(blocker, "fact-blocks-0", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › i1");
  press(render(), "fact-blocked-by-1", ctx.cx);
  await settle();
  expect(trail(render())).toBe("⌂ › beta › i1");
  expect(text(get(render(), "fact-blocks-0"))).toBe("◆ alpha:i1 Ship login");
});

// Reference chips: the ten looks, their hover cards and the picker.
const hoverText = (root: Node, id: string): string => {
  const card = get(root, `${id}-hover`).styles.hover_content;
  return text(card as unknown as Node);
};

test("a chip's hover card shows the record's detail, and clicking the chip opens it", async () => {
  focusDomain("alpha");
  host.files.set(DOC, JSON.stringify(withBlockers()));
  const { ctx, view, render } = await mount();
  await settle();
  openDetail(view, "i1", ctx.cx);
  const root = render();
  expect(text(get(root, "fact-blocked-by-0"))).toBe("◆ i2 Migrate db");
  expect(hoverText(root, "fact-blocked-by-0")).toBe(
    "◆ i2 Open Migrate db Status Open Created 2026-11-17 Click to open",
  );
  press(root, "fact-blocked-by-0", ctx.cx);
  expect(trail(render())).toBe("⌂ › alpha › i2");
});
