/**
 * The backlog document. This folder imports nothing outside itself, so the coordinate CLI and the
 * Herdr bundle share one copy. Keep it free of Node, Bun and Effect.
 */

/**
 * Reader contract version, independent of the document's shape version. Raise this, and mark each
 * document using the incompatible change with the new value, only when adding a status or required
 * field an older reader cannot handle. Compatible changes keep existing minimums unchanged.
 */
export const CURRENT_READER_VERSION = 2;

/**
 * The reader version a document holding retros requires: an older reader would leave a retro
 * delegate's record running when it ends, and its panel would not show retros at all.
 */
export const RETRO_READER_VERSION = 2;

const LEGACY_READER_VERSION = 1;

const isReaderVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * A refusal message for a document that requires a newer reader.
 * @param minimumReaderVersion Required reader version.
 * @returns A message with the update and watcher restart steps.
 */
export const readerVersionMessage = (minimumReaderVersion: number): string =>
  `this backlog requires coordinate reader version ${minimumReaderVersion}; update coordinate using the installation's update method, then re-arm the watcher with \`coordinate watch --arm\` (for Agent Toolkit installs, run \`atk sources update skills\`)`;

/**
 * The required reader version when it exceeds this reader's support. Documents from before this
 * contract default to version 1.
 * @param value Parsed document.
 * @returns The unsupported minimum, or undefined when this reader can read it.
 */
export const unsupportedReaderVersion = (value: unknown): number | undefined => {
  if (!isRecord(value)) return undefined;
  const minimumReaderVersion =
    value.minimumReaderVersion === undefined ? LEGACY_READER_VERSION : value.minimumReaderVersion;
  return isReaderVersion(minimumReaderVersion) && minimumReaderVersion > CURRENT_READER_VERSION
    ? minimumReaderVersion
    : undefined;
};

/**
 * Every item status, in routing order.
 */
export const ITEM_STATUSES = [
  "waiting-user",
  "answered",
  "building",
  "delegated",
  "in-review",
  "open",
  "parked",
  "done",
  "dismissed",
] as const;

/**
 * Where an item stands.
 */
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/**
 * The statuses `item update --status` may set from outside every Herdr terminal, as the Backlog
 * panel runs it, in the order the panel offers them. Delegated needs a delegate, waiting-user an
 * ask, and done and dismissed close through `item close`, so none of those is here.
 */
export const OUTSIDE_TERMINAL_STATUSES = [
  "open",
  "building",
  "in-review",
  "parked",
] as const satisfies readonly ItemStatus[];

/**
 * The statuses `item start` refuses: a closed item has nothing to start, and a delegated one is
 * already being worked.
 */
export const START_REFUSED_STATUSES = [
  "done",
  "dismissed",
  "delegated",
] as const satisfies readonly ItemStatus[];

/**
 * Whether the user may ask the coordinator to start an item (the Backlog panel's Start button).
 * @param item The item.
 * @returns True unless it is done, dismissed or delegated.
 */
export const canStartItem = (item: { status: ItemStatus }): boolean =>
  !START_REFUSED_STATUSES.some((status) => status === item.status);

/**
 * One item another item waits on: `domain` is undefined for the item's own backlog.
 */
export type BlockerRef = { domain: string | undefined; id: string };

const BLOCKER_REF = /^(?:([a-z0-9][a-z0-9._-]*):)?(i[1-9]\d*)$/;

/**
 * Read a blocker ref: `<id>` in the item's own backlog, or `<domain>:<id>` in another.
 * @param ref The ref as written.
 * @returns The domain and id, or undefined when it is not a ref.
 */
export const parseBlockerRef = (ref: string): BlockerRef | undefined => {
  const match = BLOCKER_REF.exec(ref.trim());
  return match === null ? undefined : { domain: match[1], id: match[2]! };
};

/**
 * A blocker ref as stored for an item in `domain`: the bare id for its own backlog.
 * @param ref The parsed ref.
 * @param domain The item's domain.
 * @returns The stored ref.
 */
export const blockerRefText = (ref: BlockerRef, domain: string): string =>
  ref.domain === undefined || ref.domain === domain ? ref.id : `${ref.domain}:${ref.id}`;

/**
 * Where a blocker stands: `open` while its item is not closed, `done` or `dismissed` once it
 * closes, `archived` when its backlog no longer holds it (only closed items leave a document),
 * and `unknown` when its backlog could not be read. Only `open` and `unknown` block.
 */
export type BlockerState = {
  ref: string;
  state: "open" | "done" | "dismissed" | "archived" | "unknown";
  item: Item | undefined;
};

/**
 * Each of an item's blockers with where it stands.
 * @param item The waiting item.
 * @param backlog The item's own backlog.
 * @param other Another domain's backlog, or undefined when it could not be read.
 * @returns One state per ref, in the item's order.
 */
export const blockerStates = (
  item: Pick<Item, "blockedBy">,
  backlog: Pick<Backlog, "domain" | "items">,
  other: (domain: string) => Pick<Backlog, "items"> | undefined = () => undefined,
): BlockerState[] =>
  (item.blockedBy ?? []).map((ref) => {
    const parsed = parseBlockerRef(ref);
    const domain = parsed?.domain ?? backlog.domain;
    const source = domain === backlog.domain ? backlog : other(domain);
    if (parsed === undefined || source === undefined)
      return { ref, state: "unknown", item: undefined };
    const found = source.items.find((entry) => entry.id === parsed.id);
    if (found === undefined) return { ref, state: "archived", item: undefined };
    return {
      ref,
      state: found.status === "done" || found.status === "dismissed" ? found.status : "open",
      item: found,
    };
  });

/**
 * Whether a blocker still holds its item back.
 * @param blocker The blocker's state.
 * @returns True while it is open or unreadable.
 */
export const isBlocking = (blocker: BlockerState): boolean =>
  blocker.state === "open" || blocker.state === "unknown";

/**
 * The other domains an item's blockers live in.
 * @param backlog The backlog.
 * @returns Each named domain other than the backlog's own, once.
 */
export const blockerDomains = (backlog: Pick<Backlog, "domain" | "items">): string[] => [
  ...new Set(
    backlog.items.flatMap((item) =>
      (item.blockedBy ?? []).flatMap((ref) => {
        const domain = parseBlockerRef(ref)?.domain;
        return domain === undefined || domain === backlog.domain ? [] : [domain];
      }),
    ),
  ),
];

/**
 * The items in `backlog` that wait on item `id` of `domain`.
 * @param backlog The backlog searched.
 * @param domain The blocker's domain.
 * @param id The blocker's id.
 * @returns The waiting items' refs as `domain` names them: a bare id from its own backlog.
 */
export const blockedItems = (
  backlog: Pick<Backlog, "domain" | "items">,
  domain: string,
  id: string,
): string[] =>
  backlog.items
    .filter((item) =>
      (item.blockedBy ?? []).some((ref) => {
        const parsed = parseBlockerRef(ref);
        return (
          parsed !== undefined && parsed.id === id && (parsed.domain ?? backlog.domain) === domain
        );
      }),
    )
    .map((item) => (backlog.domain === domain ? item.id : `${backlog.domain}:${item.id}`));

/**
 * A prose field as a reader shows it: Markdown when the record has the Markdown sibling, else the
 * deprecated plain text.
 */
export type Prose = { markdown: boolean; value: string };

