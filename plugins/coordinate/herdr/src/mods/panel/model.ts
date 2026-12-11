// What the panel shows, decided without Herdr: which domain it follows, whether that domain's
// document is usable, and how its items group. Where the document lives is the store's paths.
import {
  blockerStates,
  decisionKey,
  isBlocking,
  emptyBacklog,
  ITEM_STATUSES,
  LEASE_TTL_MS,
  OUTSIDE_TERMINAL_STATUSES,
  isEditableDecision,
  isRecord,
  proseSource,
  questionOf,
  validateBacklog,
} from "../../lib/store.ts";
import {
  attentionForDomain,
  attentionSummary,
  DOMAIN_LABEL,
  joinDelegates,
  labelOf,
  LIVE_STATUSES,
  liveTerminals,
  parseAttentionSummary,
  referencedSessions,
  ROLE_LABEL,
  SESSION_LABEL,
} from "../../lib/attention.ts";
import type {
  AttentionSummary,
  DelegateJoin,
  DelegateRow,
  DelegateState,
  EndedRecords,
} from "../../lib/attention.ts";

export {
  attentionForDomain,
  attentionSummary,
  DOMAIN_LABEL,
  joinDelegates,
  LIVE_STATUSES,
  parseAttentionSummary,
  referencedSessions,
  ROLE_LABEL,
  SESSION_LABEL,
};
export type {
  AttentionCounts,
  AttentionSummary,
  DelegateJoin,
  DelegateRow,
  DelegateState,
  DomainAttention,
  EndedRecords,
  LiveStatus,
} from "../../lib/attention.ts";
import type {
  Ask,
  Backlog,
  BlockerState,
  Finding,
  Item,
  ItemStatus,
  Prose,
  Retro,
  RetroStatus,
} from "../../lib/store.ts";

// The coordinate CLI's own domain rule, so a label can never steer a read outside backlogs/.
const DOMAIN_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Each status group's heading.
 */
export const GROUP_LABELS: Readonly<Record<ItemStatus, string>> = {
  "waiting-user": "Waiting on you",
  answered: "Answered, waiting for coordinator",
  building: "Building",
  delegated: "Delegated",
  "in-review": "In review",
  open: "Open",
  parked: "Parked",
  done: "Done",
  dismissed: "Dismissed",
};

/**
 * What keys a group of the Items card: an item status, or the panel-only Queued group of items
 * waiting in the capacity queue for a free delegate slot.
 */
export type GroupKey = ItemStatus | "queued" | "blocked";

/**
 * The Queued group's heading.
 */
export const QUEUED_LABEL = "Queued";

/**
 * The Blocked group's heading: open items waiting on another item, whatever their status.
 */
export const BLOCKED_LABEL = "Blocked";

/**
 * Closed groups start folded; everything else starts open.
 */
export const FOLDED_BY_DEFAULT: ReadonlySet<GroupKey> = new Set(["done", "dismissed"]);

/**
 * One group of the Items card, in routing order.
 */
export type ItemGroup = { status: GroupKey; label: string; items: Item[] };

// The Queued group sits right after Delegated: its items are next in line for a delegate. The
// Blocked group sits after Open: its items cannot move until their blockers close.
const GROUP_ORDER: readonly GroupKey[] = ITEM_STATUSES.flatMap((status): GroupKey[] =>
  status === "delegated" ? [status, "queued"] : status === "open" ? [status, "blocked"] : [status],
);

/**
 * The order of the items within each group of the Items card: newest first (descending) or
 * oldest first (ascending).
 */
export type ItemOrder = "newest" | "oldest";

/**
 * Items start newest first.
 */
export const DEFAULT_ITEM_ORDER: ItemOrder = "newest";

// An item id's number, so i9 sorts before i10.
const itemNumber = (id: string): number => Number(/^i(\d+)$/.exec(id)?.[1] ?? Number.NaN);

/**
 * Items by when they were created, ties broken by their id's number.
 * @param items The items.
 * @param order Newest or oldest first.
 * @returns A sorted copy.
 */
export const sortItems = (items: readonly Item[], order: ItemOrder): Item[] => {
  const sign = order === "oldest" ? 1 : -1;
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy; Herdr's lib lacks ES2023.
  return [...items].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return (a.createdAt < b.createdAt ? -1 : 1) * sign;
    return (itemNumber(a.id) - itemNumber(b.id) || a.id.localeCompare(b.id)) * sign;
  });
};

/**
 * The document's items grouped by status in routing order, leaving out empty groups, each
 * group's items sorted by {@link sortItems}. An item with an ask shows only under Waiting on you;
 * an item still blocked ({@link isItemBlocked}) shows only under Blocked; an open item in the
 * capacity queue shows only under Queued; a closed one stays in its Done or Dismissed group.
 * @param backlog A validated document.
 * @param queued The domain's capacity queue, empty when it could not be read.
 * @param order The order within each group.
 * @param other Another domain's backlog, for blockers there; undefined while it is unread.
 * @returns The non-empty groups.
 */
export const groupItems = (
  backlog: Backlog,
  queued: readonly QueuedEntry[] = [],
  order: ItemOrder = DEFAULT_ITEM_ORDER,
  other: (domain: string) => Backlog | undefined = () => undefined,
): ItemGroup[] => {
  const shown = backlog.items.filter((item) =>
    item.asks === undefined ? item.ask === null : item.asks.length === 0,
  );
  const blockedItems = shown.filter((item) => isItemBlocked(item, backlog, other));
  const blocked = new Set(blockedItems.map((item) => item.id));
  const byId = new Map(shown.map((item) => [item.id, item] as const));
  const queuedItems = queued.flatMap((entry) => {
    const item = byId.get(entry.item);
    return item === undefined || !canDismissItem(item) || blocked.has(item.id) ? [] : [item];
  });
  const inQueue = new Set(queuedItems.map((item) => item.id));
  return GROUP_ORDER.map((status) => ({
    status,
    label:
      status === "queued"
        ? QUEUED_LABEL
        : status === "blocked"
          ? BLOCKED_LABEL
          : GROUP_LABELS[status],
    items: sortItems(
      status === "queued"
        ? queuedItems
        : status === "blocked"
          ? blockedItems
          : shown.filter(
              (item) => item.status === status && !inQueue.has(item.id) && !blocked.has(item.id),
            ),
      order,
    ),
  })).filter((group) => group.items.length > 0);
};

/**
 * Whether an item is held back: not closed, with a blocker still open or in a backlog not read.
 * @param item The item.
 * @param backlog Its backlog.
 * @param other Another domain's backlog, undefined while it is unread.
 * @returns True while it belongs in the Blocked group.
 */
export const isItemBlocked = (
  item: Item,
  backlog: Backlog,
  other: (domain: string) => Backlog | undefined = () => undefined,
): boolean =>
  item.status !== "done" &&
  item.status !== "dismissed" &&
  blockerStates(item, backlog, other).some(isBlocking);

/**
 * The findings still open, in document order.
 * @param backlog A validated document.
 * @returns The open findings.
 */
export const openFindings = (backlog: Backlog): Finding[] =>
  backlog.findings.filter((finding) => finding.status === "open");

/**
 * An open ask attached to an item or finding, with the record that owns it.
 */
export type WaitingAsk =
  | { record: Item; recordKind: "item"; ask: Ask }
  | { record: Finding; recordKind: "finding"; ask: Ask };

/**
 * Collect every pending ask in document order, items before findings.
 * @param backlog A validated document.
 * @returns Each pending ask with its owning record.
 */
export const waitingAsks = (backlog: Backlog): WaitingAsk[] => [
  ...backlog.items.flatMap((record) =>
    record.status === "done" || record.status === "dismissed"
      ? []
      : (record.asks === undefined ? (record.ask == null ? [] : [record.ask]) : record.asks).map(
          (ask) => ({
            record,
            recordKind: "item" as const,
            ask,
          }),
        ),
  ),
  ...backlog.findings.flatMap((record) =>
    record.status === "open"
      ? (record.asks ?? []).map((ask) => ({ record, recordKind: "finding" as const, ask }))
      : [],
  ),
];

/**
 * A non-empty group of open findings sharing one kind.
 */
export type FindingGroup = {
  kind: Finding["kind"];
  label: string;
  findings: Finding[];
};

const FINDING_GROUPS = [
  { kind: "issue", label: "Issues" },
  { kind: "opportunity", label: "Opportunities" },
] as const;

/**
 * Group open findings by kind, in Issues then Opportunities order, omitting empty groups.
 * @param findings The open findings.
 * @returns The non-empty groups, preserving document order within each kind.
 */
export const groupFindings = (findings: readonly Finding[]): FindingGroup[] =>
  FINDING_GROUPS.map(({ kind, label }) => ({
    kind,
    label,
    findings: findings.filter((finding) => finding.kind === kind),
  })).filter((group) => group.findings.length > 0);

/**
 * Format the open issue and opportunity counts for the domain's Findings row.
 * @param findings The open findings.
 * @returns Both counts, using singular labels for one and plural labels otherwise.
 */
export const formatFindingCounts = (findings: readonly Finding[]): string => {
  const issues = findings.filter((finding) => finding.kind === "issue").length;
  const opportunities = findings.filter((finding) => finding.kind === "opportunity").length;
  return `${issues} ${issues === 1 ? "issue" : "issues"} · ${opportunities} ${opportunities === 1 ? "opportunity" : "opportunities"}`;
};

/**
 * The findings already acted on or dismissed, in document order.
 * @param backlog A validated document.
 * @returns The closed findings.
 */
export const closedFindings = (backlog: Backlog): Finding[] =>
  backlog.findings.filter((finding) => finding.status !== "open");

/**
 * Each finding status's name on its detail screen.
 */
export const FINDING_STATUS_LABELS: Readonly<Record<Finding["status"], string>> = {
  open: "Open",
  acted: "Acted on",
  dismissed: "Dismissed",
};

/**
 * The item a finding was promoted into, read from the outcome the CLI's promote writes
 * ("promoted to <item id>").
 * @param finding A finding.
 * @returns The item id, or undefined for a finding that was not promoted.
 */
export const promotedItemId = (finding: Finding): string | undefined => {
  if (finding.status !== "acted" || finding.outcome === null) return undefined;
  return /^promoted to (i\d+)$/.exec(finding.outcome)?.[1];
};

/**
 * A finding's status name on its detail screen: "Promoted" for one promoted into an item,
 * else its status label.
 * @param finding A finding.
 * @returns The label.
 */
export const findingStatusLabel = (finding: Finding): string =>
  promotedItemId(finding) === undefined ? FINDING_STATUS_LABELS[finding.status] : "Promoted";

/**
 * Each finding kind's name on its detail screen.
 */
export const FINDING_KIND_LABELS: Readonly<Record<Finding["kind"], string>> = {
  issue: "Issue",
  opportunity: "Opportunity",
};

/**
 * A page within one domain's backlog.
 */
export type DomainPage =
  | { kind: "policies"; domain: string }
  | { kind: "findings"; domain: string }
  | { kind: "boundary"; domain: string }
  | { kind: "outbox"; domain: string }
  | { kind: "wiki"; domain: string }
  | { kind: "retros"; domain: string }
  | { kind: "subscriptions"; domain: string };

/**
 * A screen of the panel: the all-domains listing, one domain's main list or page, or a record's
 * detail in a domain.
 */
export type Screen =
  | { kind: "domains" }
  | { kind: "domain"; domain: string }
  | DomainPage
  | { kind: "item"; domain: string; id: string }
  | { kind: "finding"; domain: string; id: string }
  | { kind: "wiki-page"; domain: string; name: string };

/**
 * The most screens the panel's Back and Forward history each keep; the oldest drops first.
 */
export const SCREEN_HISTORY_LIMIT = 50;

/**
 * The screens behind and ahead of the one shown, nearest last, for the mouse's back and forward
 * buttons.
 */
export type ScreenHistory = { back: Screen[]; forward: Screen[] };

const screenKey = (screen: Screen): string =>
  screen.kind === "domains"
    ? screen.kind
    : [
        screen.kind,
        screen.domain,
        "id" in screen ? screen.id : "name" in screen ? screen.name : "",
      ].join("\0");

/**
 * The history after opening a screen: the one left goes behind, and the screens ahead are
 * dropped. Opening the screen already shown changes nothing.
 * @param history The history before.
 * @param from The screen shown.
 * @param to The screen opened.
 * @returns The history after.
 */
export const visitScreen = (history: ScreenHistory, from: Screen, to: Screen): ScreenHistory =>
  screenKey(from) === screenKey(to)
    ? history
    : { back: [...history.back, from].slice(-SCREEN_HISTORY_LIMIT), forward: [] };

/**
 * One step back or forward: the screen to show and the history after, with the screen shown
 * moved to the other side. Entries naming the screen shown are skipped, since a screen reached
 * without a recorded step (focus moving, the answer flow closing) can already be the one shown.
 * @param history The history before.
 * @param current The screen shown.
 * @param direction Which way to step.
 * @returns The step, or undefined when there is nothing that way.
 */
export const stepScreen = (
  history: ScreenHistory,
  current: Screen,
  direction: "back" | "forward",
): { screen: Screen; history: ScreenHistory } | undefined => {
  const shown = screenKey(current);
  const side = direction === "back" ? history.back : history.forward;
  let end = side.length;
  while (end > 0 && screenKey(side[end - 1]!) === shown) end -= 1;
  const screen = side[end - 1];
  if (screen === undefined) return undefined;
  const rest = side.slice(0, end - 1);
  const to = [...(direction === "back" ? history.forward : history.back), current].slice(
    -SCREEN_HISTORY_LIMIT,
  );
  return {
    screen,
    history: direction === "back" ? { back: rest, forward: to } : { back: to, forward: rest },
  };
};

/**
 * One step of the breadcrumb trail: its element id, label, semantic icon marker, and target screen.
 * Only the last step (where the trail ends) has no target.
 */
export type Crumb = {
  id: string;
  label: string;
  to: Screen | undefined;
  icon: "home" | undefined;
};

/**
 * The breadcrumb trail down to a screen, root first: a home icon, then the domain, then its page,
 * Findings page, or record detail.
 * @param screen The screen shown.
 * @returns The crumbs.
 */