/**
 * A prose field's shown form: its Markdown sibling when present, else its text, else null (also
 * for an empty discussion note).
 * @param text The deprecated plain text field.
 * @param markdown The Markdown sibling.
 * @returns What to show, or null when the record has neither.
 */
export const prose = (
  text: string | null | undefined,
  markdown: string | null | undefined,
): Prose | null => {
  if (typeof markdown === "string" && markdown !== "") return { markdown: true, value: markdown };
  if (typeof text === "string" && text !== "") return { markdown: false, value: text };
  return null;
};

/**
 * The shape a new finding's detail takes, named wherever a finding is written (`finding add`,
 * its help, the delegate outbox) so the Backlog panel's finding detail says enough to act on.
 */
export const FINDING_DETAIL_SHAPE =
  "Markdown with all four sections **What** (the problem or opportunity), **Where** (files, commands or screens), **Why it matters** and **Suggested fix**, plus evidence (a command, log path or commit) when there is one; keep each section to a line or two when the finding is small";

/**
 * The section labels a new finding's detail must carry, each as bold text (`**What**`, or
 * `**What:**`), in the order {@link FINDING_DETAIL_SHAPE} names them.
 */
export const FINDING_DETAIL_SECTIONS = [
  "What",
  "Where",
  "Why it matters",
  "Suggested fix",
] as const;

/**
 * Refuse a finding detail that lacks a required section. The one check behind `finding add`, the
 * MCP `finding_add` tool and the remote outbox's delivery, so every writer enforces the same rule.
 * @param detail The finding's detail (Markdown, or the deprecated plain text).
 * @returns Why the detail is refused, or undefined when it carries all four sections.
 */
export const findingDetailProblem = (detail: string): string | undefined => {
  const missing = FINDING_DETAIL_SECTIONS.filter(
    (section) => !new RegExp(`\\*\\*${section}:?\\*\\*`, "iu").test(detail),
  );
  return missing.length === 0
    ? undefined
    : `a finding's detail needs the sections ${FINDING_DETAIL_SECTIONS.map((section) => `**${section}**`).join(", ")}; missing ${missing.map((section) => `**${section}**`).join(", ")}`;
};

/**
 * A prose field's source, Markdown or text, for output that shows Markdown raw.
 * @param text The deprecated plain text field.
 * @param markdown The Markdown sibling.
 * @returns The shown source, or an empty string when the record has neither.
 */
export const proseSource = (
  text: string | null | undefined,
  markdown: string | null | undefined,
): string => prose(text, markdown)?.value ?? "";

/**
 * A dated item event, such as a decision or a discussion request: plain `text` (deprecated for
 * coordinator decisions, and the form answer and discussion events keep) or `markdown`, never both.
 */
export type Dated =
  | { text: string; markdown?: never; at: string; source?: "coordinator" | "user"; relayed?: true }
  | { text?: never; markdown: string; at: string; source?: "coordinator" | "user"; relayed?: true };

/**
 * Whether a dated entry records a discussion request rather than a decision or answer.
 * @param text The entry text; a Markdown decision has none.
 * @returns True for the reserved discussion event format.
 */
export const isDiscussion = (text: string | undefined): text is string =>
  text !== undefined && text.startsWith('Discuss "');

/**
 * Whether a decision records the answer to an ask, so the watcher can wake the coordinator on it.
 * @param text A decision's text; a Markdown decision has none.
 * @returns True for a decision `answerDecision` wrote.
 */
export const isAnswer = (text: string | undefined): text is string =>
  text !== undefined && /^Re ".*": /s.test(text);

/**
 * Whether the user may edit or delete a decision from the Backlog panel: a coordinator's decision,
 * not the record of an answer or a discussion request, which stay read-only.
 * @param entry The decision.
 * @returns True for a coordinator's decision.
 */
export const isEditableDecision = (entry: Dated): boolean =>
  !isAnswer(entry.text) && !isDiscussion(entry.text);

// FNV-1a over UTF-16 code units: no TextEncoder or crypto, so a Herdr mod computes the same value.
const fingerprint = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
};

/**
 * A decision's stable key for an edit or delete: its index in the stored `decided` list and a
 * fingerprint of its date and text, `<index>:<fingerprint>`. Decisions are dated by day, so the
 * fingerprint is what tells a stale key (the list shifted, or the entry changed) from a live one.
 * @param entry The decision.
 * @param index Its index in the item's stored `decided` list.
 * @returns The key.
 */
export const decisionKey = (entry: Dated, index: number): string =>
  `${index}:${fingerprint(`${entry.at}\n${entry.text ?? ""}\n${entry.markdown ?? ""}`)}`;

/**
 * A reusable policy recorded with its stable short id and date: `markdown`, or the deprecated plain
 * `text`, never both. `wiki` names the domain or shared wiki page that explains it, and is absent
 * when the policy cites none.
 */
export type Policy = { id: string; at: string; wiki?: string } & (
  | { text: string; markdown?: never }
  | { text?: never; markdown: string }
);

/**
 * A request to discuss an ask before the user decides it. `noteMarkdown` replaces `note`, which is
 * then empty.
 */
export type DiscussionRequest = { note: string; noteMarkdown?: string; at: string };

/**
 * A question that waits on the user, with the coordinator's recommendation and optional discussion
 * request. Each `...Markdown` field is the Markdown sibling of the deprecated text field it names;
 * a record holds one or the other. `questionMarkdown` is inline (one line); the others are blocks.
 * With `questionMarkdown` the record has no `question`; with another sibling its text is null.
 */
export type Ask = {
  id?: string;
  question?: string;
  questionMarkdown?: string;
  context: string | null;
  contextMarkdown?: string;
  options: string[];
  optionDetails?: string[];
  optionDetailsMarkdown?: string[];
  rec: string | null;
  recReason: string | null;
  recReasonMarkdown?: string;
  discuss: DiscussionRequest | null;
};

/**
 * The ask's question as a reader shows it, Markdown (inline) or text.
 * @param ask The ask.
 * @returns The question's source.
 */
export const questionOf = (ask: Ask): string => proseSource(ask.question, ask.questionMarkdown);

/**
 * A completed ask and the answer recorded at the time it was resolved. A free-text answer may be
 * inline `answerMarkdown` instead of `answer`; `noteMarkdown` replaces `note`, which is then null.
 */
export type AnsweredAsk = Ask & {
  answer?: string;
  answerMarkdown?: string;
  note: string | null;
  noteMarkdown?: string;
  answeredAt: string;
  relayed?: true;
};

/**
 * A delegate filed under an item. The session id is the stable key; no address is stored.
 */
export type DelegateRef = {
  name: string;
  session: string;
  branch: string | null;
  worktree: string | null;
  brief: string;
  report: string;
  /**
   * The Herdr machine the delegate runs on, absent for this machine; `worktree`, `brief` and
   * `report` are then paths on that machine.
   */
  machine?: string;
};

/**
 * The user's pending request that the coordinator start an item now, recorded by `item start`
 * with the request's ISO time and, when the user gave one with Start, the note's Markdown (also
 * kept as a decision). It clears when `item update` sets a status (even the current one) or an
 * ask, when a delegate is filed, and when the item closes.
 */
export type StartRequest = { at: string; noteMarkdown?: string };

/**
 * Which record field a pending edit changed: an item's or finding's `title` or `outcome`, an
 * item's `decision`, a finding's `detail`, a `policy`'s text, the domain's `focus`, or a path in
 * the `owned` or `adjacent` Boundary.
 */