export const trailOf = (screen: Screen): Crumb[] => {
  const steps: { id: string; label: string; screen: Screen }[] = [
    { id: "crumb-home", label: "", screen: { kind: "domains" } },
  ];
  if (screen.kind !== "domains") {
    const lists: Screen = { kind: "domain", domain: screen.domain };
    steps.push({ id: `crumb-domain-${screen.domain}`, label: screen.domain, screen: lists });
    if (screen.kind === "policies") steps.push({ id: "crumb-policies", label: "Policies", screen });
    if (screen.kind === "findings") steps.push({ id: "crumb-findings", label: "Findings", screen });
    if (screen.kind === "boundary") steps.push({ id: "crumb-boundary", label: "Boundary", screen });
    if (screen.kind === "outbox") steps.push({ id: "crumb-outbox", label: OUTBOX_LABEL, screen });
    if (screen.kind === "wiki") steps.push({ id: "crumb-wiki", label: WIKI_LABEL, screen });
    if (screen.kind === "retros") steps.push({ id: "crumb-retros", label: RETROS_LABEL, screen });
    if (screen.kind === "subscriptions")
      steps.push({ id: "crumb-subscriptions", label: SUBSCRIPTIONS_LABEL, screen });
    if (screen.kind === "wiki-page")
      steps.push(
        {
          id: "crumb-wiki",
          label: WIKI_LABEL,
          screen: { kind: "wiki", domain: screen.domain },
        },
        { id: `crumb-wiki-page-${screen.name}`, label: screen.name, screen },
      );
    if (screen.kind === "finding")
      steps.push({
        id: "crumb-findings",
        label: "Findings",
        screen: { kind: "findings", domain: screen.domain },
      });
    if (screen.kind === "item")
      steps.push({ id: `crumb-item-${screen.id}`, label: screen.id, screen });
    if (screen.kind === "finding")
      steps.push({ id: `crumb-finding-${screen.id}`, label: screen.id, screen });
  }
  return steps.map((step, index) => ({
    id: step.id,
    label: step.label,
    to: index === steps.length - 1 ? undefined : step.screen,
    icon: index === 0 ? "home" : undefined,
  }));
};

/**
 * One option of an ask as the detail screen lists it: its text, its place in the ask's own
 * list (a stable id), and whether it is the recommendation.
 */
export type RankedOption = { option: string; index: number; rec: boolean };

/**
 * An ask's options with the recommended one first, the rest in their own order.
 * @param ask The ask.
 * @returns The options to list.
 */
export const rankedOptions = (ask: Ask): RankedOption[] => {
  const options = ask.options.map((option, index) => ({ option, index, rec: option === ask.rec }));
  return [...options.filter((entry) => entry.rec), ...options.filter((entry) => !entry.rec)];
};

/**
 * What the focused terminal says about domains.
 * @param focus Herdr's `focused()`.
 * @param terminals Herdr's `terminals()`.
 * @returns Its valid `fleet.domain` label, null for a terminal without one, or undefined when
 *   there is no listed terminal to tell.
 */
export const focusLabel = (
  focus: { terminal: string | null } | null,
  terminals: readonly Record<string, unknown>[],
): string | null | undefined => {
  const address = focus?.terminal ?? null;
  if (address === null) return undefined;
  const terminal = terminals.find((candidate) => candidate.address === address);
  if (terminal === undefined) return undefined;
  const domain = isRecord(terminal.labels) ? terminal.labels[DOMAIN_LABEL] : undefined;
  return typeof domain === "string" && DOMAIN_NAME.test(domain) ? domain : null;
};

/**
 * Find the sole valid domain on terminal panes in the focused space. An unresolved pane makes
 * the snapshot incomplete, so no domain is inferred until all pane terminals are available.
 * @param focus Herdr's focused space.
 * @param spaces Herdr's spaces and their tabs.
 * @param panes Herdr's model panes across all tabs.
 * @param terminals Herdr's core terminals.
 * @returns The unique domain, or undefined when unknown, empty, or ambiguous.
 */
export const spaceDomain = (
  focus: { space: string } | null,
  spaces: readonly { id: string; tabs: readonly { id: string }[] }[],
  panes: readonly { tab: string; terminal: string | null }[],
  terminals: readonly Record<string, unknown>[],
): string | undefined => {
  const space = spaces.find((candidate) => candidate.id === focus?.space);
  if (space === undefined) return undefined;
  const tabs = new Set(space.tabs.map((tab) => tab.id));
  const domains = new Set<string>();
  for (const pane of panes) {
    if (!tabs.has(pane.tab) || pane.terminal === null) continue;
    const label = focusLabel({ terminal: pane.terminal }, terminals);
    if (label === undefined) return undefined;
    if (label !== null) domains.add(label);
  }
  return domains.size === 1 ? domains.values().next().value : undefined;
};

/**
 * The domain the panel follows. A focused terminal with a valid `fleet.domain` label decides.
 * Anything else (an unlabeled terminal, a pane with no terminal, no focus) keeps the domain
 * already followed. The caller drops `previous` when focus moves to another space.
 * @param focus Herdr's `focused()`.
 * @param terminals Herdr's `terminals()`.
 * @param previous The domain followed so far in the focused space, if any.
 * @returns The domain to show, or undefined.
 */
export const targetDomain = (
  focus: { terminal: string | null } | null,
  terminals: readonly Record<string, unknown>[],
  previous: string | undefined,
): string | undefined => focusLabel(focus, terminals) ?? previous;

/**
 * Where the coordinate config file lives (the CLI's default; mods see no environment).
 * @param home The user's home folder.
 * @returns The path.
 */
export const configPath = (home: string): string => `${home}/.config/coordinate/config.json`;

/**
 * A path for display, with the user's home folder shown as `~`. Only a whole leading home
 * folder is replaced: the home itself, or the home followed by `/`. Display only: the panel
 * keeps the full path for CLI calls and keys.
 * @param path The path as stored.
 * @param home The user's home folder, or "" when the mod has none; then the path is unchanged.
 * @returns The path to show.
 */
export const tildePath = (path: string, home: string): string => {
  const root = home.replace(/\/+$/, "");
  if (root === "") return path;
  if (path === root) return "~";
  return path.startsWith(`${root}/`) ? `~${path.slice(root.length)}` : path;
};

/**
 * The coordinate state folder: the config's `state_dir` with a leading `~` expanded, else the
 * CLI's default. A missing or unreadable config means the default.
 * @param configText The config file's text, or null when it is absent.
 * @param home The user's home folder.
 * @returns The absolute state folder.
 */
export const stateDirOf = (configText: string | null, home: string): string => {
  const fallback = `${home}/.local/state/coordinate`;
  if (configText === null) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(configText);
  } catch {
    return fallback;
  }
  const dir = isRecord(parsed) ? parsed.state_dir : undefined;
  if (typeof dir !== "string" || dir === "") return fallback;
  if (dir === "~") return home;
  return dir.startsWith("~/") ? `${home}/${dir.slice(2)}` : dir;
};

/**
 * What the panel knows about the followed domain's document.
 */
export type DocumentState =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  | { kind: "unreadable"; reason: string }
  | { kind: "loaded"; backlog: Backlog };

/**
 * Read a document's text with the shared validator. Never throws.
 * @param text The file's text, or null when it is absent.
 * @returns The document, or why it can't be shown.
 */
export const readDocument = (text: string | null): DocumentState => {
  if (text === null) return { kind: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid", reason: "the file is not JSON" };
  }
  const validated = validateBacklog(parsed);
  return validated.ok
    ? { kind: "loaded", backlog: validated.backlog }
    : { kind: "invalid", reason: validated.errors.join("; ") };
};

/**
 * What the panel shows for a domain while its read is still running: the last state it read for
 * that domain this session, or loading for a domain it has not read yet.
 * @param shown The last state read per domain.
 * @param domain The domain to show, or undefined for the listing.
 * @returns The state to draw until the read finishes.
 */
export const cachedDocument = (
  shown: ReadonlyMap<string, DocumentState>,
  domain: string | undefined,
): DocumentState => (domain === undefined ? undefined : shown.get(domain)) ?? { kind: "loading" };

/**
 * The shell listing the panel runs through exec, `sh -c LIST_SCRIPT <name> <folder>`: each
 * regular `*.json` file's name without the extension, NUL-terminated. A missing folder lists
 * nothing and succeeds; a folder that exists but can't be read exits 1, naming it on stderr.
 */
export const LIST_SCRIPT =
  '[ -d "$1" ] || exit 0; [ -r "$1" ] && [ -x "$1" ] || { echo "cannot read $1" >&2; exit 1; }; for p in "$1"/*.json; do [ -f "$p" ] || continue; n=${p##*/}; printf "%s\\0" "${n%.json}"; done';

/**
 * The domains in the listing script's output: names the CLI could have written, sorted.
 * @param stdout The script's output.
 * @returns The domain names.
 */
export const parseListing = (stdout: string): string[] =>
  stdout
    .split("\0")
    .filter((name) => DOMAIN_NAME.test(name))
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy; Herdr's lib lacks ES2023.
    .sort((a, b) => a.localeCompare(b));

/**
 * The backlog JSON documents named in a folder-watch batch.
 */
export type ChangedBacklogs = {
  all: boolean;
  domains: string[];
};

/**
 * Select direct-child backlog JSON paths from a folder-watch batch.
 * @param paths The absolute paths reported by Herdr.
 * @param directory The watched backlogs folder.
 * @returns The domains changed, or `all` when Herdr asks for a full refresh.
 */
export const changedBacklogDocuments = (
  paths: readonly string[],
  directory: string,
): ChangedBacklogs => {
  const root = directory.replace(/\\/g, "/").replace(/\/+$/, "");
  const prefix = `${root}/`;
  const domains = new Set<string>();
  let all = false;
  for (const path of paths) {
    const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized === root) {
      all = true;
      continue;
    }
    if (!normalized.startsWith(prefix)) continue;
    const name = normalized.slice(prefix.length);
    if (name.includes("/") || !name.endsWith(".json")) continue;
    const domain = name.slice(0, -".json".length);
    if (DOMAIN_NAME.test(domain)) domains.add(domain);
  }
  return { all, domains: [...domains] };
};

/**
 * The counts a listing row shows: live agents and items waiting on the user, delegated and open.
 */
export type DomainCounts = { agents: number; waiting: number; delegated: number; open: number };

/**
 * A domain's counts.
 * @param backlog A validated document.
 * @param agents The number of distinct referenced delegates with a live terminal.
 * @returns The counts.
 */
export const countDomain = (backlog: Backlog, agents = 0): DomainCounts => {
  const items = (status: ItemStatus) =>
    backlog.items.filter((item) => item.status === status).length;
  return {
    agents,
    waiting: items("waiting-user"),
    delegated: items("delegated"),
    open: items("open"),
  };
};

/**
 * One listing row: a domain's counts, or why its document can't be shown.
 */
export type DomainSummary =
  | { domain: string; kind: "loaded"; counts: DomainCounts; lastActive: number | undefined }
  | { domain: string; kind: "invalid" | "unreadable"; reason: string; lastActive?: undefined };

export type DomainOrder = "alphabetical" | "recent";
export type DomainPresence = "online" | "offline";

export const groupDomains = (
  domains: readonly DomainSummary[],
  order: DomainOrder,
  isOnline: (domain: string) => boolean,
): { presence: DomainPresence; rows: DomainSummary[] }[] => {
  const groups: Record<DomainPresence, DomainSummary[]> = { online: [], offline: [] };
  for (const row of domains) groups[isOnline(row.domain) ? "online" : "offline"].push(row);
  const compare = (a: DomainSummary, b: DomainSummary) =>
    (order === "recent"
      ? (b.lastActive ?? Number.NEGATIVE_INFINITY) - (a.lastActive ?? Number.NEGATIVE_INFINITY)
      : 0) || a.domain.localeCompare(b.domain);
  const sort = (rows: DomainSummary[]) => {
    for (let index = 1; index < rows.length; index++) {
      const current = rows[index]!;
      let position = index;
      while (position > 0 && compare(rows[position - 1]!, current) > 0) {
        rows[position] = rows[position - 1]!;
        position--;
      }
      rows[position] = current;
    }
    return rows;
  };
  return (["online", "offline"] as const)
    .map((presence) => ({ presence, rows: sort(groups[presence]) }))
    .filter(({ rows }) => rows.length > 0);
};

export const domainActivityAge = (lastActive: number | undefined, now: number): string => {
  if (lastActive === undefined) return "No activity recorded";
  const minutes = Math.floor((now - lastActive) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
};

// The most recent recorded coordinator heartbeat or dated backlog activity.
const lastDomainActivity = (backlog: Backlog): number | undefined => {
  let latest =
    backlog.lease === undefined ? Number.NaN : Date.parse(backlog.lease.expiry) - LEASE_TTL_MS;
  const consider = (value: string | null | undefined) => {
    if (value === null || value === undefined) return;
    const time = Date.parse(value);
    if (Number.isFinite(time) && (!Number.isFinite(latest) || time > latest)) latest = time;
  };
  for (const record of [...backlog.items, ...backlog.findings, ...(backlog.retros ?? [])]) {
    consider(record.createdAt);
    consider(record.closedAt);
  }
  for (const record of [...backlog.items, ...backlog.findings])
    for (const answer of record.answered ?? []) consider(answer.answeredAt);
  return Number.isFinite(latest) ? latest : undefined;
};

/**
 * Summarize a listed domain from its document's state. A document that vanished after the
 * listing leaves the listing.
 * @param domain The domain.
 * @param doc The document's state.
 * @param agents The number of distinct referenced delegates with a live terminal.
 * @returns The row, or undefined.
 */
export const summarize = (
  domain: string,
  doc: DocumentState,
  agents = 0,
): DomainSummary | undefined => {
  if (doc.kind === "loaded")
    return {
      domain,
      kind: "loaded",
      counts: countDomain(doc.backlog, agents),
      lastActive: lastDomainActivity(doc.backlog),
    };
  if (doc.kind === "invalid" || doc.kind === "unreadable")
    return { domain, kind: doc.kind, reason: doc.reason };
  return undefined;
};

/**
 * What the panel knows about the all-domains listing.
 */
export type ListingState =
  | { kind: "loading" }
  | { kind: "unreadable"; reason: string }
  | { kind: "loaded"; domains: DomainSummary[] };

// A session id the CLI could have written, so a ref can never steer a read outside ended/.
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

type Terminal = Record<string, unknown>;

/**
 * The referenced sessions with no live terminal, whose ended records decide ended or gone.
 * Only sessions safe to name a file are listed.
 * @param backlog A validated document.
 * @param terminals Herdr's `terminals()`.
 * @returns The sessions to look up, in document order.
 */
export const missingSessions = (backlog: Backlog, terminals: readonly Terminal[]): string[] => {
  const live = new Set(
    liveTerminals(terminals).map((terminal) => labelOf(terminal, SESSION_LABEL)),
  );
  return referencedSessions(backlog).filter(
    (session) => !live.has(session) && SESSION_NAME.test(session),
  );
};

/**
 * Where one session's ended record lives.
 * @param stateDir The coordinate state folder.
 * @param session The session id.
 * @returns The path.
 */
export const endedPath = (stateDir: string, session: string): string =>
  `${stateDir}/ended/${session}.json`;

/**
 * The date an ended record names, or null when its text names none.
 * @param text The record's text.
 * @returns The `YYYY-MM-DD` date, or null.
 */
export const endedDate = (text: string): string | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const at = isRecord(parsed) ? parsed.ended_at : undefined;
  return typeof at === "string" && at.length >= 10 ? at.slice(0, 10) : null;
};