export const EDIT_FIELDS = [
  "title",
  "outcome",
  "decision",
  "detail",
  "policy",
  "focus",
  "owned",
  "adjacent",
] as const;

/**
 * A field a pending edit names.
 */
export type EditField = (typeof EDIT_FIELDS)[number];

/**
 * A change the user made from outside every Herdr terminal (the Backlog panel), waiting for the
 * watcher to deliver it to the coordinator as an `edited` event, which then clears it. `record` is
 * the item, finding or policy id, `focus`, or `boundary`; `old` is the text before (null when the
 * field was empty) and `new` the text after, or null when the entry was deleted; `at` is the ISO
 * time. The id (`c<n>`) is never reused.
 */
export type RecordEdit = {
  id: string;
  record: string;
  field: EditField;
  old: string | null;
  new: string | null;
  at: string;
};

/**
 * One unit of work the domain tracks.
 */
export type Item = {
  id: string;
  title: string;
  status: ItemStatus;
  touches: string[];
  decided: Dated[];
  asks?: Ask[];
  /** Legacy single ask, migrated to asks when read. */
  ask: Ask | null;
  answered: AnsweredAsk[];
  due: string | null;
  delegates: DelegateRef[];
  createdAt: string;
  /**
   * When a write last changed this item (an ISO time), stamped by every item operation. Older
   * documents lack it; {@link itemUpdatedAtMs} then falls back to the newest dated entry. Absent
   * readers ignore it, so it needs no reader-version bump.
   */
  updatedAt?: string;
  closedAt: string | null;
  outcome: string | null;
  /**
   * The outcome as Markdown; the deprecated `outcome` is then null.
   */
  outcomeMarkdown?: string;
  /**
   * A pending start request; absent when there is none. Older documents never have it.
   */
  startRequested?: StartRequest;
  /**
   * The items this one waits on, as blocker refs ({@link parseBlockerRef}): `<id>` in this
   * backlog or `<domain>:<id>` in another. Resolved blockers stay listed; the item is blocked
   * while any is unresolved ({@link blockerStates}). Absent when it names none.
   */
  blockedBy?: string[];
  /**
   * The pull requests this item is linked to, as canonical refs (`host/owner/repo#number`, GitHub
   * hosts lowercased). While the item is open each is subscribed in this domain, and closing the
   * item unsubscribes those nothing else uses ({@link reconcilePrLinks}). Absent when it links none.
   */
  prs?: string[];
};

const PR_REF =
  /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;

/**
 * Whether a string is a canonical PR ref, `host/owner/repo#number`.
 * @param ref Candidate ref.
 * @returns True when it parses.
 */
export const isCanonicalPrRef = (ref: string): boolean => {
  const match = PR_REF.exec(ref);
  return (
    match !== null &&
    !match[1]!.includes("..") &&
    ![match[2], match[3]].some((part) => part === "." || part === "..") &&
    Number.isSafeInteger(Number(match[4]))
  );
};

/**
 * An issue or opportunity noticed outside an item's scope.
 */
export type Finding = {
  id: string;
  kind: "issue" | "opportunity";
  title: string;
  detail: string | null;
  /**
   * The detail as Markdown; the deprecated `detail` is then null.
   */
  detailMarkdown?: string;
  path: string | null;
  from: string | null;
  /**
   * Where the finding came from, such as `retro:<delegate>`. Findings without one omit it.
   */
  source?: string;
  /**
   * When it was added. Findings recorded before this field existed have none.
   */
  createdAt?: string;
  status: "open" | "acted" | "dismissed";
  asks?: Ask[];
  answered?: AnsweredAsk[];
  /**
   * Durable discussion requests, retained after the corresponding ask is answered.
   */
  discussions?: { text: string; at: string }[];
  closedAt: string | null;
  outcome: string | null;
  /**
   * The outcome as Markdown; the deprecated `outcome` is then null.
   */
  outcomeMarkdown?: string;
};

/**
 * Why a retro runs: a problem verdict, two or more resumes, every fifth settled delegate, or the
 * coordinator's own choice.
 */
export const RETRO_REASONS = ["problem", "resumes", "every-5th", "manual"] as const;

/**
 * A retro's reason.
 */
export type RetroReason = (typeof RETRO_REASONS)[number];

/**
 * Where a retro stands: `running` until it is closed, or its delegate ends.
 */
export const RETRO_STATUSES = ["running", "done", "dismissed"] as const;

/**
 * A retro's status.
 */
export type RetroStatus = (typeof RETRO_STATUSES)[number];

/**
 * A retrospective on delegate work, kept apart from items so filing one never turns an item
 * delegated. Its subject is the item it reviews, the delegate session it reviews, or both. The
 * retro delegate's ref is `delegate`; `wiki` names the page written from its report, and
 * `findings` the findings it filed (each with source `retro:<delegate name>`).
 */
export type Retro = {
  id: string;
  item?: string;
  session?: string;
  reason: RetroReason;
  status: RetroStatus;
  delegate: DelegateRef;
  createdAt: string;
  closedAt: string | null;
  wiki?: string;
  findings: string[];
  /**
   * How it ended, as Markdown; absent while running and when its delegate's end closed it.
   */
  outcomeMarkdown?: string;
};

/**
 * Where an owned path's repo is checked out on each remote machine: owned path, then Herdr machine
 * name, to the absolute path on that machine.
 */
export type Checkouts = Record<string, Record<string, string>>;

/**
 * The paths a domain owns and those next to it. `checkouts` is absent while no owned path records
 * a checkout on another machine.
 */
export type Boundary = { owned: string[]; adjacent: string[]; checkouts?: Checkouts };

/**
 * A desired PR watch and the complete forge snapshot captured at subscription time.
 */
export type PrSubscription = {
  id: string;
  pr: string;
  /**
   * Set when an item link created the subscription and nobody has subscribed by hand since; closing
   * the last open item that links the PR then removes it. Absent means a manual subscription, which
   * stays until removed. Older readers ignore it.
   */
  linked?: true;
  baseline: {
    status: {
      state: "open" | "merged" | "closed";
      checks: "pass" | "fail" | "pending" | "none" | "unknown";
      review: "approved" | "changes_requested" | "none";
      url: string;
      /** Whether the PR is a draft; absent in baselines from before drafts were recorded. */
      draft?: boolean;
      /** The PR's title, for display; absent in baselines from before titles were recorded. */
      title?: string;
    };
    ids: string[];
  };
};

/**
 * One domain's backlog document.
 */
export type Backlog = {
  schemaVersion: 1;
  minimumReaderVersion: number;
  domain: string;
  focus: string | null;
  /**
   * The focus line as inline Markdown; the deprecated `focus` is then null.
   */
  focusMarkdown?: string;
  legacy: string | null;
  boundary: Boundary;
  policies: Policy[];
  items: Item[];
  findings: Finding[];
  nextId: number;
  nextPolicyId: number;
  nextAskId?: number;
  /**
   * The domain's retros (ids `r<n>`, from their own counter); absent until the first one. A
   * document holding any requires reader version {@link RETRO_READER_VERSION}.
   */
  retros?: Retro[];
  /**
   * The next retro's number; absent until the first retro.
   */
  nextRetroId?: number;
  /**
   * The user's edits not yet delivered to the coordinator; absent when there are none. Older
   * documents never have it.
   */
  edits?: RecordEdit[];
  /**
   * The next pending edit's number, kept after its edits clear so an id is never reused; absent
   * until the first edit.
   */
  nextEditId?: number;
  /**
   * The coordinator lease (lease.ts): which machine and terminal coordinate the domain, until when.
   */
  lease?: Lease;
  /** Explicit PR watches, with the baseline captured before registration. */
  prSubscriptions?: PrSubscription[];
  /**
   * When the user last asked for every PR subscription to be rechecked now (ISO). The watcher
   * polls them all once when this is newer than the request it last acted on; it never clears it.
   */
  prRecheckRequestedAt?: string;
};