/**
 * The ended records known after a lookup: every record already known, with each looked-up
 * session's result laid over it, so a domain shown again keeps its delegates' records while
 * its own lookup runs. A looked-up session with no record (undefined) loses any it had.
 * @param known The records known before the lookup.
 * @param found Each looked-up session and the date its record names (null for none), or
 *   undefined when it has no record.
 * @returns The records.
 */
export const mergeEnded = (
  known: EndedRecords,
  found: readonly (readonly [string, string | null | undefined])[],
): EndedRecords => {
  const merged = new Map(known);
  for (const [session, at] of found)
    if (at === undefined) merged.delete(session);
    else merged.set(session, at);
  return merged;
};

/**
 * Count every live delegate row in the join once by key, including referenced (item and retro),
 * nested and unfiled rows.
 * @param join The joined delegate rows for a domain.
 * @returns The number of distinct live delegate keys.
 */
export const countLiveDelegates = (join: DelegateJoin): number => {
  const keys = new Set<string>();
  const addLiveRows = (rows: readonly DelegateRow[]) => {
    for (const row of rows) if (row.state.kind === "live") keys.add(row.key);
  };
  for (const rows of join.byItem.values()) addLiveRows(rows);
  for (const rows of join.byRetro.values()) addLiveRows(rows);
  addLiveRows(join.unfiled);
  return keys.size;
};

/**
 * How much a delegate state needs the user, most first: a live agent asking for a person
 * (Herdr's blocked), then one that failed (error), then one at work, then one resting (idle,
 * done, or reporting nothing yet), then a ref with neither terminal nor record (gone), then one
 * whose session ended.
 * @param state The delegate's state.
 * @returns Its rank; lower needs the user more.
 */
export const delegateUrgency = (state: DelegateState): number => {
  if (state.kind === "ended") return 5;
  if (state.kind === "gone") return 4;
  if (state.status === "blocked") return 0;
  if (state.status === "error") return 1;
  if (state.status === "working") return 2;
  return 3;
};

/**
 * A delegate state as a delegate line names it: the live status, gone, or ended with its date
 * when the record names one.
 * @param state The delegate's state.
 * @returns The label.
 */
export const delegateLabel = (state: DelegateState): string => {
  if (state.kind === "live") return state.status;
  if (state.kind === "gone") return "gone";
  return state.at === null ? "ended" : `ended ${state.at}`;
};

/**
 * An item's delegate chip: the most urgent state, with a count only when two or more refs exist.
 * Only the item's own refs count; terminals nested under them do not.
 * @param rows The item's delegate rows.
 * @returns The chip label and its state, or undefined for an item with no delegate.
 */
export const delegateLine = (
  rows: readonly DelegateRow[],
): { text: string; state: DelegateState } | undefined => {
  const refs = rows.filter((row) => row.source === "ref");
  if (refs.length === 0) return undefined;
  const urgent = refs.reduce((best, row) =>
    delegateUrgency(row.state) < delegateUrgency(best.state) ? row : best,
  );
  const label = urgent.state.kind === "live" ? urgent.state.status : urgent.state.kind;
  return {
    text: refs.length < 2 ? label : `${label} ×${refs.length}`,
    state: urgent.state,
  };
};

// The bun the build found on its PATH, baked in by scripts/build.ts with --define: a mod's exec
// runs with the app's environment, whose PATH (often /usr/bin:/bin:/usr/sbin:/sbin) has no bun.
// Unbundled (in tests) it is undeclared, and the bare name stands in.
declare const COORDINATE_BUN: string | undefined;
// The hc the build found, baked in the same way; the CLI runs it in place of a bare `hc` (its
// COORDINATE_HC override), since the app's PATH may not hold it either. Unset: no override.
declare const COORDINATE_HC: string | undefined;
// Absolute path to the coordinate CLI selected by the build script.
declare const COORDINATE_CLI: string | undefined;

// The /usr/bin/env arguments before the CLI's own: unset HC_TERMINAL_ID, pass the baked hc, then
// the baked bun and the CLI.
const cliPrefix = (home: string): string[] => [
  "-u",
  "HC_TERMINAL_ID",
  ...(typeof COORDINATE_HC === "string" && COORDINATE_HC !== ""
    ? [`COORDINATE_HC=${COORDINATE_HC}`]
    : []),
  typeof COORDINATE_BUN === "string" ? COORDINATE_BUN : "bun",
  coordinateCli(home),
];

/**
 * The installed coordinate CLI, in the Claude Code config folder the build baked in, else
 * `~/.claude`.
 * @param home The user's home directory.
 * @returns Its absolute path.
 */
export const coordinateCli = (home: string): string =>
  typeof COORDINATE_CLI === "string" && COORDINATE_CLI !== ""
    ? COORDINATE_CLI
    : `${home}/.claude/skills/coordinate/scripts/coordinate.ts`;

// The deployed mod's folder name: the harness policy dialog opens another copy of this same mod.
const PANEL_MOD = "coordinate-panel";

/**
 * What a dialog copy of the panel is told: the scope its editor shows and the overlay to close.
 */
export type PolicyDialogProps = {
  domain: string | undefined;
  overlay: string;
};

/**
 * Read the props Herdr gives a copy of the mod, deciding whether it is the harness policy dialog.
 * @param props What `init` received.
 * @returns The dialog's scope and overlay id, or undefined for the panel itself.
 */
export const policyDialogProps = (props: unknown): PolicyDialogProps | undefined => {
  if (!isRecord(props)) return undefined;
  const policy = props.harnessPolicy;
  const overlay = props.overlay;
  if (!isRecord(policy) || typeof overlay !== "string" || overlay === "") return undefined;
  const domain = policy.domain;
  if (domain === null) return { domain: undefined, overlay };
  return typeof domain === "string" && DOMAIN_NAME.test(domain) ? { domain, overlay } : undefined;
};

/**
 * The overlay that opens the harness policy editor as a centered dialog.
 * @param domain The domain whose policy to edit, or undefined for the global defaults.
 * @returns The spec for `openOverlay`.
 */
export const policyDialogSpec = (domain: string | undefined) => ({
  mod: PANEL_MOD,
  kind: "dialog" as const,
  // Herdr would close a plain dialog on a click beside it without asking, so the copy covers the
  // whole window with no frame of its own, draws the settings window centered in it, and treats
  // a click on the rest as Cancel: it closes at once, or asks first with unsaved changes. Herdr
  // still dims the window behind it. Herdr's own win98 mod opens its screens the same way.
  modal: true,
  frame: "none" as const,
  width: 1,
  height: 1,
  props: { harnessPolicy: { domain: domain ?? null } },
});

export type DelegateHarness = "pi" | "claude";

// The machines delegates may start on: every machine, or these Herdr names; the default a launch
// without --machine uses (null: the coordinator's own machine).
export type MachineSelection = {
  enabled: "any" | string[];
  default: string | null;
};

export type DelegateRole = {
  name: string;
  // When a coordinator should choose this role; optional on a saved role, required on a new one.
  description: string | undefined;
  models: Record<DelegateHarness, string | undefined>;
};

export type HarnessModelOptions = {
  models: string[];
  allowCustom: boolean;
  error: string | null;
};

export type HarnessModelCatalog = {
  schemaVersion: 1;
  harnesses: Record<DelegateHarness, HarnessModelOptions>;
};

export type HarnessModelCatalogState =
  | { kind: "loading" }
  | { kind: "loaded"; catalog: HarnessModelCatalog }
  | { kind: "error"; message: string };

export type HarnessSelection = {
  enabled: DelegateHarness[];
  default: DelegateHarness | null;
  machines: MachineSelection;
  roles: DelegateRole[];
};

// The machines the CLI found through Herdr: this core and the others it knows.
export type KnownMachines = {
  local: string | null;
  others: string[];
  // Each other machine's Herdr connection state; empty from an older CLI.
  states: Record<string, string>;
};

export type HarnessPolicyView = {
  schemaVersion: 3;
  revision: number;
  path: string;
  machines: KnownMachines;
  global: {
    source: "legacy" | "configured";
    policy: HarnessSelection;
  };
  domain: {
    name: string;
    mode: "inherit" | "replace";
    override: HarnessSelection | null;
    effective: HarnessSelection;
  } | null;
};

export type HarnessPolicyState =
  | { kind: "loading" }
  | { kind: "loaded"; view: HarnessPolicyView }
  | { kind: "error"; message: string };

/**
 * The domains whose policy the CLI reports as their own override (Inherit global off), from one
 * scoped read per domain. A read that failed or is invalid counts as no override.
 * @param reads Each domain with the state its scoped read produced.
 * @returns The overriding domains, in the order given.
 */
export const overridingDomains = (
  reads: readonly (readonly [string, HarnessPolicyState])[],
): string[] => domainOverrides(reads).map(([domain]) => domain);

/**
 * Each domain the CLI reports as having its own override, with that override, from one scoped
 * read per domain. A read that failed or is invalid counts as no override.
 * @param reads Each domain with the state its scoped read produced.
 * @returns The overriding domains and their saved selections, in the order given.
 */
export const domainOverrides = (
  reads: readonly (readonly [string, HarnessPolicyState])[],
): [string, HarnessSelection][] =>
  reads.flatMap(([domain, state]): [string, HarnessSelection][] =>
    state.kind === "loaded" && state.view.domain?.mode === "replace" && state.view.domain.override
      ? [[domain, state.view.domain.override]]
      : [],
  );

/**
 * The harnesses a domain override enables that the global selection disables.
 * @param override The domain's own selection.
 * @param global The global selection.
 * @returns The re-enabled harnesses, in the override's order; empty when none.
 */
export const reenabledHarnesses = (
  override: HarnessSelection,
  global: HarnessSelection,
): DelegateHarness[] => override.enabled.filter((harness) => !global.enabled.includes(harness));

/**
 * Machines an override enables that global disables: the names, or `any` when the override allows
 * every machine and global lists some.
 */
export type MachineReenable = "any" | string[];

/**
 * The machines a domain override enables that the global selection disables.
 * @param override The domain's own machines.
 * @param global The global machines.
 * @returns The re-enabled machines, `any`, or an empty list.
 */
export const reenabledMachines = (
  override: MachineSelection,
  global: MachineSelection,
): MachineReenable => {
  const allowed = global.enabled;
  if (allowed === "any") return [];
  if (override.enabled === "any") return "any";
  return override.enabled.filter((machine) => !allowed.includes(machine));
};

/**
 * A note the policy pane shows under its rows: a domain override that enables a harness or machine
 * global disables, an override that only copies global today and so stops following it, or (on
 * the global scope) a domain whose override keeps a harness or machine this global disables.
 */
export type HarnessPolicyNotice =
  | { kind: "reenabled"; harnesses: DelegateHarness[]; machines: MachineReenable }
  | { kind: "frozen" }
  | { kind: "kept"; domain: string; harnesses: DelegateHarness[]; machines: MachineReenable };

/**
 * The notes for a scope's draft, measured against the global policy as read (for a domain) or
 * against the draft itself (for global), so they show before Save as well as after it.
 * @param view The policy as read for the scope.
 * @param draft The edit in progress for the scope.
 * @param overrides The listed domains' saved overrides.
 * @returns The notes, in display order.
 */
export const harnessPolicyNotices = (
  view: HarnessPolicyView,
  draft: HarnessPolicyDraft,
  overrides: readonly (readonly [string, HarnessSelection])[],
): HarnessPolicyNotice[] => {
  if (draft.domain === undefined)
    return overrides.flatMap(([domain, override]): HarnessPolicyNotice[] => {
      const harnesses = reenabledHarnesses(override, draft.selection);
      const machines = reenabledMachines(override.machines, draft.selection.machines);
      return harnesses.length === 0 && machines.length === 0
        ? []
        : [{ kind: "kept", domain, harnesses, machines }];
    });
  if (draft.inherit) return [];
  const harnesses = reenabledHarnesses(draft.selection, view.global.policy);
  const machines = reenabledMachines(draft.selection.machines, view.global.policy.machines);
  if (harnesses.length > 0 || machines.length > 0)
    return [{ kind: "reenabled", harnesses, machines }];
  return sameHarnessSelection(draft.selection, view.global.policy) ? [{ kind: "frozen" }] : [];
};

const runner = (home: string, args: string[]) => ({
  command: "/usr/bin/env",
  args: [...cliPrefix(home), ...args],
});

/**
 * Build a canonical policy read through the Coordinate CLI, optionally scoped to one domain.
 * @param home The user's home directory.
 * @param domain The domain to show, or undefined for global defaults.
 * @returns The program and its arguments for exec.
 */
export const harnessPolicyShowCommand = (home: string, domain: string | undefined) =>
  runner(home, [
    "harness-policy",
    "show",
    ...(domain === undefined ? [] : ["--domain", domain]),
    "--json",
  ]);

/**
 * Build the read-only model catalog call used by the panel; harness CLIs never run from the panel.
 * @param home The user's home directory.
 * @returns The program and its arguments.
 */
export const harnessModelCatalogCommand = (home: string, cwd = home) =>
  runner(home, ["harness-policy", "models", "--cwd", cwd, "--json"]);

/**
 * Build a revision-checked complete replacement policy command.
 * @param home The user's home directory.
 * @param domain The domain to replace, or undefined to replace global defaults.
 * @param selection The complete enabled harnesses and machines, with their optional defaults.
 * @param revision The revision read before editing.
 * @returns The program and its arguments for exec.
 */
export const harnessPolicySetCommand = (
  home: string,
  domain: string | undefined,
  selection: HarnessSelection,
  revision: number,
) =>
  runner(home, [
    "harness-policy",
    ...(domain === undefined ? ["global-set"] : ["domain-set", domain]),
    "--enabled",
    selection.enabled.length === 0 ? "none" : selection.enabled.join(","),
    ...(selection.default === null ? ["--no-default"] : ["--default", selection.default]),
    "--machines",
    selection.machines.enabled === "any"
      ? "any"
      : selection.machines.enabled.length === 0
        ? "none"
        : selection.machines.enabled.join(","),
    ...(selection.machines.default === null
      ? ["--no-default-machine"]
      : ["--default-machine", selection.machines.default]),
    "--roles-json",
    JSON.stringify(selection.roles),
    "--expected-revision",
    String(revision),
    "--json",
  ]);

/**
 * Build a revision-checked command that restores a domain to global inheritance.
 * @param home The user's home directory.
 * @param domain The domain to reset.
 * @param revision The revision read before editing.
 * @returns The program and its arguments for exec.
 */
export const harnessPolicyResetCommand = (home: string, domain: string, revision: number) =>
  runner(home, [
    "harness-policy",
    "domain-reset",
    domain,
    "--expected-revision",
    String(revision),
    "--json",
  ]);

/**
 * An edit in progress for one scope, seeded from the policy that was read. Nothing is written
 * until it is saved.
 */
export type HarnessPolicyDraft = {
  domain: string | undefined;
  revision: number;
  inherit: boolean;
  selection: HarnessSelection;
};

/**
 * A scope's unsaved draft, with the policy view it was made against. The dialog keeps one per
 * scope, so switching scope shows the other scope's draft and asks nothing.
 */
export type HarnessPolicyDraftEntry = { base: HarnessPolicyView; draft: HarnessPolicyDraft };

/**
 * Carry a draft onto a newer read when its own scope's policy did not change. The revision
 * covers the whole policy file, so a save on another scope moves it too; only a change to this
 * scope's policy makes the draft stale.
 * @param entry The draft and the view it was made against.
 * @param view The newer read for the same scope.
 * @returns The entry against the newer view, or the entry unchanged when its scope's policy changed.
 */
export const rebaseHarnessPolicyDraft = (
  entry: HarnessPolicyDraftEntry,
  view: HarnessPolicyView,
): HarnessPolicyDraftEntry => {
  if (entry.draft.revision === view.revision) return entry;
  const before = seedHarnessPolicyDraft(entry.base, entry.draft.domain);
  const after = seedHarnessPolicyDraft(view, entry.draft.domain);
  if (
    before === undefined ||
    after === undefined ||
    before.inherit !== after.inherit ||
    !sameHarnessSelection(before.selection, after.selection)
  )
    return entry;
  return { base: view, draft: { ...entry.draft, revision: view.revision } };
};

/**
 * The draft that matches the policy as read, for a scope.
 * @param view The policy view the CLI reported for that scope.
 * @param domain The domain, or undefined for the global defaults.
 * @returns A draft equal to what is on disk, or undefined when the view is for another scope.
 */
export const seedHarnessPolicyDraft = (
  view: HarnessPolicyView,
  domain: string | undefined,
): HarnessPolicyDraft | undefined => {
  const source = domain === undefined ? view.global.policy : view.domain?.effective;
  if (source === undefined || (domain !== undefined && view.domain === null)) return undefined;
  return {
    domain,
    revision: view.revision,
    inherit: domain !== undefined && view.domain?.mode === "inherit",
    selection: {
      enabled: [...source.enabled],
      default: source.default,
      machines: {
        enabled: source.machines.enabled === "any" ? "any" : [...source.machines.enabled],
        default: source.machines.default,
      },
      roles: source.roles.map((role) => ({ ...role, models: { ...role.models } })),
    },
  };
};

/**
 * Whether a draft differs from the policy it was seeded from.
 * @param view The policy as read.
 * @param draft The edit in progress.
 * @returns Whether saving it would change anything.
 */
export const harnessPolicyDraftDirty = (
  view: HarnessPolicyView,
  draft: HarnessPolicyDraft,
): boolean => {
  if (draft.domain === undefined) return !sameHarnessSelection(draft.selection, view.global.policy);
  if (view.domain === null) return false;
  if (draft.inherit !== (view.domain.mode === "inherit")) return true;
  return !draft.inherit && !sameHarnessSelection(draft.selection, view.domain.effective);
};

/**
 * The CLI call that saves a draft: a global or domain set, or a domain reset when it inherits.
 * @param home The user's home directory.
 * @param view The policy as read, which holds the revision to check.
 * @param draft The edit to save.
 * @returns The program and arguments, or undefined when there is nothing to write.
 */
export const harnessPolicySaveCommand = (
  home: string,
  view: HarnessPolicyView,
  draft: HarnessPolicyDraft,
): { command: string; args: string[] } | undefined => {
  if (!harnessPolicyDraftDirty(view, draft)) return undefined;
  if (draft.domain !== undefined && draft.inherit)
    return harnessPolicyResetCommand(home, draft.domain, view.revision);
  return harnessPolicySetCommand(home, draft.domain, draft.selection, view.revision);
};

const harnessOf = (value: unknown): value is DelegateHarness =>
  value === "pi" || value === "claude";

const roleNameOf = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 32 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);

const roleDescriptionOf = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 400 &&
  value.trim() === value &&
  !Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });

const roleListOf = (value: unknown): DelegateRole[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const names = new Set<string>();
  const roles: DelegateRole[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate) || !roleNameOf(candidate.name) || !isRecord(candidate.models))
      return undefined;
    if (names.has(candidate.name)) return undefined;
    names.add(candidate.name);
    if (Object.keys(candidate.models).some((harness) => !harnessOf(harness))) return undefined;
    const models: DelegateRole["models"] = { pi: undefined, claude: undefined };
    for (const harness of ["pi", "claude"] as const) {
      const model = candidate.models[harness];
      if (model === undefined) continue;
      if (
        typeof model !== "string" ||
        model.length === 0 ||
        model.length > 256 ||
        model.trim() !== model ||
        /\s/.test(model)
      )
        return undefined;
      models[harness] = model;
    }
    const description = candidate.description;
    if (description !== undefined && !roleDescriptionOf(description)) return undefined;
    roles.push({ name: candidate.name, description, models });
  }
  return roles;
};

const selectionOf = (value: unknown): HarnessSelection | undefined => {
  if (!isRecord(value) || !Array.isArray(value.enabled)) return undefined;
  const enabledValues = value.enabled;
  if (!enabledValues.every(harnessOf) || new Set(enabledValues).size !== enabledValues.length)
    return undefined;
  const enabled = (["pi", "claude"] as const).filter((harness) => enabledValues.includes(harness));
  const defaultHarness = value.default;
  if (defaultHarness !== null && (!harnessOf(defaultHarness) || !enabled.includes(defaultHarness)))
    return undefined;
  const machines = machinesOf(value.machines);
  if (machines === undefined) return undefined;
  const roles = roleListOf(value.roles);
  if (roles === undefined) return undefined;
  return { enabled, default: defaultHarness, machines, roles };
};

// Copy-then-sort, not toSorted: the mod's lib lacks ES2023.
const sortedNames = (names: readonly string[]): string[] =>
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy; see above.
  [...names].sort();

const machineNameOf = (value: unknown): value is string =>
  typeof value === "string" && /^[^\s,/]+$/.test(value);

const machinesOf = (value: unknown): MachineSelection | undefined => {
  if (!isRecord(value)) return undefined;
  const listed = value.enabled;
  let enabled: MachineSelection["enabled"];
  if (listed === "any") enabled = "any";
  else if (
    Array.isArray(listed) &&
    listed.every(machineNameOf) &&
    new Set(listed).size === listed.length
  )
    enabled = sortedNames(listed as string[]);
  else return undefined;
  const defaultMachine = value.default;
  if (defaultMachine !== null && !machineNameOf(defaultMachine)) return undefined;
  if (defaultMachine !== null && enabled !== "any" && !enabled.includes(defaultMachine))
    return undefined;
  return { enabled, default: defaultMachine };
};

const knownMachinesOf = (value: unknown): KnownMachines | undefined => {
  if (!isRecord(value)) return undefined;
  if (value.local !== null && !machineNameOf(value.local)) return undefined;
  if (!Array.isArray(value.others) || !value.others.every(machineNameOf)) return undefined;
  const states = value.states;
  if (
    states !== undefined &&
    (!isRecord(states) || !Object.values(states).every((state) => typeof state === "string"))
  )
    return undefined;
  return {
    local: value.local,
    others: [...value.others],
    states: states === undefined ? {} : ({ ...states } as Record<string, string>),
  };
};

/**
 * Whether two machine selections allow the same machines with the same default.
 * @param left First selection.
 * @param right Second selection.
 * @returns Whether they match.
 */
export const sameMachineSelection = (left: MachineSelection, right: MachineSelection): boolean => {
  if (left.default !== right.default) return false;
  if (left.enabled === "any" || right.enabled === "any") return left.enabled === right.enabled;
  const others = right.enabled;
  return (
    left.enabled.length === others.length && left.enabled.every((name) => others.includes(name))
  );
};

/**
 * Whether two complete selections have the same enabled harnesses, default and machines.
 * @param left First selection.
 * @param right Second selection.
 * @returns Whether they match.
 */
export const sameHarnessSelection = (left: HarnessSelection, right: HarnessSelection): boolean =>
  left.default === right.default &&
  left.enabled.length === right.enabled.length &&
  left.enabled.every((harness) => right.enabled.includes(harness)) &&
  sameMachineSelection(left.machines, right.machines) &&
  left.roles.length === right.roles.length &&
  left.roles.every((role, index) => {
    const other = right.roles[index];
    return (
      other !== undefined &&
      role.name === other.name &&
      role.description === other.description &&
      role.models.pi === other.models.pi &&
      role.models.claude === other.models.claude
    );
  });

/**
 * Whether a role name is a supported lowercase kebab-case identifier.
 * @param name Candidate name.
 * @returns True for a 1 to 32 character role name.
 */
export const validDelegateRoleName = (name: string): boolean => roleNameOf(name);

/**
 * Whether text can be saved as a role's description: one line of trimmed text, 1 to 400
 * characters.
 * @param description Candidate description.
 * @returns Whether the CLI accepts it.
 */
export const validRoleDescription = (description: string): boolean =>
  roleDescriptionOf(description);

/**
 * Add a role to a selection with its description, refusing a malformed or duplicate name or a
 * missing or malformed description.
 * @param selection The selection being edited.
 * @param name The new role's name.
 * @param description When a coordinator should choose it.
 * @returns The edited selection, or undefined when refused.
 */
export const roleWithAdded = (
  selection: HarnessSelection,
  name: string,
  description: string,
): HarnessSelection | undefined => {
  if (
    !validDelegateRoleName(name) ||
    !roleDescriptionOf(description) ||
    selection.roles.some((role) => role.name === name)
  )
    return undefined;
  return {
    ...selection,
    roles: [
      ...selection.roles,
      { name, description, models: { pi: undefined, claude: undefined } },
    ],
  };
};

/**
 * Rename a role and set or clear its description, refusing a malformed or duplicate name or a
 * malformed description.
 * @param selection The selection being edited.
 * @param previous The role's current name.
 * @param next Its new name (the same name keeps it).
 * @param description Its description, or undefined to clear it.
 * @returns The edited selection, or undefined when refused.
 */
export const roleWithEdited = (
  selection: HarnessSelection,
  previous: string,
  next: string,
  description: string | undefined,
): HarnessSelection | undefined => {
  if (
    !validDelegateRoleName(next) ||
    (description !== undefined && !roleDescriptionOf(description)) ||
    selection.roles.some((role) => role.name === next && role.name !== previous)
  )
    return undefined;
  const roles = selection.roles.map((role) =>
    role.name === previous
      ? { ...role, name: next, description, models: { ...role.models } }
      : role,
  );
  return roles.some((role) => role.name === next) ? { ...selection, roles } : undefined;
};

/**
 * Remove a role from a selection.
 */
export const roleWithRemoved = (selection: HarnessSelection, name: string): HarnessSelection => ({
  ...selection,
  roles: selection.roles.filter((role) => role.name !== name),
});

/**
 * Assign or clear one role's model for one harness.
 */
export const roleWithModel = (
  selection: HarnessSelection,
  name: string,
  harness: DelegateHarness,
  model: string | undefined,
): HarnessSelection => ({
  ...selection,
  roles: selection.roles.map((role) =>
    role.name === name ? { ...role, models: { ...role.models, [harness]: model } } : role,
  ),
});

/**
 * The machines the policy pane offers: every machine the CLI knows, and none Herdr no longer
 * lists, even when a saved selection still names it.
 * @param known The machines the CLI found.
 * @returns Machine names, this core first, then the rest sorted.
 */
export const machineChoices = (known: KnownMachines): string[] => [
  ...(known.local === null ? [] : [known.local]),
  ...new Set(sortedNames(known.others.filter((name) => name !== known.local))),
];

/**
 * Drop the machines Herdr no longer lists from a selection, so an edit never keeps a machine the
 * pane cannot show and the CLI would refuse. With no machines known (Herdr could not be asked) the
 * selection is kept as it is.
 * @param machines The machines being edited.
 * @param choices The machines the pane offers.
 * @returns The selection without unlisted machines, the same object when none were dropped.
 */
export const machinesWithin = (
  machines: MachineSelection,
  choices: readonly string[],
): MachineSelection => {
  if (choices.length === 0) return machines;
  const enabled =
    machines.enabled === "any"
      ? machines.enabled
      : machines.enabled.filter((name) => choices.includes(name));
  const defaultMachine =
    machines.default !== null && choices.includes(machines.default) ? machines.default : null;
  return enabled.length === machines.enabled.length && defaultMachine === machines.default
    ? machines
    : { enabled, default: defaultMachine };
};

/**
 * The models a role's picker lists for a filter: those whose ID contains the typed text, ignoring
 * case, sorted by ID.
 * @param models The harness's models.
 * @param query The filter text.
 * @returns The matching model IDs.
 */
export const modelChoices = (models: readonly string[], query: string): string[] => {
  const needle = query.trim().toLowerCase();
  return sortedNames(models.filter((model) => model.toLowerCase().includes(needle)));
};

/**
 * Turn Any machine on or off. Off starts from every machine offered, so turning it off alone
 * changes only whether machines Herdr learns later are allowed.
 * @param machines The machines being edited.
 * @param any Whether every machine is allowed.
 * @param choices The machines the pane offers.
 * @returns The edited machines.
 */
export const machinesWithAny = (
  machines: MachineSelection,
  any: boolean,
  choices: readonly string[],
): MachineSelection => {
  if (any) return { enabled: "any", default: machines.default };
  if (machines.enabled !== "any") return machines;
  const enabled = sortedNames(choices);
  return {
    enabled,
    default:
      machines.default !== null && enabled.includes(machines.default) ? machines.default : null,
  };
};

/**
 * Turn one listed machine on or off, dropping it as the default when it is turned off.
 * @param machines The machines being edited; Any machine leaves them unchanged.
 * @param name The machine.
 * @returns The edited machines.
 */