const normalizedQuestion = (question: string): string => question.replace(/\s+/gu, " ").trim();

/**
 * The question text of every open ask in a backlog, whitespace-normalized.
 * @param backlog A validated document.
 * @returns The open asks' questions.
 */
export const openAskQuestions = (backlog: Backlog): string[] => {
  const asks = [
    ...backlog.items.flatMap((item) =>
      item.status === "done" || item.status === "dismissed"
        ? []
        : (item.asks ?? (item.ask === null ? [] : [item.ask])),
    ),
    ...backlog.findings.flatMap((finding) =>
      finding.status === "open" ? (finding.asks ?? []) : [],
    ),
  ];
  return asks.map((ask) => normalizedQuestion(proseSource(ask.question, ask.questionMarkdown)));
};

/**
 * Whether one question matches an open backlog ask after whitespace normalization: the same text,
 * or the ask's text followed by more words (context the prompt adds after the recorded question).
 * @param backlog A validated document.
 * @param question Tool prompt's question text.
 * @returns True when the question is already recorded and open.
 */
export const hasMatchingOpenAsk = (backlog: Backlog, question: string): boolean => {
  const target = normalizedQuestion(question);
  if (target.length === 0) return false;
  return openAskQuestions(backlog).some(
    (asked) => asked.length > 0 && (target === asked || target.startsWith(`${asked} `)),
  );
};

/**
 * The coordinator that holds a domain: its Herdr machine (that core's own name), its terminal
 * address on that machine (bare, as its own core names it), and when the lease expires (ISO).
 */
export type Lease = { machine: string; address: string; expiry: string };

export const LEASE_TTL_MS = 180_000;

/**
 * A validation result: the typed document, or every reason it is not one.
 */
export type Validated = { ok: true; backlog: Backlog } | { ok: false; errors: string[] };

/**
 * Whether a parsed JSON value is an object (not null, not an array), so its fields can be read.
 * @param value Any value.
 * @returns True for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalize legacy `standingYes` entries to ordered policy ids and derive a missing policy counter,
 * then validate schema v1 and its invariants. Never throws.
 * @param value Parsed JSON.
 * @returns The document, or the reasons it is invalid.
 */