export const machinesWithToggle = (machines: MachineSelection, name: string): MachineSelection => {
  if (machines.enabled === "any") return machines;
  const on = machines.enabled.includes(name);
  return {
    enabled: on
      ? machines.enabled.filter((entry) => entry !== name)
      : sortedNames([...machines.enabled, name]),
    default: on && machines.default === name ? null : machines.default,
  };
};

/**
 * Choose the default machine; only an enabled machine, or null for the coordinator's own.
 * @param machines The machines being edited.
 * @param name The default, or null.
 * @returns The edited machines, unchanged when the machine is not enabled.
 */
export const machinesWithDefault = (
  machines: MachineSelection,
  name: string | null,
): MachineSelection =>
  name !== null && machines.enabled !== "any" && !machines.enabled.includes(name)
    ? machines
    : { enabled: machines.enabled, default: name };

/**
 * Parse and validate the canonical JSON view printed by `coordinate harness-policy show`.
 * @param text The CLI's stdout.
 * @param domain The requested domain, or undefined for the global view.
 * @returns The policy view, or undefined when the output is invalid or has the wrong scope.
 */
export const harnessPolicyOutput = (
  text: string,
  domain: string | undefined,
): HarnessPolicyView | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.schemaVersion !== 3) return undefined;
    const machines = knownMachinesOf(parsed.machines);
    if (machines === undefined) return undefined;
    if (!Number.isSafeInteger(parsed.revision) || (parsed.revision as number) < 0) return undefined;
    if (typeof parsed.path !== "string" || parsed.path === "") return undefined;
    if (!isRecord(parsed.global)) return undefined;
    if (parsed.global.source !== "legacy" && parsed.global.source !== "configured")
      return undefined;
    const globalPolicy = selectionOf(parsed.global.policy);
    if (globalPolicy === undefined) return undefined;
    if (parsed.domain === null) {
      if (domain !== undefined) return undefined;
      return {
        schemaVersion: 3,
        revision: parsed.revision as number,
        path: parsed.path,
        machines,
        global: { source: parsed.global.source, policy: globalPolicy },
        domain: null,
      };
    }
    if (!isRecord(parsed.domain) || domain === undefined || parsed.domain.name !== domain)
      return undefined;
    if (parsed.domain.mode !== "inherit" && parsed.domain.mode !== "replace") return undefined;
    const override =
      parsed.domain.override === null ? null : (selectionOf(parsed.domain.override) ?? undefined);
    const effective = selectionOf(parsed.domain.effective);
    if (override === undefined || effective === undefined) return undefined;
    if ((parsed.domain.mode === "inherit") !== (override === null)) return undefined;
    const expectedEffective = override ?? globalPolicy;
    if (!sameHarnessSelection(effective, expectedEffective)) return undefined;
    return {
      schemaVersion: 3,
      revision: parsed.revision as number,
      path: parsed.path,
      machines,
      global: { source: parsed.global.source, policy: globalPolicy },
      domain: {
        name: domain,
        mode: parsed.domain.mode,
        override,
        effective,
      },
    };
  } catch {
    return undefined;
  }
};

/**
 * Parse the model catalog printed by `coordinate harness-policy models --json`.
 * @param text The CLI's stdout.
 * @returns Catalog when every harness entry is well-formed.
 */
export const harnessModelCatalogOutput = (text: string): HarnessModelCatalog | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.harnesses))
      return undefined;
    const harnesses = {} as HarnessModelCatalog["harnesses"];
    for (const harness of ["pi", "claude"] as const) {
      const entry = parsed.harnesses[harness];
      if (!isRecord(entry) || !Array.isArray(entry.models) || !entry.models.every(modelIdOf))
        return undefined;
      if (typeof entry.allowCustom !== "boolean") return undefined;
      if (entry.error !== null && typeof entry.error !== "string") return undefined;
      if (new Set(entry.models).size !== entry.models.length) return undefined;
      harnesses[harness] = {
        models: [...entry.models],
        allowCustom: entry.allowCustom,
        error: entry.error,
      };
    }
    return { schemaVersion: 1, harnesses };
  } catch {
    return undefined;
  }
};

const modelIdOf = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 256 &&
  value.trim() === value &&
  !/\s/.test(value) &&
  !Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

/**
 * Turn a policy CLI failure into an actionable editor message.
 * @param result The failed command's exit code and output.
 * @returns The user-facing message.
 */
export const harnessPolicyFailure = (result: {
  code: number;
  stdout: string;
  stderr: string;
}): string => {
  const output = result.stderr.trim() || result.stdout.trim();
  if (/stale harness policy revision/i.test(output))
    return "Policy changed elsewhere. The latest is shown; reapply your change.";
  if (
    /(unknown|unrecognized|no) (command|subcommand)/i.test(output) &&
    /(harness-policy|global-set|domain-set|domain-reset|models)/i.test(output)
  )
    return "The installed Coordinate CLI is too old for harness policy. Update the Coordinate skill, then reopen this panel.";
  return output || `coordinate exited ${result.code}`;
};

/**
 * Whether a state-directory watch event could include a policy change.
 * @param paths Changed paths from Herdr.
 * @param stateDir Coordinate's configured state directory.
 * @returns Whether to reload the canonical policy view.
 */
export const changedHarnessPolicy = (paths: string[], stateDir: string): boolean => {
  const policy = `${stateDir}/delegate-harness-policy.json`;
  return paths.some((path) => path === stateDir || path === policy);
};

/**
 * Parse and validate the JSON Boundary printed by the coordinate CLI.
 * @param text The CLI's stdout.
 * @returns The owned and adjacent paths, or undefined when the output is invalid.
 */
export const boundaryOutput = (text: string): Backlog["boundary"] | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const boundary = parsed as Record<string, unknown>;
    if (
      !Array.isArray(boundary.owned) ||
      !boundary.owned.every((path) => typeof path === "string") ||
      !Array.isArray(boundary.adjacent) ||
      !boundary.adjacent.every((path) => typeof path === "string")
    )
      return undefined;
    const paths = { owned: boundary.owned, adjacent: boundary.adjacent };
    if (boundary.checkouts === undefined) return paths;
    const checked = validateBacklog({
      ...emptyBacklog("panel", null),
      boundary: { ...paths, checkouts: boundary.checkouts },
    });
    return checked.ok ? checked.backlog.boundary : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Build a boundary edit command, which the CLI accepts from outside a Herdr terminal.
 * `env -u HC_TERMINAL_ID` makes the panel the caller even when the app itself was started from
 * a terminal.
 * @param home The user's home directory.
 * @param domain The domain whose backlog is being edited.
 * @param action Whether to add or remove the path.
 * @param path The repo or folder path to edit.
 * @param adjacent Whether an addition targets the Adjacent list.
 * @returns The program and its arguments for exec.
 */
export const boundaryCommand = (
  home: string,
  domain: string,
  action: "add" | "rm",
  path: string,
  adjacent: boolean,
): { command: string; args: string[] } => ({
  command: "/usr/bin/env",
  args: [
    ...cliPrefix(home),
    "backlog",
    "boundary",
    action,
    path,
    ...(action === "add" && adjacent ? ["--adjacent"] : []),
    "--domain",
    domain,
    "--json",
  ],
});

/**
 * The command that records an item or finding answer, the backlog changes the CLI accepts from
 * outside a Herdr terminal. `env -u HC_TERMINAL_ID` makes the panel that caller even when the app
 * itself was started from a terminal, and `--` keeps an item answer that starts with a dash from
 * reading as a flag.
 * @param home The user's home directory.
 * @param domain The item's domain.
 * @param id The item or finding id.
 * @param answer The answer, one line.
 * @param note The optional item-answer note.
 * @param expectedAsk The snapshot of the specific ask shown to the user.
 * @param askId The specific open ask id.
 * @param recordKind The record kind.
 * @returns The program and its arguments for exec.
 */
export const answerCommand = (
  home: string,
  domain: string,
  id: string,
  answer: string,
  note: string | undefined,
  expectedAsk?: string,
  askId?: string,
  recordKind: "item" | "finding" = "item",
): { command: string; args: string[] } => ({
  command: "/usr/bin/env",
  args:
    recordKind === "finding"
      ? [
          ...cliPrefix(home),
          "finding",
          "answer",
          "--domain",
          domain,
          "--ask-id",
          askId ?? "",
          ...(expectedAsk === undefined ? [] : ["--expected-ask", expectedAsk]),
          `--answer=${answer}`,
          id,
        ]
      : [
          ...cliPrefix(home),
          "item",
          "answer",
          "--domain",
          domain,
          ...(askId === undefined ? [] : ["--ask-id", askId]),
          ...(note === undefined ? [] : ["--note", note]),
          ...(expectedAsk === undefined ? [] : ["--expected-ask", expectedAsk]),
          "--",
          id,
          answer,
        ],
});

/**
 * The one-line outcome recorded when a question is dismissed from the answer flow.
 */
export const DISMISS_OUTCOME = "Dismissed from the answer flow";

/**
 * Whether an item can still be closed as dismissed: any item that is not already finished.
 * @param item The item.
 * @returns Whether `item close` would accept it.
 */
export const canDismissItem = (item: Item): boolean =>
  item.status !== "done" && item.status !== "dismissed";

// The coordinate CLI as the panel runs it: outside any Herdr terminal, so HC_TERMINAL_ID is unset.
const panelCli = (home: string, args: string[]): { command: string; args: string[] } => ({
  command: "/usr/bin/env",
  args: [...cliPrefix(home), ...args],
});

/**
 * Build the `coordinate item close --dismissed` call. It runs the way `answerCommand` does:
 * outside any Herdr terminal.
 * @param home The user's home directory.
 * @param domain The item's domain.
 * @param id The item id.
 * @param outcome The one-line dismissal outcome. Defaults to the answer flow's outcome.
 * @returns The program and its arguments for exec.
 */
export const dismissCommand = (
  home: string,
  domain: string,
  id: string,
  outcome = DISMISS_OUTCOME,
): { command: string; args: string[] } =>
  panelCli(home, [
    "item",
    "close",
    "--domain",
    domain,
    "--dismissed",
    "--outcome",
    outcome,
    "--",
    id,
  ]);

/**
 * Offer the outside-terminal updates (minus the current status) and the guarded Dismissed close
 * on items that are not closed. Delegated, Waiting on you and Done still need their own inputs.
 * @param item The item.
 * @returns The statuses to offer, in menu order; empty when the item takes none.
 */
export const statusTargets = (item: Item): ItemStatus[] =>
  canDismissItem(item)
    ? [...OUTSIDE_TERMINAL_STATUSES.filter((status) => status !== item.status), "dismissed"]
    : [];

/**
 * Build the `coordinate item update --status` call behind a Change status choice. It runs as
 * `dismissCommand` does.
 * @param home The user's home directory.
 * @param domain The item's domain.
 * @param id The item id.
 * @param status The status to set.
 * @returns The program and its arguments for exec.
 */
export const statusCommand = (
  home: string,
  domain: string,
  id: string,
  status: ItemStatus,
): { command: string; args: string[] } =>
  panelCli(home, ["item", "update", "--domain", domain, "--status", status, "--", id]);

/**
 * Build the `coordinate pr recheck` call behind the toolbar's Recheck PR subscriptions: it records
 * the request, and the domain's watcher polls every subscription on its next tick. It runs as
 * `startCommand` does.
 * @param home The user's home directory.
 * @param domain The domain whose subscriptions to recheck.
 * @returns The program and its arguments for exec.
 */
export const recheckCommand = (home: string, domain: string): { command: string; args: string[] } =>
  panelCli(home, ["pr", "recheck", "--domain", domain]);

/**
 * Build the `coordinate item start` call behind an item detail's Start: it records the user's
 * request, and the domain's watcher tells the coordinator. A non-empty note rides inline in
 * `--note-md=`, as Edit's values do. It runs as `dismissCommand` does.
 * @param home The user's home directory.
 * @param domain The item's domain.
 * @param id The item id.
 * @param note The optional note field's text; blank sends none.
 * @returns The program and its arguments for exec.
 */
export const startCommand = (
  home: string,
  domain: string,
  id: string,
  note = "",
): { command: string; args: string[] } =>
  panelCli(home, [
    "item",
    "start",
    "--domain",
    domain,
    ...(note.trim() === "" ? [] : [`--note-md=${note.trim()}`]),
    "--",
    id,
  ]);

/**
 * The one-line outcome recorded when a finding is dismissed from its detail screen.
 */
export const DISMISS_FINDING_OUTCOME = "Dismissed from the Backlog panel";

/**
 * Whether a finding can still be approved or dismissed: only an open one.
 * @param finding The finding.
 * @returns Whether `finding promote` and `finding close` would accept it.
 */
export const canTriageFinding = (finding: Finding): boolean => finding.status === "open";

/**
 * Build the `coordinate finding promote` call behind a finding's Approve: the CLI adds an open item
 * in the domain and closes the finding as promoted. It runs as `dismissCommand` does.
 * @param home The user's home directory.
 * @param domain The finding's domain.
 * @param id The finding id.
 * @returns The program and its arguments for exec.
 */
export const promoteFindingCommand = (
  home: string,
  domain: string,
  id: string,
): { command: string; args: string[] } =>
  panelCli(home, ["finding", "promote", "--domain", domain, "--", id]);

/**
 * A text field the Backlog panel can edit, and delete where it is a list entry: an item's title or
 * outcome, one of its decisions (by `decisionKey`), a finding's title, detail or outcome, a policy,
 * the domain's focus, or a Boundary path.
 */
export type EditTarget =
  | { kind: "item"; id: string; field: "title" | "outcome" }
  | { kind: "decision"; id: string; key: string }
  | { kind: "finding"; id: string; field: "title" | "detail" | "outcome" }
  | { kind: "policy"; id: string }
  | { kind: "focus" }
  | { kind: "boundary"; list: "owned" | "adjacent"; path: string };

/**
 * A target's stable key, for element ids and the panel's edit state.
 * @param target The field.
 * @returns The key, such as `item-i1-title` or `decision-i1-0:1a2b3c4d`.
 */
export const editKey = (target: EditTarget): string => {
  switch (target.kind) {
    case "item":
    case "finding":
      return `${target.kind}-${target.id}-${target.field}`;
    case "decision":
      return `decision-${target.id}-${target.key}`;
    case "policy":
      return `policy-${target.id}`;
    case "focus":
      return "focus";
    case "boundary":
      return `boundary-${target.list}-${target.path}`;
  }
};

/**
 * Whether a target is a list entry, so it has Delete beside Edit.
 * @param target The field.
 * @returns True for a decision, a policy or a Boundary path.
 */
export const canDeleteField = (target: EditTarget): boolean =>
  target.kind === "decision" || target.kind === "policy" || target.kind === "boundary";

/**
 * The editable decisions of an item with their keys, in stored order: the coordinator's own, not
 * the records of answers or discussion requests.
 * @param item The item.
 * @returns Each decision and its key.
 */
export const editableDecisions = (item: Item): { entry: Item["decided"][number]; key: string }[] =>
  item.decided.flatMap((entry, index) =>
    isEditableDecision(entry) ? [{ entry, key: decisionKey(entry, index) }] : [],
  );

/**
 * A field's current source, Markdown or plain text, to open the editor with; "" for an empty
 * focus, and undefined when the record or entry is gone.
 * @param backlog The shown domain's document.
 * @param target The field.
 * @returns The text.
 */
export const editSource = (backlog: Backlog, target: EditTarget): string | undefined => {
  switch (target.kind) {
    case "item": {
      const item = backlog.items.find((entry) => entry.id === target.id);
      if (item === undefined) return undefined;
      return target.field === "title"
        ? item.title
        : proseSource(item.outcome, item.outcomeMarkdown);
    }
    case "decision": {
      const item = backlog.items.find((entry) => entry.id === target.id);
      const found = item?.decided.find((entry, index) => decisionKey(entry, index) === target.key);
      return found === undefined ? undefined : proseSource(found.text, found.markdown);
    }
    case "finding": {
      const finding = backlog.findings.find((entry) => entry.id === target.id);
      if (finding === undefined) return undefined;
      if (target.field === "title") return finding.title;
      return target.field === "detail"
        ? proseSource(finding.detail, finding.detailMarkdown)
        : proseSource(finding.outcome, finding.outcomeMarkdown);
    }
    case "policy": {
      const policy = backlog.policies.find((entry) => entry.id === target.id);
      return policy === undefined ? undefined : proseSource(policy.text, policy.markdown);
    }
    case "focus":
      return proseSource(backlog.focus, backlog.focusMarkdown);
    case "boundary":
      return backlog.boundary[target.list].includes(target.path) ? target.path : undefined;
  }
};

/**
 * Build the CLI call behind an editor's Save: `item edit`, `finding edit`, `backlog policy
 * replace`, `backlog focus --md` or `backlog boundary replace`. Titles go as plain text, every
 * other field as Markdown. Each value rides in its flag (`--md=<value>`), since the CLI reads a
 * separate value that starts with a dash, such as a Markdown list, as a flag. It runs as
 * `dismissCommand` does, so the CLI records the change for the coordinator's watcher.
 * @param home The user's home directory.
 * @param domain The record's domain.
 * @param target The field.
 * @param value The editor's text.
 * @returns The program and its arguments for exec.
 */
export const editCommand = (
  home: string,
  domain: string,
  target: EditTarget,
  value: string,
): { command: string; args: string[] } => {
  switch (target.kind) {
    case "item":
      return panelCli(home, [
        "item",
        "edit",
        "--domain",
        domain,
        `${target.field === "title" ? "--title" : "--outcome-md"}=${value}`,
        "--",
        target.id,
      ]);
    case "decision":
      return panelCli(home, [
        "item",
        "edit",
        "--domain",
        domain,
        "--decision",
        target.key,
        `--md=${value}`,
        "--",
        target.id,
      ]);
    case "finding":
      return panelCli(home, [
        "finding",
        "edit",
        "--domain",
        domain,
        `${target.field === "title" ? "--title" : `--${target.field}-md`}=${value}`,
        "--",
        target.id,
      ]);
    case "policy":
      return panelCli(home, [
        "backlog",
        "policy",
        "replace",
        "--domain",
        domain,
        `--md=${value}`,
        "--",
        target.id,
      ]);
    case "focus":
      return panelCli(home, ["backlog", "focus", "--domain", domain, `--md=${value}`]);
    case "boundary":
      return panelCli(home, [
        "backlog",
        "boundary",
        "replace",
        "--domain",
        domain,
        ...(target.list === "adjacent" ? ["--adjacent"] : []),
        "--",
        target.path,
        value.trim(),
      ]);
  }
};

/**
 * Build the CLI call behind a confirmed Delete: `item edit --decision <key> --remove`, `backlog
 * policy rm` or `backlog boundary rm`; undefined for a field that is not a list entry.
 * @param home The user's home directory.
 * @param domain The record's domain.
 * @param target The field.
 * @returns The program and its arguments for exec.
 */
export const deleteCommand = (
  home: string,
  domain: string,
  target: EditTarget,
): { command: string; args: string[] } | undefined => {
  switch (target.kind) {
    case "decision":
      return panelCli(home, [
        "item",
        "edit",
        "--domain",
        domain,
        "--decision",
        target.key,
        "--remove",
        "--",
        target.id,
      ]);
    case "policy":
      return panelCli(home, ["backlog", "policy", "rm", "--domain", domain, "--", target.id]);
    case "boundary":
      return boundaryCommand(home, domain, "rm", target.path, false);
    default:
      return undefined;
  }
};

/**
 * Build the `coordinate finding close --dismissed` call behind a finding's Dismiss. It runs as
 * `dismissCommand` does.
 * @param home The user's home directory.
 * @param domain The finding's domain.
 * @param id The finding id.
 * @returns The program and its arguments for exec.
 */
export const dismissFindingCommand = (
  home: string,
  domain: string,
  id: string,
): { command: string; args: string[] } =>
  panelCli(home, [
    "finding",
    "close",
    "--domain",
    domain,
    "--dismissed",
    "--outcome",
    DISMISS_FINDING_OUTCOME,
    "--",
    id,
  ]);

/**
 * An answer being written on an item's detail: the option picked, a text answer or note, and the
 * run recording it. `key` names the domain, item and question, so a new ask starts a fresh draft.
 */
export type AnswerDraft = {
  key: string;
  choice: string | undefined;
  discuss: boolean;
  text: string;
  note: string;
  busy: boolean;
  error: string | undefined;
};

/**
 * The key a draft belongs to.
 * @param domain The domain.
 * @param item The item, which has an ask.
 * @param ask The item's ask.
 * @returns The key.
 */
export const draftKey = (domain: string, item: Item, ask: Ask): string =>
  `${domain}\0${item.id}\0${ask.id ?? questionOf(ask)}`;

/**
 * Inline Markdown made safe to render as one line: whitespace runs, line breaks included, become
 * one space, and a leading block marker (heading, quote, list, fence, table, break) is escaped, so
 * the native Markdown view draws a single paragraph.
 * @param markdown The inline Markdown source.
 * @returns The source to render.
 */
export const inlineMarkdown = (markdown: string): string => {
  const line = markdown.replace(/\s+/g, " ").trim();
  if (/^\d+[.)](?: |$)/.test(line)) return line.replace(/^(\d+)([.)])/, "$1\\$2");
  const block = /^(?:#|>|[-+*](?: |$)|```|~~~|\|)/.test(line) || /^([-*_])(?: ?\1){2,}$/.test(line);
  return block ? `\\${line}` : line;
};

/**
 * Inline Markdown read as plain text, for a truncated one-line caption that cannot hold rich
 * text: links keep their text, and code and emphasis marks drop.
 * @param markdown The inline Markdown source.
 * @returns Plain text.
 */
export const markdownPlain = (markdown: string): string =>
  markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?!\s)(.+?)\*(?!\w)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The scheme of an in-panel link to a backlog record. It is not http(s), so the host's own URL
 * opening refuses it when no handler takes the click.
 */
export const ID_LINK_SCHEME = "coordinate-panel";

/**
 * Every item, finding and policy id in a backlog, closed records included.
 * @param backlog The shown domain's backlog.
 * @returns The ids.
 */
export const backlogIds = (backlog: Backlog): Set<string> =>
  new Set([
    ...backlog.items.map((item) => item.id),
    ...backlog.findings.map((finding) => finding.id),
    ...backlog.policies.map((policy) => policy.id),
  ]);

const RECORD_ID = /^[ifp][1-9][0-9]*/;
const ID_CHAR = /[A-Za-z0-9_-]/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const BARE_URL = /(?:https?:\/\/|www\.)[^\s<]*/y;
const AUTOLINK = /<[A-Za-z][A-Za-z0-9+.-]*:[^\s<>]*>/y;
const MARKDOWN_PUNCTUATION = /[!-/:-@[-`{-~]/;
const idLink = (label: string, id: string): string => `[${label}](${ID_LINK_SCHEME}:${id})`;

// Index matching brackets once, respecting the same escapes as the Markdown scanner.
const bracketEnds = (source: string): Map<number, number> => {
  const ends = new Map<number, number>();
  const square: number[] = [];
  const round: number[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\") index += 1;
    else if (char === "[") square.push(index);
    else if (char === "(") round.push(index);
    else if (char === "]" || char === ")") {
      const start = (char === "]" ? square : round).pop();
      if (start !== undefined) ends.set(start, index + 1);
    }
  }
  return ends;
};

// For each backtick run, index the next run of exactly the same length.
const tickRuns = (source: string): Map<number, { length: number; close: number }> => {
  const runs: { start: number; length: number }[] = [];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "`") continue;
    const start = index;
    while (source[index + 1] === "`") index += 1;
    runs.push({ start, length: index - start + 1 });
  }
  const next = new Map<number, number>();
  const result = new Map<number, { length: number; close: number }>();
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    result.set(run.start, { length: run.length, close: next.get(run.length) ?? -1 });
    next.set(run.length, run.start);
  }
  return result;
};

// Index valid HTML tag endings at the first angle bracket after each opening bracket.
const htmlTagEnds = (source: string): Map<number, number> => {
  const ends = new Map<number, number>();
  let previousAngle = -1;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char !== "<" && char !== ">") continue;
    if (char === ">" && previousAngle !== -1) {
      const name = source[previousAngle + 1] === "/" ? previousAngle + 2 : previousAngle + 1;
      const first = source[name];
      if (first !== undefined && /[A-Za-z]/.test(first)) ends.set(previousAngle, index + 1);
    }
    previousAngle = index;
  }
  return ends;
};

// Whether the text at an index continues a token: an id character, or an escaped "-" or "_",
// which an earlier pass or the author wrote as "\-" or "\_".
const joins = (source: string, index: number): boolean => {
  const char = source[index];
  if (char === undefined) return false;
  if (ID_CHAR.test(char)) return true;
  return char === "\\" && /[-_]/.test(source[index + 1] ?? "");
};

// The known id starting at an index, when it is a whole token.
const idAt = (source: string, index: number, known: ReadonlySet<string>): string | undefined => {
  if (index > 0 && ID_CHAR.test(source[index - 1]!)) return undefined;
  const id = RECORD_ID.exec(source.slice(index, index + 12))?.[0];
  if (id === undefined || joins(source, index + id.length) || !known.has(id)) return undefined;
  return id;
};

// One run of text outside fenced code. A whole-token known id becomes a link. In Markdown,
// constructs that carry their own meaning (escapes, code spans, links, autolinks, HTML, bare
// URLs) pass through; in plain text every other ASCII punctuation mark is escaped.
const linkRun = (
  source: string,
  known: ReadonlySet<string>,
  markdown: boolean,
): { text: string; linked: boolean } => {
  let out = "";
  let linked = false;
  let index = 0;
  const brackets = markdown ? bracketEnds(source) : new Map<number, number>();
  const ticksByStart = markdown
    ? tickRuns(source)
    : new Map<number, { length: number; close: number }>();
  const tagsByStart = markdown ? htmlTagEnds(source) : new Map<number, number>();
  while (index < source.length) {
    const char = source[index]!;
    const id =
      char === "i" || char === "f" || char === "p" ? idAt(source, index, known) : undefined;
    if (id !== undefined) {
      out += idLink(id, id);
      linked = true;
      index += id.length;
      continue;
    }
    if (!markdown) {
      out += MARKDOWN_PUNCTUATION.test(char) ? `\\${char}` : char;
      index += 1;
      continue;
    }
    if (char === "\\") {
      out += source.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (char === "`") {
      const run = ticksByStart.get(index)!;
      const ticks = source.slice(index, index + run.length);
      const close = run.close;
      if (close === -1) {
        out += ticks;
        index += ticks.length;
        continue;
      }
      const span = source.slice(index, close + ticks.length);
      const inner = source.slice(index + ticks.length, close).trim();
      if (RECORD_ID.exec(inner)?.[0] === inner && known.has(inner)) {
        out += idLink(span, inner);
        linked = true;
      } else out += span;
      index = close + ticks.length;
      continue;
    }
    AUTOLINK.lastIndex = index;
    const autolink = char === "<" ? AUTOLINK.exec(source)?.[0] : undefined;
    const tagEnd = autolink === undefined ? tagsByStart.get(index) : undefined;
    if (autolink !== undefined) {
      out += autolink;
      index += autolink.length;
      continue;
    }
    if (tagEnd !== undefined) {
      out += source.slice(index, tagEnd);
      index = tagEnd;
      continue;
    }
    if (char === "[" || (char === "!" && source[index + 1] === "[")) {
      const textEnd = brackets.get(char === "!" ? index + 1 : index) ?? -1;
      const next = textEnd === -1 ? undefined : source[textEnd];
      const end =
        next === "("
          ? (brackets.get(textEnd) ?? -1)
          : next === "["
            ? (brackets.get(textEnd) ?? -1)
            : -1;
      if (end !== -1) {
        out += source.slice(index, end);
        index = end;
        continue;
      }
    }
    BARE_URL.lastIndex = index;
    const url =
      (char === "h" || char === "w") && !(index > 0 && ID_CHAR.test(source[index - 1]!))
        ? BARE_URL.exec(source)?.[0]
        : undefined;
    if (url !== undefined) {
      out += url;
      index += url.length;
      continue;
    }
    out += char;
    index += 1;
  }
  return { text: out, linked };
};

// Plain text as Markdown that renders as written: each line linked and escaped, leading spaces
// kept as no-break spaces, and a hard break between two non-blank lines.
const linkPlain = (source: string, known: ReadonlySet<string>): string | undefined => {
  const lines = source.split("\n").map((line) => {
    const run = linkRun(line, known, false);
    return { ...run, text: run.text.replace(/^ +/, (spaces) => "\u{a0}".repeat(spaces.length)) };
  });
  if (!lines.some((line) => line.linked)) return undefined;
  return lines
    .map((line, index) => {
      if (index === 0) return line.text;
      const blank = line.text.trim() === "" || lines[index - 1]!.text.trim() === "";
      return (blank ? "\n" : "  \n") + line.text;
    })
    .join("");
};

/**
 * Turn each whole-token item, finding or policy id the shown domain knows (`i42`, `f13`,
 * `p8`) into an in-panel link: the one processor for plain and Markdown prose. A token joined
 * to letters, digits, `_` or `-` stays as it is, and so does an unknown id. In Markdown,
 * fenced code, links, autolinks, HTML and bare URLs are left alone, and an inline code span that
 * is exactly a known id links. Plain text comes back as Markdown that renders as written.
 * @param source The prose.
 * @param known The shown domain's ids.
 * @param markdown Whether the prose is Markdown.
 * @returns The Markdown to render, or undefined when no id was linked.
 */
export const linkIds = (
  source: string,
  known: ReadonlySet<string>,
  markdown: boolean,
): string | undefined => {
  if (known.size === 0) return undefined;
  if (!markdown) return linkPlain(source, known);
  const out: string[] = [];
  let prose: string[] = [];
  let linked = false;
  let fence: string | undefined;
  const flush = () => {
    if (prose.length === 0) return;
    const run = linkRun(prose.join("\n"), known, true);
    linked ||= run.linked;
    out.push(run.text);
    prose = [];
  };
  for (const line of source.split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      out.push(line);
      const closes =
        marker !== undefined &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trim() === marker;
      if (closes) fence = undefined;
      continue;
    }
    if (marker !== undefined) {
      flush();
      fence = marker;
      out.push(line);
      continue;
    }
    prose.push(line);
  }
  flush();
  return linked ? out.join("\n") : undefined;
};