export const validateBacklog = (value: unknown): Validated => {
  const errors: string[] = [];
  const text = (where: string, field: unknown): void => {
    if (typeof field !== "string") errors.push(`${where} must be a string`);
  };
  const nonEmpty = (where: string, field: unknown): void => {
    if (typeof field !== "string" || field.trim() === "")
      errors.push(`${where} must be a non-empty string`);
  };
  const textOrNull = (where: string, field: unknown): void => {
    if (field !== null && typeof field !== "string")
      errors.push(`${where} must be a string or null`);
  };
  const strings = (where: string, field: unknown): void => {
    if (!Array.isArray(field) || field.some((entry) => typeof entry !== "string"))
      errors.push(`${where} must be a list of strings`);
  };
  const dated = (where: string, field: unknown): void => {
    if (!Array.isArray(field)) {
      errors.push(`${where} must be a list`);
      return;
    }
    field.forEach((entry: unknown, index) => {
      if (!isRecord(entry)) errors.push(`${where}[${index}] must be an object`);
      else {
        textOrMarkdown(`${where}[${index}]`, entry);
        nonEmpty(`${where}[${index}].at`, entry.at);
        if ("source" in entry && entry.source !== "coordinator" && entry.source !== "user")
          errors.push(`${where}[${index}].source must be coordinator or user`);
        if ("relayed" in entry && (entry.relayed !== true || entry.source !== "user"))
          errors.push(`${where}[${index}].relayed must be true and only on a user decision`);
      }
    });
  };
  /**
   * Check a Markdown sibling when present, and that its text field is not set beside it. A text
   * field counts as set when it is a non-empty string.
   */
  const sibling = (
    where: string,
    textName: string,
    textField: unknown,
    name: string,
    field: unknown,
    inline: boolean,
  ): boolean => {
    if (field === undefined) return false;
    nonEmpty(`${where}.${name}`, field);
    if (inline && typeof field === "string" && /[\r\n]/.test(field))
      errors.push(`${where}.${name} must be one line`);
    if (typeof textField === "string" && textField !== "")
      errors.push(`${where} cannot have both ${textName} and ${name}`);
    return true;
  };
  const textOrMarkdown = (where: string, record: Record<string, unknown>): void => {
    if (!sibling(where, "text", record.text, "markdown", record.markdown, false))
      nonEmpty(`${where}.text`, record.text);
    else if (record.text !== undefined) text(`${where}.text`, record.text);
  };
  const list = (where: string, field: unknown): unknown[] => {
    if (Array.isArray(field)) return field;
    errors.push(`${where} must be a list`);
    return [];
  };

  if (!isRecord(value)) return { ok: false, errors: ["the document must be a JSON object"] };
  const unsupportedVersion = unsupportedReaderVersion(value);
  if (unsupportedVersion !== undefined)
    return { ok: false, errors: [readerVersionMessage(unsupportedVersion)] };
  const minimumReaderVersion =
    value.minimumReaderVersion === undefined ? LEGACY_READER_VERSION : value.minimumReaderVersion;
  if (!isReaderVersion(minimumReaderVersion))
    errors.push("minimumReaderVersion must be a positive safe integer");
  const candidate: Record<string, unknown> = { ...value, minimumReaderVersion };
  if (!("policies" in candidate) && Array.isArray(candidate.standingYes)) {
    const policies = candidate.standingYes.map((entry: unknown, index) =>
      isRecord(entry) ? { id: `p${index + 1}`, text: entry.text, at: entry.at } : entry,
    );
    candidate.policies = policies;
    delete candidate.standingYes;
  } else if ("policies" in candidate && "standingYes" in candidate) {
    errors.push("standingYes cannot be combined with policies");
  }
  if (!("nextPolicyId" in candidate) && Array.isArray(candidate.policies)) {
    candidate.nextPolicyId = candidate.policies.reduce((next: number, entry: unknown) => {
      if (!isRecord(entry) || typeof entry.id !== "string") return next;
      const match = /^p([1-9]\d*)$/.exec(entry.id);
      const number = match?.[1] === undefined ? 0 : Number(match[1]);
      return Number.isSafeInteger(number) ? Math.max(next, number + 1) : next;
    }, 1);
  }
  if (!("nextRetroId" in candidate) && Array.isArray(candidate.retros)) {
    candidate.nextRetroId = candidate.retros.reduce((next: number, entry: unknown) => {
      if (!isRecord(entry) || typeof entry.id !== "string") return next;
      const match = /^r([1-9]\d*)$/.exec(entry.id);
      const number = match?.[1] === undefined ? 0 : Number(match[1]);
      return Number.isSafeInteger(number) ? Math.max(next, number + 1) : next;
    }, 1);
  }
  const validAskCounter =
    typeof candidate.nextAskId === "number" &&
    Number.isSafeInteger(candidate.nextAskId) &&
    candidate.nextAskId > 0;
  if ("nextAskId" in candidate && !validAskCounter)
    errors.push("nextAskId must be a positive safe integer");
  let askSequence: number = validAskCounter ? (candidate.nextAskId as number) : 1;
  const migrateAsk = (ask: unknown): unknown =>
    isRecord(ask) && !("discuss" in ask) ? { ...ask, discuss: null } : ask;
  if (Array.isArray(candidate.items)) {
    candidate.items = candidate.items.map((item: unknown) => {
      if (!isRecord(item)) return item;
      const legacyAsk = item.ask === null || item.ask === undefined ? null : migrateAsk(item.ask);
      const asks = Array.isArray(item.asks) ? item.asks : legacyAsk === null ? [] : [legacyAsk];
      const identified = asks.map((ask: unknown) =>
        isRecord(ask) && !("id" in ask) ? { ...ask, id: `a${askSequence++}` } : ask,
      );
      return {
        ...item,
        ...(identified.length === 0 ? {} : { asks: identified }),
        ...(!("answered" in item) ? { answered: [] } : {}),
        ...(legacyAsk === null
          ? {}
          : { ask: { ...(legacyAsk as object), id: (identified[0] as { id?: string })?.id } }),
        ...(Array.isArray(item.answered)
          ? {
              answered: item.answered.map((entry: unknown) =>
                isRecord(entry)
                  ? {
                      ...(!("discuss" in entry) ? { discuss: null } : {}),
                      ...(!("note" in entry) ? { note: null } : {}),
                      ...entry,
                    }
                  : entry,
              ),
            }
          : {}),
      };
    });
  }
  if (Array.isArray(candidate.findings)) {
    candidate.findings = candidate.findings.map((finding: unknown) => {
      if (!isRecord(finding)) return finding;
      const asks = Array.isArray(finding.asks) ? finding.asks : [];
      const identified = asks.map((ask: unknown) => {
        const migrated = migrateAsk(ask);
        return isRecord(migrated) && !("id" in migrated)
          ? { ...migrated, id: `a${askSequence++}` }
          : migrated;
      });
      return {
        ...finding,
        ...(identified.length === 0 ? {} : { asks: identified }),
        ...(finding.answered === undefined && identified.length > 0 ? { answered: [] } : {}),
        ...(Array.isArray(finding.answered)
          ? {
              answered: finding.answered.map((entry: unknown) =>
                isRecord(entry)
                  ? {
                      ...(!("discuss" in entry) ? { discuss: null } : {}),
                      ...(!("note" in entry) ? { note: null } : {}),
                      ...entry,
                    }
                  : entry,
              ),
            }
          : {}),
      };
    });
  }
  const existingAskIds = [
    ...(Array.isArray(candidate.items)
      ? candidate.items.flatMap((item: unknown) =>
          isRecord(item) && Array.isArray(item.asks) ? item.asks : [],
        )
      : []),
    ...(Array.isArray(candidate.findings)
      ? candidate.findings.flatMap((finding: unknown) =>
          isRecord(finding) && Array.isArray(finding.asks) ? finding.asks : [],
        )
      : []),
  ].flatMap((ask: unknown) => {
    if (!isRecord(ask) || typeof ask.id !== "string") return [];
    const match = /^a([1-9]\d*)$/.exec(ask.id);
    return match?.[1] ? [Number(match[1]) + 1] : [];
  });
  askSequence = Math.max(askSequence, ...existingAskIds);
  if (askSequence > 1 || "nextAskId" in candidate)
    candidate.nextAskId = Math.max(
      askSequence,
      validAskCounter ? (candidate.nextAskId as number) : 1,
    );
  if (value.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  nonEmpty("domain", candidate.domain);
  textOrNull("focus", candidate.focus);
  sibling("the document", "focus", candidate.focus, "focusMarkdown", candidate.focusMarkdown, true);
  textOrNull("legacy", candidate.legacy);
  if (!isRecord(candidate.boundary)) errors.push("boundary must be an object");
  else {
    strings("boundary.owned", candidate.boundary.owned);
    strings("boundary.adjacent", candidate.boundary.adjacent);
    const { checkouts, owned } = candidate.boundary;
    if ("checkouts" in candidate.boundary) {
      if (!isRecord(checkouts)) errors.push("boundary.checkouts must be an object");
      else
        for (const [path, byMachine] of Object.entries(checkouts)) {
          const where = `boundary.checkouts[${JSON.stringify(path)}]`;
          if (!Array.isArray(owned) || !owned.includes(path))
            errors.push(`${where} must name an owned path`);
          if (!isRecord(byMachine) || Object.keys(byMachine).length === 0) {
            errors.push(`${where} must be a non-empty object`);
            continue;
          }
          for (const [machine, checkout] of Object.entries(byMachine))
            if (typeof checkout !== "string" || !checkout.startsWith("/"))
              errors.push(`${where}.${machine} must be an absolute path`);
        }
    }
  }
  const policies = list("policies", candidate.policies);
  policies.forEach((policy: unknown, index) => {
    const where = `policies[${index}]`;
    if (!isRecord(policy)) {
      errors.push(`${where} must be an object`);
      return;
    }
    textOrMarkdown(where, policy);
    nonEmpty(`${where}.at`, policy.at);
    if ("wiki" in policy) nonEmpty(`${where}.wiki`, policy.wiki);
  });
  const nextId = candidate.nextId;
  if (typeof nextId !== "number" || !Number.isInteger(nextId) || nextId < 1)
    errors.push("nextId must be a positive integer");
  const nextPolicyId = candidate.nextPolicyId;
  if (typeof nextPolicyId !== "number" || !Number.isInteger(nextPolicyId) || nextPolicyId < 1)
    errors.push("nextPolicyId must be a positive integer");
  if ("lease" in candidate) {
    const lease = candidate.lease;
    if (!isRecord(lease)) errors.push("lease must be an object");
    else {
      nonEmpty("lease.machine", lease.machine);
      nonEmpty("lease.address", lease.address);
      if (typeof lease.expiry !== "string" || Number.isNaN(Date.parse(lease.expiry)))
        errors.push("lease.expiry must be an ISO time");
    }
  }

  if (
    "prRecheckRequestedAt" in candidate &&
    (typeof candidate.prRecheckRequestedAt !== "string" ||
      Number.isNaN(Date.parse(candidate.prRecheckRequestedAt)))
  )
    errors.push("prRecheckRequestedAt must be an ISO time");

  if ("prSubscriptions" in candidate) {
    const subscriptions = list("prSubscriptions", candidate.prSubscriptions);
    const ids = new Set<string>();
    const refs = new Set<string>();
    subscriptions.forEach((entry, index) => {
      const where = `prSubscriptions[${index}]`;
      if (!isRecord(entry)) {
        errors.push(`${where} must be an object`);
        return;
      }
      if (
        typeof entry.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.id)
      )
        errors.push(`${where}.id must be a lowercase UUID v4`);
      else if (ids.has(entry.id)) errors.push(`${where}.id is duplicated`);
      if (typeof entry.id === "string") ids.add(entry.id);
      if (typeof entry.pr !== "string" || !isCanonicalPrRef(entry.pr))
        errors.push(`${where}.pr must be a canonical host/owner/repo#number`);
      else if (typeof entry.pr === "string" && refs.has(entry.pr))
        errors.push(`${where}.pr is duplicated`);
      if (typeof entry.pr === "string") refs.add(entry.pr);
      if ("linked" in entry && entry.linked !== true)
        errors.push(`${where}.linked must be true when present`);
      if (!isRecord(entry.baseline)) {
        errors.push(`${where}.baseline must be an object`);
        return;
      }
      const status = entry.baseline.status;
      if (!isRecord(status)) errors.push(`${where}.baseline.status must be an object`);
      else {
        if (!["open", "merged", "closed"].includes(String(status.state)))
          errors.push(`${where}.baseline.status.state is invalid`);
        if (!["pass", "fail", "pending", "none", "unknown"].includes(String(status.checks)))
          errors.push(`${where}.baseline.status.checks is invalid`);
        if (!["approved", "changes_requested", "none"].includes(String(status.review)))
          errors.push(`${where}.baseline.status.review is invalid`);
        if ("draft" in status && typeof status.draft !== "boolean")
          errors.push(`${where}.baseline.status.draft must be a boolean when present`);
        if ("title" in status && typeof status.title !== "string")
          errors.push(`${where}.baseline.status.title must be a string when present`);
        nonEmpty(`${where}.baseline.status.url`, status.url);
      }
      const activityIds = entry.baseline.ids;
      if (
        !Array.isArray(activityIds) ||
        activityIds.some(
          (id) =>
            typeof id !== "string" ||
            !/^(review|conversation-comment|review-comment):\S+$/.test(id),
        )
      )
        errors.push(`${where}.baseline.ids must be a list of activity IDs`);
      else if (new Set(activityIds).size !== activityIds.length)
        errors.push(`${where}.baseline.ids has duplicates`);
    });
  }

  if ("edits" in candidate) {
    const edits = list("edits", candidate.edits);
    const nextEditId = candidate.nextEditId;
    if (typeof nextEditId !== "number" || !Number.isInteger(nextEditId) || nextEditId < 1)
      errors.push("nextEditId must be a positive integer when there are edits");
    edits.forEach((entry: unknown, index) => {
      const where = `edits[${index}]`;
      if (!isRecord(entry)) {
        errors.push(`${where} must be an object`);
        return;
      }
      const match = typeof entry.id === "string" ? /^c([1-9]\d*)$/.exec(entry.id) : null;
      if (match === null) errors.push(`${where}.id must look like c1`);
      else if (typeof nextEditId === "number" && Number(match[1]) >= nextEditId)
        errors.push(`${where}.id ${String(entry.id)} is not below nextEditId ${nextEditId}`);
      nonEmpty(`${where}.record`, entry.record);
      if (!EDIT_FIELDS.some((field) => field === entry.field))
        errors.push(`${where}.field must be one of ${EDIT_FIELDS.join(", ")}`);
      textOrNull(`${where}.old`, entry.old);
      textOrNull(`${where}.new`, entry.new);
      nonEmpty(`${where}.at`, entry.at);
    });
  } else if ("nextEditId" in candidate) {
    const nextEditId = candidate.nextEditId;
    if (typeof nextEditId !== "number" || !Number.isInteger(nextEditId) || nextEditId < 1)
      errors.push("nextEditId must be a positive integer");
  }

  const delegateRef = (where: string, ref: unknown): void => {
    if (!isRecord(ref)) {
      errors.push(`${where} must be an object`);
      return;
    }
    nonEmpty(`${where}.name`, ref.name);
    nonEmpty(`${where}.session`, ref.session);
    textOrNull(`${where}.branch`, ref.branch);
    textOrNull(`${where}.worktree`, ref.worktree);
    text(`${where}.brief`, ref.brief);
    text(`${where}.report`, ref.report);
    if (ref.machine !== undefined) nonEmpty(`${where}.machine`, ref.machine);
  };

  if ("retros" in candidate) {
    const retros = list("retros", candidate.retros);
    const nextRetroId = candidate.nextRetroId;
    if (typeof nextRetroId !== "number" || !Number.isInteger(nextRetroId) || nextRetroId < 1)
      errors.push("nextRetroId must be a positive integer when there are retros");
    if (
      retros.length > 0 &&
      isReaderVersion(minimumReaderVersion) &&
      minimumReaderVersion < RETRO_READER_VERSION
    )
      errors.push(`a document with retros needs minimumReaderVersion ${RETRO_READER_VERSION}`);
    const retroIds = new Set<string>();
    retros.forEach((retro: unknown, index) => {
      const where = `retros[${index}]`;
      if (!isRecord(retro)) {
        errors.push(`${where} must be an object`);
        return;
      }
      const match = typeof retro.id === "string" ? /^r([1-9]\d*)$/.exec(retro.id) : null;
      if (match === null) errors.push(`${where}.id must look like r1`);
      else if (retroIds.has(String(retro.id)))
        errors.push(`${where}.id ${String(retro.id)} is not unique`);
      else if (typeof nextRetroId === "number" && Number(match[1]) >= nextRetroId)
        errors.push(`${where}.id ${String(retro.id)} is not below nextRetroId ${nextRetroId}`);
      if (typeof retro.id === "string") retroIds.add(retro.id);
      if (retro.item === undefined && retro.session === undefined)
        errors.push(`${where} must name an item, a session, or both`);
      if (
        retro.item !== undefined &&
        !(typeof retro.item === "string" && /^i[1-9]\d*$/.test(retro.item))
      )
        errors.push(`${where}.item must look like i1`);
      if (retro.session !== undefined) nonEmpty(`${where}.session`, retro.session);
      if (!RETRO_REASONS.some((reason) => reason === retro.reason))
        errors.push(`${where}.reason must be one of ${RETRO_REASONS.join(", ")}`);
      if (!RETRO_STATUSES.some((status) => status === retro.status))
        errors.push(`${where}.status must be one of ${RETRO_STATUSES.join(", ")}`);
      delegateRef(`${where}.delegate`, retro.delegate);
      nonEmpty(`${where}.createdAt`, retro.createdAt);
      if (retro.status === "running") {
        if (retro.closedAt !== null) errors.push(`${where}.closedAt must be null while running`);
      } else nonEmpty(`${where}.closedAt`, retro.closedAt);
      if ("wiki" in retro) nonEmpty(`${where}.wiki`, retro.wiki);
      if (
        !Array.isArray(retro.findings) ||
        retro.findings.some((id) => typeof id !== "string" || !/^f[1-9]\d*$/.test(id))
      )
        errors.push(`${where}.findings must be a list of finding ids`);
      if ("outcomeMarkdown" in retro) nonEmpty(`${where}.outcomeMarkdown`, retro.outcomeMarkdown);
      const session = isRecord(retro.delegate) ? retro.delegate.session : undefined;
      const items = Array.isArray(candidate.items) ? candidate.items : [];
      if (
        typeof session === "string" &&
        items.some(
          (item: unknown) =>
            isRecord(item) &&
            Array.isArray(item.delegates) &&
            item.delegates.some((ref: unknown) => isRecord(ref) && ref.session === session),
        )
      )
        errors.push(`${where}.delegate session ${session} is also filed under an item`);
    });
  } else if ("nextRetroId" in candidate) {
    const nextRetroId = candidate.nextRetroId;
    if (typeof nextRetroId !== "number" || !Number.isInteger(nextRetroId) || nextRetroId < 1)
      errors.push("nextRetroId must be a positive integer");
  }

  const ids = new Set<string>();
  const checkId = (where: string, id: unknown, prefix: "i" | "f" | "p"): void => {
    if (typeof id !== "string" || !new RegExp(`^${prefix}[1-9]\\d*$`).test(id)) {
      errors.push(`${where}.id must look like ${prefix}1`);
      return;
    }
    if (ids.has(id)) errors.push(`${where}.id ${id} is not unique`);
    ids.add(id);
    const counter = prefix === "p" ? nextPolicyId : nextId;
    const counterName = prefix === "p" ? "nextPolicyId" : "nextId";
    if (typeof counter === "number" && Number(id.slice(1)) >= counter)
      errors.push(`${where}.id ${id} is not below ${counterName} ${counter}`);
  };
  policies.forEach((policy: unknown, index) => {
    if (isRecord(policy)) checkId(`policies[${index}]`, policy.id, "p");
  });
  const closed = (where: string, record: Record<string, unknown>, isClosed: boolean) => {
    const markdown = sibling(
      where,
      "outcome",
      record.outcome,
      "outcomeMarkdown",
      record.outcomeMarkdown,
      false,
    );
    if (isClosed) {
      nonEmpty(`${where}.closedAt`, record.closedAt);
      if (markdown) textOrNull(`${where}.outcome`, record.outcome);
      else nonEmpty(`${where}.outcome`, record.outcome);
    } else {
      textOrNull(`${where}.closedAt`, record.closedAt);
      textOrNull(`${where}.outcome`, record.outcome);
    }
  };

  const seenAskIds = new Set<string>();
  list("items", candidate.items).forEach((item: unknown, index) => {
    if (!isRecord(item)) {
      errors.push(`items[${index}] must be an object`);
      return;
    }
    const where =
      typeof item.id === "string" && /^i[1-9]\d*$/.test(item.id) ? item.id : `items[${index}]`;
    checkId(where, item.id, "i");
    nonEmpty(`${where}.title`, item.title);
    const status = item.status;
    if (!ITEM_STATUSES.some((known) => known === status))
      errors.push(`${where}.status must be one of ${ITEM_STATUSES.join(", ")}`);
    strings(`${where}.touches`, item.touches);
    dated(`${where}.decided`, item.decided);
    const checkAsk = (askWhere: string, ask: unknown): void => {
      if (!isRecord(ask)) {
        errors.push(`${askWhere} must be an object`);
        return;
      }
      if (
        !sibling(askWhere, "question", ask.question, "questionMarkdown", ask.questionMarkdown, true)
      )
        nonEmpty(`${askWhere}.question`, ask.question);
      textOrNull(`${askWhere}.context`, ask.context);
      sibling(askWhere, "context", ask.context, "contextMarkdown", ask.contextMarkdown, false);
      strings(`${askWhere}.options`, ask.options);
      if (ask.optionDetailsMarkdown !== undefined) {
        strings(`${askWhere}.optionDetailsMarkdown`, ask.optionDetailsMarkdown);
        if (
          Array.isArray(ask.optionDetailsMarkdown) &&
          Array.isArray(ask.options) &&
          ask.optionDetailsMarkdown.length !== ask.options.length
        )
          errors.push(`${askWhere}.optionDetailsMarkdown must have the same length as options`);
        if (ask.optionDetails !== undefined)
          errors.push(`${askWhere} cannot have both optionDetails and optionDetailsMarkdown`);
      }
      if (ask.optionDetails !== undefined) {
        strings(`${askWhere}.optionDetails`, ask.optionDetails);
        if (
          Array.isArray(ask.optionDetails) &&
          Array.isArray(ask.options) &&
          ask.optionDetails.length !== ask.options.length
        )
          errors.push(`${askWhere}.optionDetails must have the same length as options`);
      }
      textOrNull(`${askWhere}.rec`, ask.rec);
      textOrNull(`${askWhere}.recReason`, ask.recReason);
      sibling(
        askWhere,
        "recReason",
        ask.recReason,
        "recReasonMarkdown",
        ask.recReasonMarkdown,
        false,
      );
      if (ask.discuss !== null) {
        if (!isRecord(ask.discuss)) errors.push(`${askWhere}.discuss must be an object or null`);
        else {
          text(`${askWhere}.discuss.note`, ask.discuss.note);
          sibling(
            `${askWhere}.discuss`,
            "note",
            ask.discuss.note,
            "noteMarkdown",
            ask.discuss.noteMarkdown,
            false,
          );
          if (typeof ask.discuss.at !== "string" || !DATE.test(ask.discuss.at))
            errors.push(`${askWhere}.discuss.at must be YYYY-MM-DD`);
        }
      }
      if (
        typeof ask.rec === "string" &&
        !(Array.isArray(ask.options) && ask.options.includes(ask.rec))
      )
        errors.push(`${askWhere}.rec must be one of its options`);
    };
    if (item.ask !== null) checkAsk(`${where}.ask`, item.ask);
    list(`${where}.asks`, item.asks ?? [])
      .filter((ask) => !isRecord(item.ask) || !isRecord(ask) || ask.id !== item.ask.id)
      .forEach((ask, at) => {
        const askWhere = `${where}.asks[${at}]`;
        checkAsk(askWhere, ask);
        if (isRecord(ask) && ask.id !== undefined) {
          nonEmpty(`${askWhere}.id`, ask.id);
          if (typeof ask.id === "string" && seenAskIds.has(ask.id))
            errors.push(`${askWhere}.id is duplicated`);
          if (typeof ask.id === "string") seenAskIds.add(ask.id);
        }
      });
    list(`${where}.answered`, item.answered).forEach((entry, at) => {
      const entryWhere = `${where}.answered[${at}]`;
      checkAsk(entryWhere, entry);
      if (isRecord(entry)) {
        if (
          !sibling(entryWhere, "answer", entry.answer, "answerMarkdown", entry.answerMarkdown, true)
        )
          nonEmpty(`${entryWhere}.answer`, entry.answer);
        textOrNull(`${entryWhere}.note`, entry.note);
        sibling(entryWhere, "note", entry.note, "noteMarkdown", entry.noteMarkdown, false);
        if (typeof entry.answeredAt !== "string" || !DATE.test(entry.answeredAt))
          errors.push(`${entryWhere}.answeredAt must be YYYY-MM-DD`);
        if ("relayed" in entry && entry.relayed !== true)
          errors.push(`${entryWhere}.relayed must be true when present`);
      }
    });
    if (item.due !== null && !(typeof item.due === "string" && DATE.test(item.due)))
      errors.push(`${where}.due must be YYYY-MM-DD or null`);
    const delegates = list(`${where}.delegates`, item.delegates);
    delegates.forEach((ref: unknown, at) => delegateRef(`${where}.delegates[${at}]`, ref));
    nonEmpty(`${where}.createdAt`, item.createdAt);
    if ("updatedAt" in item) nonEmpty(`${where}.updatedAt`, item.updatedAt);
    if ("blockedBy" in item) {
      const refs = item.blockedBy;
      if (!Array.isArray(refs) || refs.length === 0)
        errors.push(`${where}.blockedBy must be a non-empty array`);
      else {
        refs.forEach((ref: unknown, refIndex) => {
          const parsed = typeof ref === "string" ? parseBlockerRef(ref) : undefined;
          if (parsed === undefined || ref !== (ref as string).trim())
            errors.push(`${where}.blockedBy[${refIndex}] must look like i1 or <domain>:i1`);
          else if (parsed.domain === undefined && parsed.id === item.id)
            errors.push(`${where}.blockedBy[${refIndex}] names the item itself`);
        });
        if (new Set(refs).size !== refs.length)
          errors.push(`${where}.blockedBy has a repeated ref`);
      }
    }
    if ("prs" in item) {
      const refs = item.prs;
      if (!Array.isArray(refs) || refs.length === 0)
        errors.push(`${where}.prs must be a non-empty array`);
      else {
        refs.forEach((ref: unknown, refIndex) => {
          if (typeof ref !== "string" || !isCanonicalPrRef(ref))
            errors.push(`${where}.prs[${refIndex}] must be a canonical host/owner/repo#number`);
        });
        if (new Set(refs).size !== refs.length) errors.push(`${where}.prs has a repeated ref`);
      }
    }
    if ("startRequested" in item) {
      if (!isRecord(item.startRequested)) errors.push(`${where}.startRequested must be an object`);
      else {
        nonEmpty(`${where}.startRequested.at`, item.startRequested.at);
        if ("noteMarkdown" in item.startRequested)
          nonEmpty(`${where}.startRequested.noteMarkdown`, item.startRequested.noteMarkdown);
      }
    }
    closed(where, item, status === "done" || status === "dismissed");
    if (status === "delegated" && delegates.length === 0)
      errors.push(`${where} is delegated but has no delegate`);
    if (
      status === "waiting-user" &&
      item.ask === null &&
      !(Array.isArray(item.decided) && item.decided.length > 0)
    )
      errors.push(`${where} is waiting-user but has no ask and no decision`);
  });

  list("findings", candidate.findings).forEach((finding: unknown, index) => {
    const where = `findings[${index}]`;
    if (!isRecord(finding)) {
      errors.push(`${where} must be an object`);
      return;
    }
    checkId(where, finding.id, "f");
    if (finding.kind !== "issue" && finding.kind !== "opportunity")
      errors.push(`${where}.kind must be issue or opportunity`);
    nonEmpty(`${where}.title`, finding.title);
    textOrNull(`${where}.detail`, finding.detail);
    sibling(where, "detail", finding.detail, "detailMarkdown", finding.detailMarkdown, false);
    textOrNull(`${where}.path`, finding.path);
    textOrNull(`${where}.from`, finding.from);
    if ("source" in finding) nonEmpty(`${where}.source`, finding.source);
    if ("createdAt" in finding) nonEmpty(`${where}.createdAt`, finding.createdAt);
    if (!["open", "acted", "dismissed"].includes(String(finding.status)))
      errors.push(`${where}.status must be open, acted or dismissed`);
    const checkFindingAsk = (askWhere: string, ask: unknown): void => {
      if (!isRecord(ask)) {
        errors.push(`${askWhere} must be an object`);
        return;
      }
      if (
        !sibling(askWhere, "question", ask.question, "questionMarkdown", ask.questionMarkdown, true)
      )
        nonEmpty(`${askWhere}.question`, ask.question);
      textOrNull(`${askWhere}.context`, ask.context);
      sibling(askWhere, "context", ask.context, "contextMarkdown", ask.contextMarkdown, false);
      strings(`${askWhere}.options`, ask.options);
      for (const name of ["optionDetails", "optionDetailsMarkdown"] as const) {
        if (ask[name] === undefined) continue;
        strings(`${askWhere}.${name}`, ask[name]);
        if (
          Array.isArray(ask[name]) &&
          Array.isArray(ask.options) &&
          ask[name].length !== ask.options.length
        )
          errors.push(`${askWhere}.${name} must have the same length as options`);
      }
      if (ask.optionDetails !== undefined && ask.optionDetailsMarkdown !== undefined)
        errors.push(`${askWhere} cannot have both optionDetails and optionDetailsMarkdown`);
      textOrNull(`${askWhere}.rec`, ask.rec);
      textOrNull(`${askWhere}.recReason`, ask.recReason);
      sibling(
        askWhere,
        "recReason",
        ask.recReason,
        "recReasonMarkdown",
        ask.recReasonMarkdown,
        false,
      );
      if (ask.discuss !== null) {
        if (!isRecord(ask.discuss)) errors.push(`${askWhere}.discuss must be an object or null`);
        else {
          text(`${askWhere}.discuss.note`, ask.discuss.note);
          sibling(
            `${askWhere}.discuss`,
            "note",
            ask.discuss.note,
            "noteMarkdown",
            ask.discuss.noteMarkdown,
            false,
          );
          if (typeof ask.discuss.at !== "string" || !DATE.test(ask.discuss.at))
            errors.push(`${askWhere}.discuss.at must be YYYY-MM-DD`);
        }
      }
      if (
        typeof ask.rec === "string" &&
        !(Array.isArray(ask.options) && ask.options.includes(ask.rec))
      )
        errors.push(`${askWhere}.rec must be one of its options`);
    };
    if ("discussions" in finding) {
      list(`${where}.discussions`, finding.discussions).forEach((entry: unknown, at: number) => {
        const discussionWhere = `${where}.discussions[${at}]`;
        if (!isRecord(entry)) {
          errors.push(`${discussionWhere} must be an object`);
          return;
        }
        nonEmpty(`${discussionWhere}.text`, entry.text);
        nonEmpty(`${discussionWhere}.at`, entry.at);
      });
    }
    if (Array.isArray(finding.asks))
      finding.asks.forEach((ask: unknown, at: number) => {
        const askWhere = `${where}.asks[${at}]`;
        checkFindingAsk(askWhere, ask);
        if (!isRecord(ask)) return;
        if (typeof ask.id !== "string" || !/^a[1-9]\d*$/.test(ask.id))
          errors.push(`${askWhere}.id must look like a1`);
        else if (seenAskIds.has(ask.id)) errors.push(`${askWhere}.id is duplicated`);
        else seenAskIds.add(ask.id);
      });
    if (Array.isArray(finding.answered))
      finding.answered.forEach((entry: unknown, at: number) => {
        const answerWhere = `${where}.answered[${at}]`;
        checkFindingAsk(answerWhere, entry);
        if (!isRecord(entry)) return;
        if (
          !sibling(
            answerWhere,
            "answer",
            entry.answer,
            "answerMarkdown",
            entry.answerMarkdown,
            true,
          )
        )
          nonEmpty(`${answerWhere}.answer`, entry.answer);
        textOrNull(`${answerWhere}.note`, entry.note);
        sibling(answerWhere, "note", entry.note, "noteMarkdown", entry.noteMarkdown, false);
        if (typeof entry.answeredAt !== "string" || !DATE.test(entry.answeredAt))
          errors.push(`${answerWhere}.answeredAt must be YYYY-MM-DD`);
        if ("relayed" in entry && entry.relayed !== true)
          errors.push(`${answerWhere}.relayed must be true when present`);
      });
    closed(where, finding, finding.status !== "open");
  });

  return errors.length === 0
    ? { ok: true, backlog: candidate as unknown as Backlog }
    : { ok: false, errors };
};