/**
 * A prose field with the shown domain's ids linked: Markdown when any id links (plain text
 * converted as {@link linkIds} does), else the field as it was.
 * @param value The prose field.
 * @param known The shown domain's ids.
 * @returns The prose to render.
 */
export const linkProse = (value: Prose, known: ReadonlySet<string>): Prose => {
  const linked = linkIds(value.value, known, value.markdown);
  return linked === undefined ? value : { markdown: true, value: linked };
};

// An item, finding or policy id, or a blocker's `<domain>:<item id>` in another backlog.
const ID_LINK_URL = new RegExp(
  `^${ID_LINK_SCHEME}:(?://)?((?:[a-z0-9][a-z0-9._-]*:)?i[1-9][0-9]*|[fp][1-9][0-9]*)/?$`,
);

/**
 * A blocker as one line of Markdown: its ref linked (`<domain>:<id>` opens that domain's item),
 * then where it stands: the open item's status group, Done, Dismissed, Archived (its backlog no
 * longer holds it) or Not read (its backlog could not be read).
 * @param blocker The blocker's state.
 * @returns The Markdown.
 */
export const blockerMarkdown = (blocker: BlockerState): string =>
  `${idLink(blocker.ref, blocker.ref)} · ${blockerStateLabel(blocker)}`;

/**
 * Where a blocker stands: the open item's status group, Done, Dismissed, Archived (its backlog no
 * longer holds it) or Not read (its backlog could not be read).
 * @param blocker The blocker's state.
 * @returns The label.
 */
export const blockerStateLabel = (blocker: BlockerState): string =>
  blocker.state === "open"
    ? GROUP_LABELS[blocker.item?.status ?? "open"]
    : blocker.state === "archived"
      ? "Archived"
      : blocker.state === "unknown"
        ? "Not read"
        : GROUP_LABELS[blocker.state];

/**
 * A ref to an item waiting on another, linked as {@link blockerMarkdown} links a blocker.
 * @param ref The waiting item's ref.
 * @returns The Markdown link.
 */
export const refLink = (ref: string): string => idLink(ref, ref);

/**
 * The record an in-panel link opens.
 * @param url The URL a Markdown view reports for a clicked link.
 * @returns The item, finding or policy id (an item in another backlog as `<domain>:<id>`), or
 *   undefined for any other URL.
 */
export const idLinkTarget = (url: string): string | undefined => ID_LINK_URL.exec(url.trim())?.[1];

/**
 * Whether a clicked link is a web address the system browser may open.
 * @param url The URL.
 * @returns True for an absolute http or https URL with a host.
 */
export const isWebUrl = (url: string): boolean => /^https?:\/\/[^\s/]+/i.test(url);

/**
 * The draft for a key: the one kept when it matches, else a fresh one with nothing picked, so
 * every answer is chosen before Answer records it.
 * @param key The draft key.
 * @param ask The ask being answered.
 * @param kept The draft the panel holds, if any.
 * @returns The draft.
 */
export const draftFor = (key: string, ask: Ask, kept: AnswerDraft | undefined): AnswerDraft =>
  kept?.key === key
    ? kept
    : {
        key,
        choice: undefined,
        discuss: false,
        text: "",
        note: "",
        busy: false,
        error: undefined,
      };

/**
 * What Answer records: Discuss, the picked option, or typed text when no option is picked.
 * Typed text is a note when an option or Discuss is picked.
 * @param draft The draft.
 * @returns The answer, or undefined when there is none yet.
 */
export const chosenAnswer = (draft: AnswerDraft): string | undefined => {
  const text = draft.text.trim();
  if (draft.discuss) return "Discuss";
  return draft.choice === undefined ? (text === "" ? undefined : text) : draft.choice;
};

/**
 * What a failed answer run says, for the panel to show as it is.
 * @param result The exec result, with a non-zero code.
 * @returns The CLI's own message, or its exit code when it printed nothing.
 */
export const answerFailure = (result: { code: number; stdout: string; stderr: string }): string =>
  result.stderr.trim() || result.stdout.trim() || `coordinate exited ${result.code}`;

/**
 * The Lists row and page name for the watcher events not yet delivered to the coordinator.
 */
export const OUTBOX_LABEL = "Outbox";

/**
 * The Lists row and page name for the domain wiki's pages.
 */
export const WIKI_LABEL = "Wiki";

/**
 * The Lists row and page name for the domain's retros.
 */
export const RETROS_LABEL = "Retros";

/**
 * The Lists row and page name for the PRs the domain is subscribed to.
 */
export const SUBSCRIPTIONS_LABEL = "Subscriptions";

/**
 * One PR subscription as the Subscriptions page lists it.
 */
export type SubscriptionRow = {
  pr: string;
  /** Made by an item link and removed with its last open item; false for a manual subscribe. */
  linked: boolean;
  /** The ids of the items linking this PR, in backlog order. */
  items: string[];
};

/**
 * The PRs the domain is subscribed to, in subscription order, each with the items linking it.
 * A ref matches an item's link ignoring case, as GitHub's do.
 * @param backlog The shown domain's backlog.
 * @returns The rows; empty for a document with no subscriptions.
 */
export const subscriptionList = (backlog: Backlog): SubscriptionRow[] =>
  (backlog.prSubscriptions ?? []).map((entry) => ({
    pr: entry.pr,
    linked: entry.linked === true,
    items: backlog.items
      .filter((item) =>
        (item.prs ?? []).some((ref) => ref.toLowerCase() === entry.pr.toLowerCase()),
      )
      .map((item) => item.id),
  }));

/**
 * One pull request an item links, as its row badge shows it.
 */
export type PrLink = {
  /** The linked ref, such as `github.com/owner/repo#123`. */
  ref: string;
  /** The badge text, such as `#123`. */
  label: string;
  /** The ref as `owner/repo#123`, for the stack menu. */
  short: string;
  /** The PR's title, when `pr list --json` reported one. */
  title?: string;
  /** The web page the badge opens. */
  url: string;
  /** The PR's latest known state, when `pr list --json` reported one. */
  state?: PrState;
  /** True when the PR is a draft, so an open one shows muted instead of green. */
  draft?: boolean;
};

/** A pull request's state as the forge reports it. */
export type PrState = "open" | "merged" | "closed";

/** The latest known status of one subscribed PR, as `coordinate pr list --json` reports it. */
export type PrStatus = {
  state: PrState;
  url: string;
  draft?: boolean;
  title?: string;
  watch?: PrWatch;
};

/** The watcher's check state for one PR, from `pr list --json`; every field is absent when unknown. */
export type PrWatch = {
  /** When it was last checked, in epoch milliseconds. */
  checkedAt?: number;
  /** When the watcher will check it next, in epoch milliseconds; past means due now. */
  nextAt?: number;
  /** Why it is paced so, such as "pending checks" or "not polled: merged". */
  reason?: string;
};

const spanText = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under 1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
};

/** The pace reason of an item idle for an hour, which the panel shows as a snooze icon. */
const IDLE_REASON = "idle item (hourly)";

/** The pace reason of a PR a live event listener holds, which the panel shows as "live" in place of its next check. */
const LIVE_REASON = "listening";

/**
 * A subscription's watch state, computed from absolute times so it stays current at each render.
 * `text` is the compact line shown on the PR's row ("4m ago · next 11m", "due now" once the time
 * has passed, then the pace reason; the plain "watching" and the idle reason are left out, the
 * latter shown as `idle`), and `full` the whole sentence for the hover ("checked 4m ago · next in
 * 11m · quiet").
 * @param watch The PR's watch state.
 * @param now Epoch milliseconds.
 * @returns The line, or undefined when there is nothing to show.
 */
export const prWatchLine = (
  watch: PrWatch | undefined,
  now: number,
): { text: string; full: string; idle: boolean } | undefined => {
  if (watch === undefined) return undefined;
  const idle = watch.reason === IDLE_REASON;
  const live = watch.reason === LIVE_REASON;
  const reason =
    watch.reason === undefined || watch.reason === "watching" || live ? [] : [watch.reason];
  const checked =
    watch.checkedAt === undefined
      ? undefined
      : now - watch.checkedAt < 60_000
        ? "just now"
        : `${spanText(now - watch.checkedAt)} ago`;
  const next =
    watch.nextAt === undefined || live
      ? undefined
      : watch.nextAt <= now
        ? "due now"
        : spanText(watch.nextAt - now);
  const compact = [
    ...(checked === undefined ? [] : [checked]),
    ...(next === undefined ? [] : [next === "due now" ? next : `next ${next}`]),
    ...(live ? ["live"] : []),
    ...(idle ? [] : reason),
  ];
  const full = [
    ...(checked === undefined ? [] : [`checked ${checked}`]),
    ...(next === undefined ? [] : [next === "due now" ? next : `next in ${next}`]),
    ...(live ? ["listening for events"] : []),
    ...reason,
  ];
  return full.length === 0
    ? undefined
    : { text: compact.join(" · "), full: full.join(" · "), idle };
};

const PR_REF = /^([^/\s]+)\/([^/\s]+)\/([^/\s#]+)#(\d+)$/;

// `owner/repo#n` for a PR ref, or the ref itself when it has another shape.
const prShort = (ref: string): string => {
  const match = PR_REF.exec(ref);
  return match === null ? ref : `${match[2]}/${match[3]}#${match[4]}`;
};

/**
 * The web page of a linked pull request: the matching subscription's last seen status URL when it
 * has a web one (the ref matches ignoring case, as `subscriptionList` does), else one derived from
 * the ref, `/pull/` on github.com and `/pulls/` on any other host (Forgejo).
 * @param backlog The shown domain's backlog.
 * @param ref A `host/owner/repo#number` ref.
 * @returns The URL, or undefined for a ref of another shape.
 */
export const prUrl = (backlog: Backlog, ref: string): string | undefined => {
  const known = (backlog.prSubscriptions ?? []).find(
    (entry) => entry.pr.toLowerCase() === ref.toLowerCase(),
  )?.baseline?.status?.url;
  if (known !== undefined && isWebUrl(known)) return known;
  const match = PR_REF.exec(ref);
  if (match === null) return undefined;
  const [, host, owner, repo, number] = match;
  return `https://${host}/${owner}/${repo}/${host.toLowerCase() === "github.com" ? "pull" : "pulls"}/${number}`;
};

/**
 * The page a PR ref opens: the fresh status URL from `pr list --json` when it is a web URL, else
 * {@link prUrl}.
 * @param backlog The shown domain's backlog.
 * @param ref A `host/owner/repo#number` ref.
 * @param statuses The latest known status by lowercased ref.
 * @returns The URL, or undefined for a ref of another shape.
 */
export const prRefUrl = (
  backlog: Backlog,
  ref: string,
  statuses: ReadonlyMap<string, PrStatus> = new Map(),
): string | undefined => {
  const status = statuses.get(ref.toLowerCase());
  return status !== undefined && isWebUrl(status.url) ? status.url : prUrl(backlog, ref);
};

/**
 * A PR ref as a Markdown link to its page, the ref as the visible text.
 * @param ref The ref.
 * @param url The page it opens, or undefined to leave the ref as plain escaped text.
 * @returns The Markdown.
 */
export const prRefMarkdown = (ref: string, url: string | undefined): string => {
  const text = ref.replace(/[!-/:-@[-`{-~]/g, "\\$&");
  if (url === undefined) return text;
  return `[${text}](${url.replace(/[\s()]/g, (char) => encodeURIComponent(char))})`;
};

/**
 * The pull requests an item links, in link order, each with its badge text and page.
 * @param backlog The shown domain's backlog.
 * @param item The item.
 * @returns The links; empty for an item with none, and a ref of another shape is skipped.
 */
export const itemPrLinks = (
  backlog: Backlog,
  item: Item,
  statuses: ReadonlyMap<string, PrStatus> = new Map(),
): PrLink[] =>
  (item.prs ?? []).flatMap((ref) => {
    const status = statuses.get(ref.toLowerCase());
    const url = prRefUrl(backlog, ref, statuses);
    if (url === undefined) return [];
    return [
      {
        ref,
        label: `#${ref.slice(ref.lastIndexOf("#") + 1)}`,
        short: prShort(ref),
        url,
        ...(status?.title === undefined ? {} : { title: status.title }),
        ...(status === undefined ? {} : { state: status.state }),
        ...(status?.draft === true ? { draft: true } : {}),
      },
    ];
  });

/**
 * Build the read of a domain's PR subscriptions, with their latest known status, through the
 * Coordinate CLI.
 * @param home The user's home directory.
 * @param domain The domain shown.
 * @returns The program and its arguments for exec.
 */
export const prListCommand = (home: string, domain: string) =>
  panelCli(home, ["pr", "list", "--domain", domain, "--json"]);

const isoTime = (value: unknown): number | undefined => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
};

/**
 * Parse the JSON printed by `coordinate pr list --json`.
 * @param text The CLI's stdout.
 * @returns Each subscription's latest status by lowercased ref, or undefined when the output is
 * invalid. An entry with no usable status is left out.
 */
export const prListOutput = (text: string): Map<string, PrStatus> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const statuses = new Map<string, PrStatus>();
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.pr !== "string" || !isRecord(entry.status)) continue;
    const { state, url, draft } = entry.status;
    // The fresh status's title, else the baseline's.
    const title = [
      entry.status.title,
      isRecord(entry.baseline) && isRecord(entry.baseline.status)
        ? entry.baseline.status.title
        : undefined,
    ].find((candidate) => typeof candidate === "string" && candidate !== "");
    if (state !== "open" && state !== "merged" && state !== "closed") continue;
    const checkedAt = isoTime(entry.lastCheckedAt);
    const nextAt = isoTime(entry.nextCheckAt);
    const reason = typeof entry.paceReason === "string" ? entry.paceReason : undefined;
    const watch: PrWatch = {
      ...(checkedAt === undefined ? {} : { checkedAt }),
      ...(nextAt === undefined ? {} : { nextAt }),
      ...(reason === undefined ? {} : { reason }),
    };
    statuses.set(entry.pr.toLowerCase(), {
      state,
      url: typeof url === "string" ? url : "",
      ...(draft === true ? { draft } : {}),
      ...(typeof title === "string" && title !== "" ? { title } : {}),
      ...(Object.keys(watch).length === 0 ? {} : { watch }),
    });
  }
  return statuses;
};

/**
 * Each retro status's name on the Retros page.
 */
export const RETRO_STATUS_LABELS: Readonly<Record<RetroStatus, string>> = {
  running: "Running",
  done: "Done",
  dismissed: "Dismissed",
};

/**
 * The retros the Retros page lists, newest first, and how many are still running (the Lists
 * row's count). A document from before retros has none.
 * @param backlog The shown domain's backlog.
 * @returns The retros and the running count.
 */
export const retroList = (backlog: Backlog): { retros: Retro[]; running: number } => {
  // Copy-then-reverse, not toReversed: the mod's lib lacks ES2023.
  // oxlint-disable-next-line unicorn/no-array-reverse -- reverses a fresh copy; see above.
  const retros = [...(backlog.retros ?? [])].reverse();
  return { retros, running: retros.filter((retro) => retro.status === "running").length };
};

/**
 * A retro's subject as prose whose ids the panel links: the item it reviews and the delegate
 * session it reviews, whichever it names.
 * @param retro The retro.
 * @returns Such as `Reviews i3, session s-1`.
 */
export const retroSubjectText = (retro: Retro): string =>
  `Reviews ${[retro.item, retro.session === undefined ? undefined : `session ${retro.session}`]
    .filter((part) => part !== undefined)
    .join(", ")}`;

/**
 * One domain wiki page as `coordinate wiki list --json` reports it: its frontmatter, with each
 * cover's repo slug or root folder as `place`.
 */
export type WikiPage = {
  name: string;
  description: string;
  type: string;
  created: string;
  updated: string;
  covers: { place: string; globs: string[] }[];
  sources: string[];
  supersedes: string[];
};

/**
 * One item waiting in a domain's capacity queue, as `coordinate queue show --json` reports it:
 * its target machine, enqueue order, and 1-based place in that machine's queue.
 */
export type QueuedEntry = { item: string; machine: string; order: number; position: number };

/**
 * One watcher event queued for the coordinator but not yet delivered, as
 * `coordinate watch outbox --json` reports it. A field holds one string or a list of them.
 */
export type OutboxEvent = {
  id: string;
  kind: string;
  attrs: Record<string, string>;
  fields: Record<string, string | string[]>;
  text: string;
};

/**
 * Build the read of a domain's capacity queue through the Coordinate CLI.
 * @param home The user's home directory.
 * @param domain The domain shown.
 * @returns The program and its arguments for exec.
 */
export const queueShowCommand = (home: string, domain: string) =>
  panelCli(home, ["queue", "show", "--domain", domain, "--json"]);

/** Build the batched periodic panel snapshot read through the Coordinate CLI. */
export const panelSnapshotCommand = (home: string, domain?: string) =>
  panelCli(home, [
    "panel",
    "snapshot",
    "--json",
    ...(domain === undefined ? [] : ["--domain", domain]),
  ]);

/** Legacy read retained for callers outside the panel snapshot path. */
export const attentionCommand = (home: string) => panelCli(home, ["attention", "--json"]);

export type PanelSnapshot = {
  attention: AttentionSummary | undefined;
  queue: QueuedEntry[] | undefined;
  outbox: OutboxEvent[] | undefined;
  wiki: WikiPage[] | undefined;
};

const snapshotSource = (value: unknown): unknown | undefined =>
  isRecord(value) && value.ok === true ? value.data : undefined;

/** Parse valid sources independently so one unavailable source cannot hide another. */
export const panelSnapshotOutput = (text: string, domain?: string): PanelSnapshot | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value) || !Array.isArray(value.domains) || value.domains.length > 1)
      return undefined;
    const entry = value.domains[0];
    if (entry !== undefined && (!isRecord(entry) || typeof entry.domain !== "string"))
      return undefined;
    if (domain !== undefined && (!isRecord(entry) || entry.domain !== domain)) return undefined;
    const attentionData = snapshotSource(value.attention);
    const attention =
      attentionData === undefined
        ? undefined
        : parseAttentionSummary(JSON.stringify(attentionData));
    if (entry === undefined)
      return { attention, queue: undefined, outbox: undefined, wiki: undefined };
    const actualDomain = entry.domain as string;
    const queueData = snapshotSource(entry.queue);
    const outboxData = snapshotSource(entry.outbox);
    const wikiData = snapshotSource(entry.wiki);
    return {
      attention,
      queue:
        queueData === undefined ? undefined : queueOutput(JSON.stringify(queueData), actualDomain),
      outbox:
        outboxData === undefined
          ? undefined
          : outboxOutput(JSON.stringify(outboxData), actualDomain),
      wiki:
        wikiData === undefined ? undefined : wikiListOutput(JSON.stringify(wikiData), actualDomain),
    };
  } catch {
    return undefined;
  }
};

/**
 * Build the read of a domain's undelivered watcher events through the Coordinate CLI.
 * @param home The user's home directory.
 * @param domain The domain shown.
 * @returns The program and its arguments for exec.
 */
export const outboxShowCommand = (home: string, domain: string) =>
  panelCli(home, ["watch", "outbox", "--domain", domain, "--json"]);

/**
 * Build the read of a domain wiki's pages through the Coordinate CLI.
 * @param home The user's home directory.
 * @param domain The domain shown.
 * @returns The program and its arguments for exec.
 */
export const wikiListCommand = (home: string, domain: string) =>
  panelCli(home, ["wiki", "list", "--domain", domain, "--json"]);

/**
 * Build the read of one domain wiki page's body through the Coordinate CLI.
 * @param home The user's home directory.
 * @param domain The domain shown.
 * @param name The page.
 * @returns The program and its arguments for exec.
 */
export const wikiShowCommand = (home: string, domain: string, name: string) =>
  panelCli(home, ["wiki", "show", "--domain", domain, "--json", "--", name]);

const ITEM_ID = /^i[1-9][0-9]*$/;
const isPositive = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;
const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");

// The CLI's JSON for one domain: an object naming that domain, with its list under `key`.
const domainList = (text: string, domain: string, key: string): unknown[] | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.domain !== domain || !Array.isArray(parsed[key]))
      return undefined;
    return parsed[key] as unknown[];
  } catch {
    return undefined;
  }
};

/**
 * Parse and validate the JSON printed by `coordinate queue show --json`.
 * @param text The CLI's stdout.
 * @param domain The domain that was asked for.
 * @returns The entries in enqueue order, or undefined when the output is invalid or another domain's.
 */
export const queueOutput = (text: string, domain: string): QueuedEntry[] | undefined => {
  const entries = domainList(text, domain, "entries");
  if (entries === undefined) return undefined;
  const parsed: QueuedEntry[] = [];
  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      typeof entry.item !== "string" ||
      !ITEM_ID.test(entry.item) ||
      typeof entry.machine !== "string" ||
      entry.machine === "" ||
      !isPositive(entry.order) ||
      !isPositive(entry.position)
    )
      return undefined;
    parsed.push({
      item: entry.item,
      machine: entry.machine,
      order: entry.order,
      position: entry.position,
    });
  }
  return parsed;
};

/**
 * Parse and validate the JSON printed by `coordinate watch outbox --json`.
 * @param text The CLI's stdout.
 * @param domain The domain that was asked for.
 * @returns The pending events, oldest first, or undefined when the output is invalid or another domain's.
 */
export const outboxOutput = (text: string, domain: string): OutboxEvent[] | undefined => {
  const events = domainList(text, domain, "events");
  if (events === undefined) return undefined;
  const parsed: OutboxEvent[] = [];
  for (const event of events) {
    if (
      !isRecord(event) ||
      typeof event.id !== "string" ||
      event.id === "" ||
      typeof event.kind !== "string" ||
      event.kind === "" ||
      typeof event.text !== "string" ||
      !isStringRecord(event.attrs) ||
      !isRecord(event.fields)
    )
      return undefined;
    const fields: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(event.fields)) {
      if (typeof value === "string") fields[name] = value;
      else if (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
        fields[name] = [...value];
      else return undefined;
    }
    parsed.push({
      id: event.id,
      kind: event.kind,
      attrs: { ...event.attrs },
      fields,
      text: event.text,
    });
  }
  return parsed;
};

export const unreachableOutput = (text: string, domain: string): string[] | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.domain !== domain) return undefined;
    const unreachable = parsed.unreachable;
    return unreachable === undefined
      ? []
      : Array.isArray(unreachable) && unreachable.every((name) => typeof name === "string")
        ? [...new Set(unreachable)]
        : undefined;
  } catch {
    return undefined;
  }
};

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

// One cover as the CLI writes it: a repo slug or a root folder, and its globs.
const coverOf = (value: unknown): WikiPage["covers"][number] | undefined => {
  if (!isRecord(value) || !isStrings(value.globs)) return undefined;
  const place = isText(value.repo) ? value.repo : isText(value.root) ? value.root : undefined;
  return place === undefined ? undefined : { place, globs: [...value.globs] };
};

/**
 * Parse and validate the JSON printed by `coordinate wiki list --json`.
 * @param text The CLI's stdout.
 * @param domain The domain that was asked for.
 * @returns The pages in index order, or undefined when the output is invalid or another domain's.
 */
export const wikiListOutput = (text: string, domain: string): WikiPage[] | undefined => {
  const pages = domainList(text, domain, "pages");
  if (pages === undefined) return undefined;
  const parsed: WikiPage[] = [];
  for (const page of pages) {
    if (
      !isRecord(page) ||
      !isText(page.name) ||
      !isText(page.description) ||
      !isText(page.type) ||
      !isText(page.created) ||
      !isText(page.updated) ||
      !Array.isArray(page.covers) ||
      !isStrings(page.sources) ||
      !isStrings(page.supersedes)
    )
      return undefined;
    const covers = page.covers.map(coverOf);
    if (covers.some((cover) => cover === undefined)) return undefined;
    parsed.push({
      name: page.name,
      description: page.description,
      type: page.type,
      created: page.created,
      updated: page.updated,
      covers: covers as WikiPage["covers"],
      sources: [...page.sources],
      supersedes: [...page.supersedes],
    });
  }
  return parsed;
};

/**
 * Parse and validate the JSON printed by `coordinate wiki show --json`.
 * @param text The CLI's stdout.
 * @param domain The domain that was asked for.
 * @param name The page that was asked for.
 * @returns The page's Markdown body, or undefined when the output is invalid or another page's.
 */
export const wikiShowOutput = (text: string, domain: string, name: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      !isRecord(parsed) ||
      parsed.domain !== domain ||
      parsed.name !== name ||
      typeof parsed.body !== "string"
    )
      return undefined;
    return parsed.body;
  } catch {
    return undefined;
  }
};

/**
 * Where the coordinate CLI keeps shared state: `files` in the state folder (the panel reads those
 * files itself), or `herdr-doc` in the home Herdr core (the panel reads through the CLI).
 */
export type StateBackend = "files" | "herdr-doc";

/**
 * The state backend a coordinate config names; anything else, or no config, is `files`, as the
 * CLI reads it.
 * @param configText The config file's text, or null when absent.
 * @returns The backend.
 */
export const stateBackendOf = (configText: string | null): StateBackend => {
  if (configText === null) return "files";
  try {
    const parsed: unknown = JSON.parse(configText);
    return isRecord(parsed) && parsed.state_backend === "herdr-doc" ? "herdr-doc" : "files";
  } catch {
    return "files";
  }
};

/**
 * One domain as `backlog list --json --documents` gives it: its document as text (null when it
 * has none), why it could not be read, the terminal its lease names from this machine, and the
 * date each of its delegates' ended records names.
 */
export type ListedBacklog = {
  domain: string;
  text: string | null;
  unreadable: string | null;
  coordinator: string | null;
  coordinatorLive: boolean;
  ended: [string, string | null][];
};

/**
 * Build the read of every domain, or one, with its document, lease and ended records, through the
 * Coordinate CLI (the herdr-doc backend's read).
 * @param home The user's home directory.
 * @param domain Only this domain, or every domain when undefined.
 * @returns The program and its arguments for exec.
 */
export const backlogListCommand = (home: string, domain: string | undefined) =>
  panelCli(home, [
    "backlog",
    "list",
    "--json",
    "--documents",
    ...(domain === undefined ? [] : ["--domain", domain]),
  ]);

/**
 * Parse `backlog list --json --documents` output. Rows that are not well formed are left out.
 * @param text The CLI's stdout.
 * @returns The domains in the CLI's order, or undefined when the output is not a listing.
 */
export const backlogListOutput = (text: string): ListedBacklog[] | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.domains)) return undefined;
  return parsed.domains.flatMap((row): ListedBacklog[] => {
    if (!isRecord(row) || typeof row.domain !== "string") return [];
    const lease = isRecord(row.lease) ? row.lease : undefined;
    const ended = isRecord(row.ended) ? row.ended : {};
    return [
      {
        domain: row.domain,
        text:
          row.document === null || row.document === undefined ? null : JSON.stringify(row.document),
        unreadable: typeof row.unreadable === "string" ? row.unreadable : null,
        coordinator: typeof lease?.terminal === "string" ? lease.terminal : null,
        coordinatorLive: lease?.live === true,
        ended: Object.entries(ended).map(([session, at]) => [
          session,
          typeof at === "string" && at.length >= 10 ? at.slice(0, 10) : null,
        ]),
      },
    ];
  });
};

/**
 * The coordinator terminal Open coordinator focuses: the one the domain's lease names, while
 * Herdr lists it live here. A files-backend lease is always this machine's, so its bare address
 * is the terminal. With no lease, or its terminal not live, there is none.
 * @param leased The terminal the lease names from this machine, or null for none.
 * @param terminals Herdr's `terminals()`.
 * @returns The terminal address, or undefined.
 */
export const coordinatorTerminal = (
  leased: string | null,
  terminals: readonly Terminal[],
): string | undefined =>
  leased !== null && liveTerminals(terminals).some((terminal) => terminal.address === leased)
    ? leased
    : undefined;
