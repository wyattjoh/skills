import {
  blockerRefText,
  canStartItem,
  parseBlockerRef,
  decisionKey,
  isEditableDecision,
  questionOf,
  type Ask,
  type Backlog,
  type Boundary,
  type Checkouts,
  type DelegateRef,
  type Finding,
  type Item,
  type ItemStatus,
  type Policy,
  isCanonicalPrRef,
  type PrSubscription,
  type RecordEdit,
  RETRO_READER_VERSION,
  validateBacklog,
  type Retro,
  type RetroReason,
} from "./schema.ts";

/**
 * An operation's result: the next document and a value, or why the input was refused.
 */
export type OpResult<A> = { ok: true; backlog: Backlog; value: A } | { ok: false; reason: string };

/**
 * A fresh, empty backlog for a domain.
 * @param domain Domain name.
 * @param legacy Path of an old Markdown backlog to point at, or null.
 * @returns The document.
 */
export const emptyBacklog = (domain: string, legacy: string | null): Backlog => ({
  schemaVersion: 1,
  // The oldest reader that knows every field an empty document has; a document raises it only
  // when it takes a field that needs more, such as its first retro (RETRO_READER_VERSION).
  minimumReaderVersion: 1,
  domain,
  focus: null,
  legacy,
  boundary: { owned: [], adjacent: [] },
  policies: [],
  items: [],
  findings: [],
  nextId: 1,
  nextPolicyId: 1,
});

/**
 * An item's PR links after adding and removing refs.
 * @param found The item, or undefined for a new one.
 * @param add Canonical refs to link.
 * @param remove Canonical refs to unlink.
 * @returns The links, or why the change is refused.
 */
const nextPrs = (
  found: Item | undefined,
  add: readonly string[],
  remove: readonly string[],
): string[] | string => {
  const refs = [...(found?.prs ?? [])];
  for (const ref of remove) {
    if (!refs.includes(ref)) return `${found?.id ?? "the new item"} does not link ${ref}`;
    refs.splice(refs.indexOf(ref), 1);
  }
  for (const ref of add) {
    if (!isCanonicalPrRef(ref)) return `${ref} must look like host/owner/repo#number`;
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
};

/**
 * Add a subscription with its pre-fetched baseline, or retain the existing generation.
 * @param backlog Current document.
 * @param subscription Validated canonical ref, fresh UUID and baseline.
 * @param github Whether the ref's host is GitHub, whose owner and repo are case-insensitive.
 * @returns The subscription and whether it was added, or a refusal for ambiguous old records.
 */
export const addPrSubscription = (
  backlog: Backlog,
  subscription: PrSubscription,
  github = false,
): OpResult<{ subscription: PrSubscription; added: boolean }> => {
  const inputCheck = validateBacklog({ ...backlog, prSubscriptions: [subscription] });
  if (!inputCheck.ok) return { ok: false, reason: inputCheck.errors.join("; ") };
  const matches = matchingPrSubscriptions(backlog, subscription.pr, github);
  if (matches.length > 1) return { ok: false, reason: ambiguousPr(subscription.pr, matches) };
  const existing = matches[0];
  if (existing) return { ok: true, backlog, value: { subscription: existing, added: false } };
  const next = { ...backlog, prSubscriptions: [...(backlog.prSubscriptions ?? []), subscription] };
  const checked = validateBacklog(next);
  if (!checked.ok) return { ok: false, reason: checked.errors.join("; ") };
  return { ok: true, backlog: checked.backlog, value: { subscription, added: true } };
};

/**
 * Record the user's request to recheck every PR subscription now. A later request replaces an
 * earlier one, which is what the watcher compares against.
 * @param backlog Current document.
 * @param now ISO time of the request.
 * @returns The document with the request and the number of subscriptions it covers.
 */
export const requestPrRecheck = (backlog: Backlog, now: string): OpResult<{ count: number }> => ({
  ok: true,
  backlog: { ...backlog, prRecheckRequestedAt: now },
  value: { count: (backlog.prSubscriptions ?? []).length },
});

/**
 * Find subscriptions matching a ref under its forge's identity rules.
 * @param backlog Current document.
 * @param pr Canonical PR ref.
 * @param github Whether owner and repo are case-insensitive.
 * @returns Matching generations, including conflicting legacy spellings.
 */
export const matchingPrSubscriptions = (
  backlog: Backlog,
  pr: string,
  github: boolean,
): PrSubscription[] =>
  (backlog.prSubscriptions ?? []).filter((entry) =>
    github ? entry.pr.toLowerCase() === pr.toLowerCase() : entry.pr === pr,
  );

const ambiguousPr = (pr: string, matches: PrSubscription[]): string =>
  `multiple subscriptions match ${pr}: ${matches.map((entry) => `${entry.pr} (${entry.id})`).join(", ")}; remove a specific generation with coordinate pr unsubscribe ${pr} --id <id> --domain <domain>`;

/**
 * Remove a subscription by its canonical PR ref.
 * @param backlog Current document.
 * @param pr Canonical PR ref.
 * @param github Whether the ref's host is GitHub.
 * @param id Optional generation UUID to resolve an ambiguous legacy identity.
 * @returns The removed subscription, or a refusal for missing or ambiguous entries.
 */
export const removePrSubscription = (
  backlog: Backlog,
  pr: string,
  github = false,
  id?: string,
): OpResult<PrSubscription> => {
  if (
    id !== undefined &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
    return { ok: false, reason: "--id must be a lowercase UUID v4" };
  const matches = matchingPrSubscriptions(backlog, pr, github);
  if (id === undefined && matches.length > 1)
    return { ok: false, reason: ambiguousPr(pr, matches) };
  const subscription = id === undefined ? matches[0] : matches.find((entry) => entry.id === id);
  if (id !== undefined && subscription === undefined)
    return { ok: false, reason: `no PR subscription ${pr} with id ${id} in ${backlog.domain}` };
  if (!subscription) return { ok: false, reason: `no PR subscription ${pr} in ${backlog.domain}` };
  return {
    ok: true,
    backlog: {
      ...backlog,
      prSubscriptions: backlog.prSubscriptions!.filter((entry) => entry.id !== subscription.id),
    },
    value: subscription,
  };
};

const oneLine = (field: string, value: string): string | undefined => {
  if (value.trim() === "") return `${field} is empty`;
  if (/[\r\n]/.test(value)) return `${field} must be one line`;
  return undefined;
};

/**
 * Markdown as stored: leading blank lines and trailing whitespace dropped, so a leading indented
 * code block keeps its indent.
 */
const trimMarkdown = (value: string): string => value.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();

/**
 * A prose field given as text or as Markdown: the Markdown, trimmed, with the text field null; or
 * the text as given, for the caller's own checks; or undefined for neither. Refuses both, an empty
 * Markdown value, and a multi-line inline one.
 */
type ProseInput = { text: string; markdown: undefined } | { text: null; markdown: string };

const proseInput = (
  flag: string,
  text: string | undefined,
  markdown: string | undefined,
  inline: boolean,
): ProseInput | undefined | string => {
  if (markdown === undefined) return text === undefined ? undefined : { text, markdown: undefined };
  if (text !== undefined) return `--${flag} and --${flag}-md cannot be combined`;
  if (markdown.trim() === "") return `--${flag}-md is empty`;
  if (inline && /[\r\n]/.test(markdown.trim())) return `--${flag}-md must be one line`;
  return { text: null, markdown: inline ? markdown.trim() : trimMarkdown(markdown) };
};

/**
 * A record without one optional key, for a write that replaces a Markdown sibling with text.
 */
const without = <R extends object, K extends keyof R>(record: R, key: K): Omit<R, K> => {
  const { [key]: _dropped, ...rest } = record;
  return rest;
};

/**
 * Identify a backlog record by its id prefix.
 * @param id Backlog record id.
 * @returns The record kind, or undefined for an unknown prefix.
 */
export const recordKindFromId = (id: string): "item" | "finding" | undefined => {
  if (id.startsWith("i")) return "item";
  if (id.startsWith("f")) return "finding";
  return undefined;
};

/**
 * Add an open item with the next short id.
 * @param backlog Current document.
 * @param input Title, touched repos, optional due date, and the time as an ISO string.
 * @returns The next document and the new item.
 */
export const addItem = (
  backlog: Backlog,
  input: {
    title: string;
    touch?: readonly string[];
    due?: string | undefined;
    prs?: readonly string[];
    now: string;
  },
): OpResult<Item> => {
  const touch = input.touch ?? [];
  const problem = oneLine("title", input.title) ?? firstProblem("touch", touch);
  if (problem) return { ok: false, reason: problem };
  const prs = nextPrs(undefined, input.prs ?? [], []);
  if (typeof prs === "string") return refuse(prs);
  if (input.due !== undefined && !isDate(input.due))
    return refuse("due must be a date as YYYY-MM-DD");
  const item: Item = {
    id: `i${backlog.nextId}`,
    title: input.title.trim(),
    status: "open",
    touches: [...new Set(touch.map((path) => path.trim()))],
    decided: [],
    ask: null,
    answered: [],
    due: input.due ?? null,
    delegates: [],
    createdAt: input.now,
    updatedAt: input.now,
    closedAt: null,
    outcome: null,
    ...(prs.length === 0 ? {} : { prs }),
  };
  return {
    ok: true,
    backlog: { ...backlog, items: [...backlog.items, item], nextId: backlog.nextId + 1 },
    value: item,
  };
};

/**
 * The outcome fields a close writes: one-line text, or Markdown with the text null.
 */
const closingOutcome = (
  id: string,
  outcome: string,
  markdown: string | undefined,
): { outcome: string | null; outcomeMarkdown?: string } | string => {
  const picked = proseInput("outcome", outcome === "" ? undefined : outcome, markdown, false);
  if (typeof picked === "string") return picked;
  if (picked?.markdown !== undefined) return { outcome: null, outcomeMarkdown: picked.markdown };
  const problem = oneLine("outcome", outcome);
  if (problem) return `closing ${id} needs an outcome: ${problem}`;
  return { outcome: outcome.trim() };
};

/**
 * Close an item as done, or dismissed, with a one-line outcome or a Markdown `outcomeMarkdown`.
 * @param backlog Current document.
 * @param input Item id, outcome, whether it was dismissed, and the time as an ISO string.
 * @returns The next document and the closed item.
 */
export const closeItem = (
  backlog: Backlog,
  input: {
    id: string;
    outcome: string;
    outcomeMarkdown?: string | undefined;
    dismissed: boolean;
    now: string;
  },
): OpResult<Item> => {
  const found = backlog.items.find((item) => item.id === input.id);
  if (!found) return { ok: false, reason: `no item ${input.id} in ${backlog.domain}` };
  if (found.status === "done" || found.status === "dismissed")
    return { ok: false, reason: `${input.id} is already ${found.status}` };
  const outcome = closingOutcome(input.id, input.outcome, input.outcomeMarkdown);
  if (typeof outcome === "string") return { ok: false, reason: outcome };
  const item: Item = {
    ...without(without(found, "outcomeMarkdown"), "startRequested"),
    status: input.dismissed ? "dismissed" : "done",
    ask: null,
    ...(found.asks === undefined && found.ask === null ? {} : { asks: [] }),
    updatedAt: input.now,
    closedAt: input.now,
    ...outcome,
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      items: backlog.items.map((entry) => (entry.id === item.id ? item : entry)),
    },
    value: item,
  };
};

/**
 * The decision a note given with Start records on its item: the user's words, marked as such.
 * @param note The note's Markdown, trimmed.
 * @returns The decision's Markdown.
 */
export const startNoteDecision = (note: string): string => `From the user, with Start:\n\n${note}`;

/**
 * Record the user's request that the coordinator start an item now, for the watcher's `start`
 * event. Refused for a done, dismissed or delegated item. While a request is pending another one
 * changes nothing, so the watcher fires once per request; one carrying a note is refused instead,
 * so the note is never dropped unseen. A non-empty note is kept on the request and appended as a
 * dated decision in the same write.
 * @param backlog Current document.
 * @param input Item id, the optional note's Markdown, and the time as an ISO string.
 * @returns The next document, the item, and whether this call recorded a new request.
 */
export const requestStart = (
  backlog: Backlog,
  input: { id: string; noteMarkdown?: string | undefined; now: string },
): OpResult<{ item: Item; requested: boolean }> => {
  const found = backlog.items.find((item) => item.id === input.id);
  if (!found) return { ok: false, reason: `no item ${input.id} in ${backlog.domain}` };
  if (!canStartItem(found))
    return { ok: false, reason: `${input.id} is ${found.status}, so there is nothing to start` };
  const note = input.noteMarkdown === undefined ? "" : trimMarkdown(input.noteMarkdown);
  if (found.startRequested !== undefined)
    return note === ""
      ? { ok: true, backlog, value: { item: found, requested: false } }
      : {
          ok: false,
          reason: `start already requested for ${input.id} at ${found.startRequested.at}, so the note was not recorded`,
        };
  const item: Item =
    note === ""
      ? { ...found, updatedAt: input.now, startRequested: { at: input.now } }
      : {
          ...found,
          updatedAt: input.now,
          decided: [...found.decided, { markdown: startNoteDecision(note), at: input.now }],
          startRequested: { at: input.now, noteMarkdown: note },
        };
  return {
    ok: true,
    backlog: {
      ...backlog,
      items: backlog.items.map((entry) => (entry.id === item.id ? item : entry)),
    },
    value: { item, requested: true },
  };
};

/**
 * Add an open finding with the next short id. A `from` item must exist in the document.
 * @param backlog Current document.
 * @param input Kind, one-line title, optional detail and path, the item it came from, an optional
 * one-line source (such as `retro:<delegate>`), and the time as an ISO string, recorded as `createdAt`.
 * @returns The next document and the new finding.
 */
export const addFinding = (
  backlog: Backlog,
  input: {
    kind: Finding["kind"];
    title: string;
    detail: string | undefined;
    detailMarkdown?: string | undefined;
    path: string | undefined;
    from: string | undefined;
    source: string | undefined;
    now: string | undefined;
  },
): OpResult<Finding> => {
  const detail = proseInput("detail", input.detail, input.detailMarkdown, false);
  if (typeof detail === "string") return { ok: false, reason: detail };
  const problem =
    oneLine("title", input.title) ??
    (input.path === undefined ? undefined : oneLine("path", input.path)) ??
    (input.source === undefined ? undefined : oneLine("source", input.source)) ??
    (input.detail?.trim() === "" ? "detail is empty" : undefined);
  if (problem) return { ok: false, reason: problem };
  if (input.from !== undefined && !backlog.items.some((item) => item.id === input.from))
    return {
      ok: false,
      reason: `no item ${input.from} in ${backlog.domain} to file a finding from`,
    };
  const source = input.source?.trim();
  const finding: Finding = {
    id: `f${backlog.nextId}`,
    kind: input.kind,
    title: input.title.trim(),
    detail: input.detail?.trim() ?? null,
    ...(detail?.markdown === undefined ? {} : { detailMarkdown: detail.markdown }),
    path: input.path?.trim() ?? null,
    from: input.from ?? null,
    ...(source === undefined ? {} : { source }),
    ...(input.now === undefined ? {} : { createdAt: input.now }),
    status: "open",
    closedAt: null,
    outcome: null,
  };
  return {
    ok: true,
    backlog: linkRetroFinding(
      { ...backlog, findings: [...backlog.findings, finding], nextId: backlog.nextId + 1 },
      finding.id,
      source,
    ),
    value: finding,
  };
};

/**
 * Record a finding on the retro that filed it: a `retro:<name>` source names the retro delegate,
 * and the newest running retro under that name (else the newest under it) takes the finding id.
 */
const linkRetroFinding = (backlog: Backlog, id: string, source: string | undefined): Backlog => {
  const name = source?.startsWith("retro:") ? source.slice("retro:".length) : undefined;
  if (name === undefined || backlog.retros === undefined) return backlog;
  const named = backlog.retros.filter((retro) => retro.delegate.name === name);
  const running = named.filter((retro) => retro.status === "running");
  const target = running[running.length - 1] ?? named[named.length - 1];
  if (target === undefined) return backlog;
  return {
    ...backlog,
    retros: backlog.retros.map((retro) =>
      retro === target ? { ...retro, findings: [...retro.findings, id] } : retro,
    ),
  };
};

/**
 * Close a finding as acted on, or dismissed, with a one-line outcome or a Markdown `outcomeMarkdown`.
 * @param backlog Current document.
 * @param input Finding id, outcome, whether it was dismissed, and the time as an ISO string.
 * @returns The next document and the closed finding.
 */
export const addAskToFinding = (
  backlog: Backlog,
  input: ItemAskInput & { id: string },
): OpResult<Finding> => {
  const finding = backlog.findings.find((entry) => entry.id === input.id);
  if (!finding) return { ok: false, reason: `no finding ${input.id} in ${backlog.domain}` };
  if (finding.status !== "open")
    return { ok: false, reason: `${input.id} is already ${finding.status}` };
  const ask = askOf(input);
  if (!ask) return { ok: false, reason: "an ask needs --ask or --ask-md" };
  if (typeof ask === "string") return { ok: false, reason: ask };
  const added = { ...ask, id: `a${backlog.nextAskId ?? 1}` };
  const updated = { ...finding, asks: [...(finding.asks ?? []), added] };
  return {
    ok: true,
    backlog: {
      ...backlog,
      findings: backlog.findings.map((entry) => (entry.id === finding.id ? updated : entry)),
      nextAskId: (backlog.nextAskId ?? 1) + 1,
    },
    value: updated,
  };
};

const missingAsk = (id: string, askId: string, asks: readonly Ask[]): string => {
  const open = asks.flatMap((ask) => (ask.id === undefined ? [] : [ask.id]));
  return `${id} has no open ask ${askId}; open ask ids: ${open.join(", ") || "none"}`;
};

const recordDecisionInstead = (id: string): string =>
  `record it as a decision: coordinate item update ${id} --decided-md "<decision>"`;

export const answerFinding = (
  backlog: Backlog,
  input: {
    id: string;
    askId: string;
    answer: string;
    expectedAsk?: string;
    now: string;
    relayed?: boolean;
  },
): OpResult<Finding> => {
  const finding = backlog.findings.find((entry) => entry.id === input.id);
  if (!finding) return { ok: false, reason: `no finding ${input.id} in ${backlog.domain}` };
  const asks = finding.asks ?? [];
  const ask = asks.find((entry) => entry.id === input.askId);
  if (!ask) return { ok: false, reason: missingAsk(input.id, input.askId, asks) };
  if (input.expectedAsk !== undefined) {
    let expectedAsk: unknown;
    try {
      expectedAsk = JSON.parse(input.expectedAsk);
    } catch {
      return { ok: false, reason: "--expected-ask must be a JSON snapshot of the displayed ask" };
    }
    if (canonicalJson(ask) !== canonicalJson(expectedAsk))
      return { ok: false, reason: `${input.id}'s ask changed; refresh it before answering` };
  }
  const answer = input.answer.trim();
  if (!answer) return { ok: false, reason: "answer is empty" };
  if (/[\r\n]/.test(answer)) return { ok: false, reason: "answer must be one line" };
  const discussionNote = discussionNoteFromAnswer(answer);
  if (discussionNote !== undefined) {
    const at = input.now.slice(0, 10);
    const updated: Finding = {
      ...finding,
      asks: asks.map((entry) =>
        entry.id === ask.id ? { ...entry, discuss: { note: discussionNote, at } } : entry,
      ),
      discussions: [
        ...(finding.discussions ?? []),
        { text: discussionDecision(questionOf(ask), discussionNote), at },
      ],
    };
    return {
      ok: true,
      backlog: {
        ...backlog,
        findings: backlog.findings.map((entry) => (entry.id === finding.id ? updated : entry)),
      },
      value: updated,
    };
  }
  const updated: Finding = {
    ...finding,
    asks: asks.filter((entry) => entry.id !== ask.id),
    answered: [
      ...(finding.answered ?? []),
      {
        ...ask,
        discuss: null,
        answer,
        note: null,
        answeredAt: input.now.slice(0, 10),
        ...(input.relayed ? { relayed: true } : {}),
      },
    ],
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      findings: backlog.findings.map((entry) => (entry.id === finding.id ? updated : entry)),
    },
    value: updated,
  };
};

export const closeFinding = (
  backlog: Backlog,
  input: {
    id: string;
    outcome: string;
    outcomeMarkdown?: string | undefined;
    dismissed: boolean;
    now: string;
  },
): OpResult<Finding> => {
  const found = backlog.findings.find((entry) => entry.id === input.id);
  if (!found) return { ok: false, reason: `no finding ${input.id} in ${backlog.domain}` };
  if (found.status !== "open")
    return { ok: false, reason: `${input.id} is already ${found.status}` };
  const outcome = closingOutcome(input.id, input.outcome, input.outcomeMarkdown);
  if (typeof outcome === "string") return { ok: false, reason: outcome };
  const finding: Finding = {
    ...without(found, "outcomeMarkdown"),
    status: input.dismissed ? "dismissed" : "acted",
    ...(found.asks === undefined ? {} : { asks: [] }),
    closedAt: input.now,
    ...outcome,
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      findings: backlog.findings.map((entry) => (entry.id === finding.id ? finding : entry)),
    },
    value: finding,
  };
};

/**
 * Promote an open finding: add an open item titled after it (or the override), then close the
 * finding as acted with the outcome "promoted to <item id>".
 * @param backlog Current document.
 * @param input Finding id, optional one-line title override, and the time as an ISO string.
 * @returns The next document, the new item and the closed finding.
 */
export const promoteFinding = (
  backlog: Backlog,
  input: { id: string; title: string | undefined; now: string },
): OpResult<{ item: Item; finding: Finding }> => {
  const found = backlog.findings.find((entry) => entry.id === input.id);
  if (!found) return { ok: false, reason: `no finding ${input.id} in ${backlog.domain}` };
  if (found.status !== "open")
    return { ok: false, reason: `${input.id} is already ${found.status}` };
  const added = addItem(backlog, { title: input.title ?? found.title, now: input.now });
  if (!added.ok) return added;
  const asks = found.asks ?? [];
  const item =
    asks.length === 0
      ? added.value
      : {
          ...added.value,
          status: "waiting-user" as const,
          ask: asks[0] ?? null,
          asks,
        };
  const promoted = {
    ...added.backlog,
    items: added.backlog.items.map((entry) => (entry.id === item.id ? item : entry)),
  };
  const closed = closeFinding(promoted, {
    id: found.id,
    outcome: `promoted to ${added.value.id}`,
    dismissed: false,
    now: input.now,
  });
  if (!closed.ok) return closed;
  return { ok: true, backlog: closed.backlog, value: { item, finding: closed.value } };
};

/**
 * The field changes one `item update` applies. Unset fields, and empty lists, leave the item as it
 * is. Each `...Markdown` field is the Markdown form of the text field it names, and refused beside
 * it.
 */
export type ItemChangeInput = {
  id: string;
  status?: ItemStatus | undefined;
  outcome?: string | undefined;
  outcomeMarkdown?: string | undefined;
  decided?: string[] | undefined;
  decidedMarkdown?: string[] | undefined;
  touch?: string[] | undefined;
  untouch?: string[] | undefined;
  /** Blocker refs to add (`<id>` or `<domain>:<id>`); another domain's are checked by the caller. */
  blockedBy?: string[] | undefined;
  /** Blocker refs to remove. */
  unblock?: string[] | undefined;
  /** Canonical PR refs to link (see {@link Item.prs}). */
  pr?: string[] | undefined;
  /** Canonical PR refs to unlink. */
  removePr?: string[] | undefined;
  due?: string | null | undefined;
  now: string;
};

/** The ask an update attaches to an item or finding: the question and what frames it. */
export type ItemAskInput = {
  appendAsk?: boolean | undefined;
  ask?: string | undefined;
  askMarkdown?: string | undefined;
  context?: string | undefined;
  contextMarkdown?: string | undefined;
  options?: string[] | undefined;
  optionsMarkdown?: string[] | undefined;
  rec?: string | undefined;
  why?: string | undefined;
  whyMarkdown?: string | undefined;
};

/** The answer an update records against an ask, with its note and the stale-ask guard. */
export type ItemAnswerInput = {
  askId?: string | undefined;
  answer?: string | undefined;
  answerMarkdown?: string | undefined;
  /** Refuse an answer if the current ask differs from the panel's displayed ask snapshot. */
  expectedAsk?: string | undefined;
  answerSource?: "coordinator" | "user" | undefined;
  relayed?: boolean | undefined;
  note?: string | undefined;
  noteMarkdown?: string | undefined;
};

/** Everything one `item update` can change: its fields, an ask and an answer. */
export type ItemUpdate = ItemChangeInput & ItemAskInput & ItemAnswerInput;

/**
 * A stable JSON representation for comparing the ask snapshot supplied by the panel.
 * @param value A value from an ask snapshot.
 * @returns A JSON value with object keys sorted recursively.
 */
const canonicalJson = (value: unknown): string => {
  const normalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(normalize);
    if (entry !== null && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      const sortedKeys = Object.keys(record).reduce<string[]>((sorted, key) => {
        const index = sorted.findIndex((existing) => existing.localeCompare(key) > 0);
        return index < 0
          ? [...sorted, key]
          : [...sorted.slice(0, index), key, ...sorted.slice(index)];
      }, []);
      return Object.fromEntries(sortedKeys.map((key) => [key, normalize(record[key])]));
    }
    return entry;
  };
  return JSON.stringify(normalize(value));
};

/**
 * The decision an answer appends to its item, the one format `isAnswer` recognises.
 * @param question The ask's question.
 * @param answer The user's answer.
 * @returns The decision text.
 */
export const answerDecision = (question: string, answer: string): string =>
  `Re "${question}": ${answer}`;

/**
 * Read the reserved Discuss answer form, or return undefined for a real answer.
 * @param answer The submitted answer.
 * @returns The trimmed note, including an empty string for a request without a note.
 */
export const discussionNoteFromAnswer = (answer: string): string | undefined => {
  const trimmed = answer.trim();
  if (trimmed === "Discuss") return "";
  return trimmed.startsWith("Discuss:") ? trimmed.slice("Discuss:".length).trim() : undefined;
};

/**
 * The event text appended when the user asks to discuss an ask.
 * @param question The ask's question.
 * @param note The optional note.
 * @returns The discussion event text.
 */
export const discussionDecision = (question: string, note: string): string =>
  `Discuss "${question}"${note === "" ? "" : `: ${note.replace(/[\r\n]+/g, " ")}`}`;

const refuse = (reason: string): OpResult<Item> => ({ ok: false, reason });

/** The `updatedAt` stamp an item write carries, empty when the caller gave no time. */
const touched = (now: string | undefined): { updatedAt?: string } =>
  now === undefined ? {} : { updatedAt: now };

const isClosed = (status: ItemStatus): boolean => status === "done" || status === "dismissed";

const isDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const firstProblem = (field: string, values: readonly string[]): string | undefined =>
  values.map((value) => oneLine(field, value)).find((problem) => problem !== undefined);

const flatten = (text: string): string => text.replace(/[\r\n]+/g, " ").trim();

/**
 * Split `<label> :: <detail>` options into labels and details, refusing a multi-line label. A
 * Markdown option's detail may span lines.
 */
const parseOptions = (
  flag: string,
  options: string[],
  markdown: boolean,
): { labels: string[]; details: string[] } | string => {
  const parsed = options.map((option) => {
    const delimiter = option.indexOf(" :: ");
    const label = (delimiter === -1 ? option : option.slice(0, delimiter)).trim();
    const detail = delimiter === -1 ? "" : option.slice(delimiter + 4);
    return { label, detail: markdown ? trimMarkdown(detail) : detail.trim() };
  });
  if (!markdown) {
    const problem = firstProblem(flag, options);
    if (problem) return problem;
  }
  const labels = parsed.map(({ label }) => label);
  const labelProblem = firstProblem(flag, labels);
  if (labelProblem) return labelProblem;
  return { labels, details: parsed.map(({ detail }) => detail) };
};

/**
 * The ask an update attaches: undefined when it sets none, or why its parts do not fit together.
 */
export const askOf = (input: ItemAskInput): Ask | undefined | string => {
  const options = input.options ?? [];
  const optionsMarkdown = input.optionsMarkdown ?? [];
  const question = proseInput("ask", input.ask, input.askMarkdown, true);
  if (typeof question === "string") return question;
  if (question === undefined) {
    const parts = [
      input.context,
      input.contextMarkdown,
      input.rec,
      input.why,
      input.whyMarkdown,
    ].some((part) => part !== undefined);
    return parts || options.length > 0 || optionsMarkdown.length > 0
      ? "--context, --option, --rec and --why need --ask"
      : undefined;
  }
  const context = proseInput("context", input.context, input.contextMarkdown, false);
  if (typeof context === "string") return context;
  const why = proseInput("why", input.why, input.whyMarkdown, false);
  if (typeof why === "string") return why;
  if (options.length > 0 && optionsMarkdown.length > 0)
    return "--option and --option-md cannot be combined";
  const problem =
    (question.text === null ? undefined : oneLine("ask", question.text)) ??
    (context?.text == null ? undefined : oneLine("context", context.text)) ??
    (why?.text == null ? undefined : oneLine("why", why.text));
  if (problem) return problem;
  const markdownOptions = optionsMarkdown.length > 0;
  const parsed = markdownOptions
    ? parseOptions("option-md", optionsMarkdown, true)
    : parseOptions("option", options, false);
  if (typeof parsed === "string") return parsed;
  const { labels, details } = parsed;
  const optionDetails = details.some(Boolean) ? details : undefined;
  if (new Set(labels).size !== labels.length)
    return `--${markdownOptions ? "option-md" : "option"} values must be unique`;
  const rec = input.rec?.trim();
  if (rec !== undefined && !labels.includes(rec))
    return `--rec ${rec} must be one of the --option values: ${labels.length > 0 ? labels.join(", ") : "(none)"}`;
  if (why !== undefined && rec === undefined)
    return why.text === null ? "--why-md needs --rec" : "--why needs --rec";
  return {
    ...(question.text === null
      ? { questionMarkdown: question.markdown }
      : { question: question.text.trim() }),
    context: context?.text?.trim() ?? null,
    ...(context?.markdown === undefined ? {} : { contextMarkdown: context.markdown }),
    options: labels,
    ...(optionDetails === undefined
      ? {}
      : markdownOptions
        ? { optionDetailsMarkdown: optionDetails }
        : { optionDetails }),
    rec: rec ?? null,
    recReason: why?.text?.trim() ?? null,
    ...(why?.markdown === undefined ? {} : { recReasonMarkdown: why.markdown }),
    discuss: null,
  };
};

/**
 * An item's blocker refs after an update: `unblock` removed, then `add` appended in order. Refused
 * for a malformed ref, the item itself, an item this backlog does not hold, a ref to remove that
 * is not listed, and a ref that closes a cycle within this backlog.
 */
const nextBlockers = (
  backlog: Backlog,
  found: Item,
  add: readonly string[],
  unblock: readonly string[],
): string[] | string => {
  const stored = (flag: string, ref: string): string | { problem: string } => {
    const parsed = parseBlockerRef(ref);
    if (parsed === undefined)
      return { problem: `--${flag} ${ref.trim()} must look like i3 or <domain>:i3` };
    return blockerRefText(parsed, backlog.domain);
  };
  const refs = [...(found.blockedBy ?? [])];
  for (const ref of unblock) {
    const text = stored("unblock", ref);
    if (typeof text !== "string") return text.problem;
    if (!refs.includes(text)) return `${found.id} is not blocked by ${text}`;
    refs.splice(refs.indexOf(text), 1);
  }
  const local = new Map(backlog.items.map((item) => [item.id, item] as const));
  for (const ref of add) {
    const text = stored("blocked-by", ref);
    if (typeof text !== "string") return text.problem;
    if (text === found.id) return `${found.id} cannot be blocked by itself`;
    if (!text.includes(":") && !local.has(text)) return `no item ${text} in ${backlog.domain}`;
    if (!refs.includes(text)) refs.push(text);
  }
  // A cycle within this backlog: walk the local blockers of each new ref back to the item.
  const waitsOn = (item: Item): string[] =>
    (item.id === found.id ? refs : (item.blockedBy ?? [])).filter((ref) => !ref.includes(":"));
  for (const start of refs.filter((ref) => !ref.includes(":"))) {
    const seen = new Set<string>();
    const path = [start];
    const stack = [{ id: start, path }];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (next.id === found.id)
        return `${found.id} cannot wait on ${start}: ${[found.id, ...next.path].join(" waits on ")}`;
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      const item = local.get(next.id);
      if (item !== undefined)
        for (const ref of waitsOn(item)) stack.push({ id: ref, path: [...next.path, ref] });
    }
  }
  return refs;
};

/**
 * Apply an update to an item, refusing a result that breaks an item invariant.
 * @param backlog Current document.
 * @param input The changes, and the time as an ISO string.
 * @returns The next document and the updated item.
 */
export const updateItem = (backlog: Backlog, input: ItemUpdate): OpResult<Item> => {
  const found = backlog.items.find((item) => item.id === input.id);
  if (!found) return refuse(`no item ${input.id} in ${backlog.domain}`);
  let expectedAsk: unknown;
  if (input.expectedAsk !== undefined) {
    if (input.answer === undefined && input.answerMarkdown === undefined)
      return refuse("--expected-ask needs --answer or --answer-md");
    try {
      expectedAsk = JSON.parse(input.expectedAsk);
    } catch {
      return refuse("--expected-ask must be a JSON snapshot of the displayed ask");
    }
  }
  const decided = input.decided ?? [];
  const decidedMarkdown = input.decidedMarkdown ?? [];
  const touch = input.touch ?? [];
  const untouch = input.untouch ?? [];
  const unchanged =
    input.status === undefined &&
    input.outcome === undefined &&
    input.outcomeMarkdown === undefined &&
    decided.length === 0 &&
    decidedMarkdown.length === 0 &&
    touch.length === 0 &&
    untouch.length === 0 &&
    (input.blockedBy ?? []).length === 0 &&
    (input.unblock ?? []).length === 0 &&
    (input.pr ?? []).length === 0 &&
    (input.removePr ?? []).length === 0 &&
    input.due === undefined &&
    input.ask === undefined &&
    input.askMarkdown === undefined &&
    input.context === undefined &&
    input.contextMarkdown === undefined &&
    (input.options ?? []).length === 0 &&
    (input.optionsMarkdown ?? []).length === 0 &&
    input.rec === undefined &&
    input.why === undefined &&
    input.whyMarkdown === undefined &&
    input.answer === undefined &&
    input.answerMarkdown === undefined &&
    input.expectedAsk === undefined &&
    input.note === undefined &&
    input.noteMarkdown === undefined;
  if (unchanged) return refuse(`nothing to update on ${input.id}`);
  const problem =
    firstProblem("decided", decided) ??
    (decidedMarkdown.some((entry) => entry.trim() === "") ? "--decided-md is empty" : undefined) ??
    firstProblem("touch", touch) ??
    firstProblem("untouch", untouch);
  if (problem) return refuse(problem);
  const rawAsk = askOf(input);
  if (typeof rawAsk === "string") return refuse(rawAsk);
  const asked = rawAsk === undefined ? undefined : { ...rawAsk, id: `a${backlog.nextAskId ?? 1}` };
  const answer = proseInput("answer", input.answer, input.answerMarkdown, true);
  if (typeof answer === "string") return refuse(answer);
  const note = proseInput("note", input.note, input.noteMarkdown, false);
  if (typeof note === "string") return refuse(note);
  const outcome = proseInput("outcome", input.outcome, input.outcomeMarkdown, false);
  if (typeof outcome === "string") return refuse(outcome);
  const answerText = answer === undefined ? undefined : (answer.text ?? answer.markdown);
  const openAsks = found.asks ?? (found.ask === null ? [] : [found.ask]);
  const activeAsk =
    input.askId === undefined
      ? (found.ask ?? openAsks.at(-1) ?? null)
      : (openAsks.find((entry) => entry.id === input.askId) ?? null);
  if (input.askId !== undefined && activeAsk === null)
    return refuse(missingAsk(input.id, input.askId, openAsks));
  if (
    input.expectedAsk !== undefined &&
    (activeAsk === null || canonicalJson(activeAsk) !== canonicalJson(expectedAsk))
  )
    return refuse(`${input.id}'s ask changed; refresh it before answering`);
  if (answer?.text === null) {
    if (discussionNoteFromAnswer(answer.markdown) !== undefined)
      return refuse("a Discuss request is plain: pass it with --answer");
    if (activeAsk?.options.includes(answer.markdown))
      return refuse(`${answer.markdown} is an option label: pass it with --answer`);
  }
  const discussionAnswerNote =
    answer?.text == null ? undefined : discussionNoteFromAnswer(answer.text);
  const discussionNote =
    discussionAnswerNote === undefined
      ? undefined
      : [discussionAnswerNote, note?.text ?? note?.markdown ?? ""]
          .filter(Boolean)
          .join(note?.markdown === undefined ? "; " : "\n\n");
  if (note !== undefined && answer === undefined)
    return refuse(
      `${note.text === null ? "--note-md" : "--note"} needs --answer; ${recordDecisionInstead(input.id)}`,
    );
  if (answerText !== undefined) {
    if (asked) return refuse("--answer and --ask cannot be combined");
    if (!activeAsk)
      return refuse(`${input.id} has no ask to answer; ${recordDecisionInstead(input.id)}`);
    const unanswerable = oneLine("answer", answerText);
    if (unanswerable) return refuse(unanswerable);
    if (
      discussionNote !== undefined &&
      input.status !== undefined &&
      input.status !== "waiting-user"
    )
      return refuse("a Discuss answer must keep status waiting-user");
  }
  const touches = [...found.touches];
  for (const path of untouch.map((entry) => entry.trim())) {
    if (!touches.includes(path)) return refuse(`${input.id} does not touch ${path}`);
    touches.splice(touches.indexOf(path), 1);
  }
  for (const path of touch.map((entry) => entry.trim()))
    if (!touches.includes(path)) touches.push(path);
  const blockedBy = nextBlockers(backlog, found, input.blockedBy ?? [], input.unblock ?? []);
  if (typeof blockedBy === "string") return refuse(blockedBy);
  const prs = nextPrs(found, input.pr ?? [], input.removePr ?? []);
  if (typeof prs === "string") return refuse(prs);
  if (typeof input.due === "string" && !isDate(input.due))
    return refuse("due must be a date as YYYY-MM-DD");
  if (outcome !== undefined && !(input.status && isClosed(input.status)))
    return refuse(
      `--${outcome.text === null ? "outcome-md" : "outcome"} needs --status done or dismissed`,
    );

  const at = input.now.slice(0, 10);
  const discussed = (ask: Ask, text: string): Ask => ({
    ...ask,
    discuss:
      note?.markdown === undefined ? { note: text, at } : { note: "", noteMarkdown: text, at },
  });
  const noteSource = note === undefined ? undefined : (note.text ?? note.markdown);
  let item: Item = {
    ...without(without(without(found, "blockedBy"), "asks"), "prs"),
    updatedAt: input.now,
    ...(blockedBy.length === 0 ? {} : { blockedBy }),
    ...(prs.length === 0 ? {} : { prs }),
    status:
      discussionNote !== undefined
        ? "waiting-user"
        : (input.status ??
          (answerText !== undefined &&
          found.ask !== null &&
          (input.answerSource ?? "coordinator") === "user"
            ? "answered"
            : found.status)),
    touches,
    due: input.due === undefined ? found.due : input.due,
    ...(() => {
      const currentAsks = found.asks ?? (found.ask ? [found.ask] : []);
      const answeredId = input.askId ?? activeAsk?.id ?? currentAsks.at(-1)?.id;
      const asks =
        asked !== undefined
          ? input.appendAsk === true
            ? [...currentAsks, asked]
            : [asked]
          : answerText !== undefined && discussionNote === undefined
            ? currentAsks.filter((entry) => entry.id !== answeredId)
            : discussionNote !== undefined && activeAsk !== null
              ? currentAsks.map((entry) =>
                  entry.id === activeAsk.id ? discussed(entry, discussionNote) : entry,
                )
              : currentAsks;
      return asks.length === 0 ? {} : { asks };
    })(),
    ask:
      asked ??
      (answerText === undefined
        ? (found.ask ?? found.asks?.at(-1) ?? null)
        : discussionNote === undefined
          ? ((found.asks ?? []).filter((entry) => entry.id !== activeAsk?.id).at(-1) ?? null)
          : activeAsk === null
            ? null
            : discussed(activeAsk, discussionNote)),
    answered:
      answer !== undefined && activeAsk && discussionNote === undefined
        ? [
            ...found.answered,
            {
              ...activeAsk,
              discuss: null,
              ...(answer.text === null
                ? { answerMarkdown: answer.markdown }
                : { answer: answer.text.trim() }),
              note: note?.text || null,
              ...(note?.markdown === undefined ? {} : { noteMarkdown: note.markdown }),
              answeredAt: at,
              ...(input.relayed ? { relayed: true } : {}),
            },
          ]
        : found.answered,
    decided: [
      ...found.decided,
      ...(answerText !== undefined && activeAsk
        ? [
            {
              text:
                discussionNote === undefined
                  ? `${answerDecision(questionOf(activeAsk), answerText.trim())}${noteSource?.trim() ? `. Note: ${flatten(noteSource)}` : ""}`
                  : discussionDecision(questionOf(activeAsk), discussionNote),
              at,
              ...(discussionNote === undefined
                ? {
                    source: input.answerSource ?? "coordinator",
                    ...(input.relayed ? { relayed: true } : {}),
                  }
                : {}),
            },
          ]
        : []),
      ...decided.map((text) => ({ text: text.trim(), at })),
      ...decidedMarkdown.map((markdown) => ({ markdown: trimMarkdown(markdown), at })),
    ],
  };
  if (asked && isClosed(input.status ?? found.status))
    return refuse("an ask needs an item that is not done or dismissed");
  if (input.status && isClosed(input.status)) {
    if (isClosed(found.status)) return refuse(`${input.id} is already ${found.status}`);
    if (outcome?.text === null)
      item = {
        ...without(item, "outcomeMarkdown"),
        ask: null,
        ...(found.asks === undefined && found.ask === null ? {} : { asks: [] }),
        closedAt: input.now,
        outcome: null,
        outcomeMarkdown: outcome.markdown,
      };
    else {
      if (outcome === undefined || oneLine("outcome", outcome.text))
        return refuse(`${input.id} needs --outcome to become ${input.status}`);
      item = {
        ...without(item, "outcomeMarkdown"),
        ask: null,
        ...(found.asks === undefined && found.ask === null ? {} : { asks: [] }),
        closedAt: input.now,
        outcome: outcome.text.trim(),
      };
    }
  } else if (isClosed(found.status) && !isClosed(item.status))
    item = { ...without(item, "outcomeMarkdown"), closedAt: null, outcome: null };
  // Setting a status (even the one it has, as a coordinator already building it does), a status
  // change from a Discuss answer, or an ask answers a pending start request.
  if (
    item.startRequested !== undefined &&
    (input.status !== undefined || item.status !== found.status || asked !== undefined)
  )
    item = without(item, "startRequested");
  if (item.status === "delegated" && item.delegates.length === 0)
    return refuse(
      `${input.id} cannot be delegated without a delegate; use --status building for work done in this session`,
    );
  if (item.status === "waiting-user" && item.ask === null && item.decided.length === 0)
    return refuse(
      `${input.id} cannot wait on the user without an ask (--ask) or a decision naming the pending integration (--decided)`,
    );
  return {
    ok: true,
    backlog: {
      ...backlog,
      items: backlog.items.map((entry) => (entry.id === item.id ? item : entry)),
      ...(asked === undefined ? {} : { nextAskId: (backlog.nextAskId ?? 1) + 1 }),
    },
    value: item,
  };
};

const sequence = (record: Item | Finding): number => Number(record.id.slice(1));

/**
 * How many closed items and findings, together, a document keeps.
 */
export const RETAINED_CLOSED = 50;

/**
 * Split off the closed items and findings beyond the newest `keep`, by close time.
 * @param backlog Current document.
 * @param keep How many closed records stay.
 * @returns The document without them, and the removed records oldest first.
 */
export const retain = (
  backlog: Backlog,
  keep: number,
): { backlog: Backlog; archived: (Item | Finding)[] } => {
  const closed: (Item | Finding)[] = [...backlog.items, ...backlog.findings].filter(
    (record) => record.closedAt !== null,
  );
  // Copy-then-sort, not toSorted: this module is bundled into Herdr, whose lib lacks ES2023.
  const archived = [...closed]
    // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy; see above.
    .sort(
      (a: Item | Finding, b: Item | Finding) =>
        (a.closedAt ?? "").localeCompare(b.closedAt ?? "") || sequence(a) - sequence(b),
    )
    .slice(0, Math.max(0, closed.length - keep));
  if (archived.length === 0) return { backlog, archived };
  const gone = new Set(archived.map((record) => record.id));
  return {
    backlog: {
      ...backlog,
      items: backlog.items.filter((item) => !gone.has(item.id)),
      findings: backlog.findings.filter((finding) => !gone.has(finding.id)),
    },
    archived,
  };
};

/**
 * Which Boundary list a path belongs to.
 */
export type BoundaryList = "owned" | "adjacent";

const boundaryPath = (path: string): string | undefined => {
  if (path === "") return "path is empty";
  if (/[\r\n]/.test(path)) return "path must be one line";
  if (!path.startsWith("/")) return `${path} is not an absolute path`;
  return undefined;
};

/**
 * Add an absolute path to the owned or adjacent Boundary. A path already in that list is kept
 * once; a path in the other list is refused, so the two lists never overlap.
 * @param backlog Current document.
 * @param input The absolute path and which list.
 * @returns The next document and whether the path was added.
 */
export const addBoundary = (
  backlog: Backlog,
  input: { path: string; list: BoundaryList },
): OpResult<{ added: boolean }> => {
  const problem = boundaryPath(input.path);
  if (problem) return { ok: false, reason: problem };
  const other: BoundaryList = input.list === "owned" ? "adjacent" : "owned";
  if (backlog.boundary[other].includes(input.path))
    return {
      ok: false,
      reason: `${input.path} is already ${other}; remove it first: coordinate backlog boundary rm ${input.path}${other === "adjacent" ? " --adjacent" : ""}`,
    };
  if (backlog.boundary[input.list].includes(input.path))
    return { ok: true, backlog, value: { added: false } };
  return {
    ok: true,
    backlog: {
      ...backlog,
      boundary: {
        ...backlog.boundary,
        [input.list]: [...backlog.boundary[input.list], input.path],
      },
    },
    value: { added: true },
  };
};

// A Boundary with its checkout map, the key dropped while the map is empty.
const withCheckouts = (boundary: Boundary, checkouts: Checkouts): Boundary => {
  const { checkouts: _dropped, ...rest } = boundary;
  return Object.keys(checkouts).length === 0 ? rest : { ...rest, checkouts };
};

/**
 * Record where an owned path's repo is checked out on another machine. The caller validates the
 * machine name against Herdr; a second, different checkout on the same machine is refused.
 * @param backlog Current document.
 * @param input The owned path, the Herdr machine name and the absolute path on that machine.
 * @returns The next document and whether the entry was added.
 */
export const addCheckout = (
  backlog: Backlog,
  input: { path: string; machine: string; checkout: string },
): OpResult<{ added: boolean }> => {
  if (!backlog.boundary.owned.includes(input.path))
    return {
      ok: false,
      reason: `${input.path} is not in the owned Boundary; checkouts are recorded only on owned paths`,
    };
  if (input.checkout === "") return { ok: false, reason: "checkout path is empty" };
  if (/[\r\n]/.test(input.checkout)) return { ok: false, reason: "checkout path must be one line" };
  if (!input.checkout.startsWith("/"))
    return { ok: false, reason: `${input.checkout} is not an absolute path` };
  const current = backlog.boundary.checkouts?.[input.path] ?? {};
  const existing = current[input.machine];
  if (existing === input.checkout) return { ok: true, backlog, value: { added: false } };
  if (existing !== undefined)
    return {
      ok: false,
      reason: `${input.path} already has a checkout on ${input.machine} at ${existing}; remove it first: coordinate backlog boundary rm ${input.path} --machine ${input.machine}`,
    };
  return {
    ok: true,
    backlog: {
      ...backlog,
      boundary: withCheckouts(backlog.boundary, {
        ...backlog.boundary.checkouts,
        [input.path]: { ...current, [input.machine]: input.checkout },
      }),
    },
    value: { added: true },
  };
};

/**
 * Remove an owned path's checkout on one machine.
 * @param backlog Current document.
 * @param input The owned path and the Herdr machine name.
 * @returns The next document; refused when no such entry is recorded.
 */
export const removeCheckout = (
  backlog: Backlog,
  input: { path: string; machine: string },
): OpResult<null> => {
  const current = backlog.boundary.checkouts?.[input.path] ?? {};
  if (current[input.machine] === undefined)
    return { ok: false, reason: `${input.path} has no checkout on ${input.machine}` };
  const remaining = { ...current };
  delete remaining[input.machine];
  const checkouts = { ...backlog.boundary.checkouts };
  if (Object.keys(remaining).length === 0) delete checkouts[input.path];
  else checkouts[input.path] = remaining;
  return {
    ok: true,
    backlog: { ...backlog, boundary: withCheckouts(backlog.boundary, checkouts) },
    value: null,
  };
};

/**
 * Remove a path from the owned or adjacent Boundary.
 * @param backlog Current document.
 * @param input The absolute path and which list.
 * @returns The next document; refused when the list does not hold the path.
 */
export const removeBoundary = (
  backlog: Backlog,
  input: { path: string; list: BoundaryList },
): OpResult<null> => {
  if (!backlog.boundary[input.list].includes(input.path))
    return { ok: false, reason: `${input.path} is not in the ${input.list} Boundary` };
  const rest = { ...backlog.boundary.checkouts };
  delete rest[input.path];
  return {
    ok: true,
    backlog: {
      ...backlog,
      boundary: withCheckouts(
        {
          ...backlog.boundary,
          [input.list]: backlog.boundary[input.list].filter((path) => path !== input.path),
        },
        rest,
      ),
    },
    value: null,
  };
};

/**
 * A policy's body: one-line `text` (deprecated) or block `markdown`, exactly one.
 */
const policyBody = (
  text: string | undefined,
  markdown: string | undefined,
): { text: string } | { markdown: string } | string => {
  if (markdown !== undefined) {
    if (text !== undefined) return "pass the policy as text or --md, not both";
    return markdown.trim() === "" ? "--md is empty" : { markdown: trimMarkdown(markdown) };
  }
  if (text === undefined) return "pass the policy with --md";
  return oneLine("text", text) ?? { text };
};

/**
 * Add a reusable policy with a stable short id.
 * @param backlog Current document.
 * @param input The policy as text or Markdown, date as YYYY-MM-DD, and the wiki page it cites, if any.
 * @returns The next document and the new policy.
 */
export const addPolicy = (
  backlog: Backlog,
  input: {
    text: string | undefined;
    markdown?: string | undefined;
    at: string;
    wiki: string | undefined;
  },
): OpResult<Policy> => {
  const body = policyBody(input.text, input.markdown);
  if (typeof body === "string") return { ok: false, reason: body };
  const problem = input.wiki === undefined ? undefined : oneLine("--wiki", input.wiki);
  if (problem) return { ok: false, reason: problem };
  if (!isDate(input.at)) return { ok: false, reason: "--at must be YYYY-MM-DD" };
  const policy: Policy = {
    id: `p${backlog.nextPolicyId}`,
    ...body,
    at: input.at,
    ...(input.wiki === undefined ? {} : { wiki: input.wiki }),
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      policies: [...backlog.policies, policy],
      nextPolicyId: backlog.nextPolicyId + 1,
    },
    value: policy,
  };
};

/**
 * Remove a policy by its stable id.
 * @param backlog Current document.
 * @param id Policy id.
 * @returns The next document and the removed policy.
 */
export const removePolicy = (backlog: Backlog, id: string): OpResult<Policy> => {
  const policy = backlog.policies.find((entry) => entry.id === id);
  if (!policy) return { ok: false, reason: `no policy ${id} in ${backlog.domain}` };
  return {
    ok: true,
    backlog: { ...backlog, policies: backlog.policies.filter((entry) => entry.id !== id) },
    value: policy,
  };
};

/**
 * Replace a policy's text or Markdown and date while preserving its stable id, and its wiki
 * citation unless a new one is given.
 * @param backlog Current document.
 * @param input The policy id, replacement text or Markdown, date, and the page to cite instead,
 * if any.
 * @returns The next document and the updated policy.
 */
export const replacePolicy = (
  backlog: Backlog,
  input: {
    id: string;
    text: string | undefined;
    markdown?: string | undefined;
    at: string;
    wiki?: string | undefined;
  },
): OpResult<Policy> => {
  const found = backlog.policies.find((entry) => entry.id === input.id);
  if (!found) return { ok: false, reason: `no policy ${input.id} in ${backlog.domain}` };
  const body = policyBody(input.text, input.markdown);
  if (typeof body === "string") return { ok: false, reason: body };
  const problem = input.wiki === undefined ? undefined : oneLine("--wiki", input.wiki);
  if (problem) return { ok: false, reason: problem };
  if (!isDate(input.at)) return { ok: false, reason: "--at must be YYYY-MM-DD" };
  const cited = input.wiki ?? found.wiki;
  const policy: Policy = {
    id: found.id,
    ...body,
    at: input.at,
    ...(cited === undefined ? {} : { wiki: cited }),
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      policies: backlog.policies.map((entry) => (entry.id === policy.id ? policy : entry)),
    },
    value: policy,
  };
};

/**
 * Set the domain's focus line, as text or inline Markdown, or clear it with null.
 * @param backlog Current document.
 * @param input The focus line, or null, or its inline Markdown form.
 * @returns The next document and the focus now stored.
 */
export const setFocus = (
  backlog: Backlog,
  input: { focus: string | null; markdown?: string | undefined },
): OpResult<string | null> => {
  const rest = without(backlog, "focusMarkdown");
  if (input.markdown !== undefined) {
    if (input.focus !== null)
      return { ok: false, reason: "pass the focus as text or --md, not both" };
    if (input.markdown.trim() === "")
      return { ok: false, reason: "focus is empty; pass --clear to clear it" };
    const problem = oneLine("focus", input.markdown.trim());
    if (problem) return { ok: false, reason: problem };
    const focusMarkdown = input.markdown.trim();
    return { ok: true, backlog: { ...rest, focus: null, focusMarkdown }, value: focusMarkdown };
  }
  if (input.focus === null) return { ok: true, backlog: { ...rest, focus: null }, value: null };
  if (input.focus.trim() === "")
    return { ok: false, reason: "focus is empty; pass --clear to clear it" };
  const problem = oneLine("focus", input.focus);
  if (problem) return { ok: false, reason: problem };
  const focus = input.focus.trim();
  return { ok: true, backlog: { ...rest, focus }, value: focus };
};

/**
 * How many undelivered edits a document keeps; the oldest drop past this, so a domain whose
 * coordinator never runs does not grow without bound.
 */
export const RETAINED_EDITS = 100;

/**
 * Record a change the user made from outside every Herdr terminal, for the watcher's `edited`
 * event, with the next never-reused id.
 * @param backlog The document after the change.
 * @param edit What changed, without its id.
 * @returns The document with the pending edit appended.
 */
export const recordEdit = (backlog: Backlog, edit: Omit<RecordEdit, "id">): Backlog => {
  const next = backlog.nextEditId ?? 1;
  const edits = [...(backlog.edits ?? []), { id: `c${next}`, ...edit }];
  return {
    ...backlog,
    edits: edits.slice(Math.max(0, edits.length - RETAINED_EDITS)),
    nextEditId: next + 1,
  };
};

/**
 * Drop delivered edits by id; the key goes away with the last one. Ids not pending are ignored.
 * @param backlog Current document.
 * @param ids The delivered edits' ids.
 * @returns The next document and how many edits it dropped.
 */
export const clearEdits = (backlog: Backlog, ids: readonly string[]): OpResult<number> => {
  const gone = new Set(ids);
  const pending = backlog.edits ?? [];
  const kept = pending.filter((edit) => !gone.has(edit.id));
  if (kept.length === pending.length) return { ok: true, backlog, value: 0 };
  const rest = without(backlog, "edits");
  return {
    ok: true,
    backlog: kept.length === 0 ? rest : { ...rest, edits: kept },
    value: pending.length - kept.length,
  };
};

/**
 * One field's change, before and after, for the caller to record as a pending edit.
 */
export type FieldChange = { old: string | null; new: string | null };

const blockMarkdown = (flag: string, value: string): string | { problem: string } =>
  value.trim() === "" ? { problem: `${flag} is empty` } : trimMarkdown(value);

/**
 * Edit an item's title (one plain line: titles have no Markdown form) or, on a closed item, its
 * outcome (Markdown, replacing the plain text).
 * @param backlog Current document.
 * @param input Item id, which field, and the new value.
 * @returns The next document, the item, and the change.
 */
export const editItem = (
  backlog: Backlog,
  input: { id: string; field: "title" | "outcome"; value: string; now?: string },
): OpResult<{ item: Item; change: FieldChange }> => {
  const found = backlog.items.find((item) => item.id === input.id);
  if (!found) return { ok: false, reason: `no item ${input.id} in ${backlog.domain}` };
  let item: Item;
  let change: FieldChange;
  if (input.field === "title") {
    const problem = oneLine("--title", input.value);
    if (problem) return { ok: false, reason: problem };
    item = { ...found, ...touched(input.now), title: input.value.trim() };
    change = { old: found.title, new: item.title };
  } else {
    if (!isClosed(found.status))
      return {
        ok: false,
        reason: `${input.id} is ${found.status}; only a closed item has an outcome`,
      };
    const markdown = blockMarkdown("--outcome-md", input.value);
    if (typeof markdown !== "string") return { ok: false, reason: markdown.problem };
    item = { ...found, ...touched(input.now), outcome: null, outcomeMarkdown: markdown };
    change = { old: proseOf(found.outcome, found.outcomeMarkdown), new: markdown };
  }
  return {
    ok: true,
    backlog: {
      ...backlog,
      items: backlog.items.map((entry) => (entry.id === item.id ? item : entry)),
    },
    value: { item, change },
  };
};

const proseOf = (text: string | null | undefined, markdown: string | undefined): string | null =>
  markdown !== undefined && markdown !== ""
    ? markdown
    : text === undefined || text === ""
      ? null
      : text;

/**
 * Replace (with Markdown, keeping its date) or delete one of an item's decisions, addressed by
 * `decisionKey`. A key that no longer matches the stored entry is refused as stale, so two
 * writers cannot change the wrong decision. Answer and discussion records are read-only, and a
 * waiting-user item keeps the decision it waits on when it has no ask.
 * @param backlog Current document.
 * @param input Item id, the decision's key, and its new Markdown, or null to delete it.
 * @returns The next document, the item, and the change.
 */
export const editDecision = (
  backlog: Backlog,
  input: { id: string; key: string; markdown: string | null; now?: string },
): OpResult<{ item: Item; change: FieldChange }> => {
  const found = backlog.items.find((item) => item.id === input.id);
  if (!found) return { ok: false, reason: `no item ${input.id} in ${backlog.domain}` };
  const index = Number(/^(\d+):/.exec(input.key)?.[1] ?? Number.NaN);
  const entry = Number.isInteger(index) ? found.decided[index] : undefined;
  if (entry === undefined || decisionKey(entry, index) !== input.key)
    return {
      ok: false,
      reason: `${input.id} has no decision ${input.key}; it changed since it was read, so reload and try again (its decisions now: ${
        found.decided.map((current, at) => decisionKey(current, at)).join(", ") || "none"
      })`,
    };
  if (!isEditableDecision(entry))
    return {
      ok: false,
      reason: `decision ${input.key} on ${input.id} records an answer or discussion request, which stays as recorded`,
    };
  const old = proseOf(entry.text, entry.markdown);
  let decided: Item["decided"];
  let after: string | null;
  if (input.markdown === null) {
    decided = found.decided.filter((_entry, at) => at !== index);
    if (found.status === "waiting-user" && found.ask === null && decided.length === 0)
      return {
        ok: false,
        reason: `${input.id} is waiting-user on this decision with no ask; change its status before deleting it`,
      };
    after = null;
  } else {
    const markdown = blockMarkdown("--md", input.markdown);
    if (typeof markdown !== "string") return { ok: false, reason: markdown.problem };
    decided = found.decided.map((current, at) =>
      at === index ? { markdown, at: current.at } : current,
    );
    after = markdown;
  }
  const item: Item = { ...found, ...touched(input.now), decided };
  return {
    ok: true,
    backlog: {
      ...backlog,
      items: backlog.items.map((current) => (current.id === item.id ? item : current)),
    },
    value: { item, change: { old, new: after } },
  };
};

/**
 * Edit a finding's title (one plain line), detail (Markdown), or, on a closed finding, its
 * outcome (Markdown), each Markdown value replacing the plain text.
 * @param backlog Current document.
 * @param input Finding id, which field, and the new value.
 * @returns The next document, the finding, and the change.
 */
export const editFinding = (
  backlog: Backlog,
  input: { id: string; field: "title" | "detail" | "outcome"; value: string },
): OpResult<{ finding: Finding; change: FieldChange }> => {
  const found = backlog.findings.find((finding) => finding.id === input.id);
  if (!found) return { ok: false, reason: `no finding ${input.id} in ${backlog.domain}` };
  let finding: Finding;
  let change: FieldChange;
  if (input.field === "title") {
    const problem = oneLine("--title", input.value);
    if (problem) return { ok: false, reason: problem };
    finding = { ...found, title: input.value.trim() };
    change = { old: found.title, new: finding.title };
  } else if (input.field === "detail") {
    const markdown = blockMarkdown("--detail-md", input.value);
    if (typeof markdown !== "string") return { ok: false, reason: markdown.problem };
    finding = { ...found, detail: null, detailMarkdown: markdown };
    change = { old: proseOf(found.detail, found.detailMarkdown), new: markdown };
  } else {
    if (found.status === "open")
      return { ok: false, reason: `${input.id} is open; only a closed finding has an outcome` };
    const markdown = blockMarkdown("--outcome-md", input.value);
    if (typeof markdown !== "string") return { ok: false, reason: markdown.problem };
    finding = { ...found, outcome: null, outcomeMarkdown: markdown };
    change = { old: proseOf(found.outcome, found.outcomeMarkdown), new: markdown };
  }
  return {
    ok: true,
    backlog: {
      ...backlog,
      findings: backlog.findings.map((entry) => (entry.id === finding.id ? finding : entry)),
    },
    value: { finding, change },
  };
};

/**
 * Replace a Boundary path in place, keeping its position and, for an owned path, its checkouts.
 * The new path must not already be in either list.
 * @param backlog Current document.
 * @param input Which list, the path now listed, and the absolute path to list instead.
 * @returns The next document.
 */
export const replaceBoundary = (
  backlog: Backlog,
  input: { list: BoundaryList; from: string; to: string },
): OpResult<null> => {
  if (!backlog.boundary[input.list].includes(input.from))
    return { ok: false, reason: `${input.from} is not in the ${input.list} Boundary` };
  const problem = boundaryPath(input.to);
  if (problem) return { ok: false, reason: problem };
  if (input.to === input.from) return { ok: true, backlog, value: null };
  if (backlog.boundary.owned.includes(input.to) || backlog.boundary.adjacent.includes(input.to))
    return { ok: false, reason: `${input.to} is already in the Boundary` };
  const paths = backlog.boundary[input.list].map((path) => (path === input.from ? input.to : path));
  const checkouts = { ...backlog.boundary.checkouts };
  const moved = checkouts[input.from];
  delete checkouts[input.from];
  if (moved !== undefined) checkouts[input.to] = moved;
  return {
    ok: true,
    backlog: {
      ...backlog,
      boundary: withCheckouts({ ...backlog.boundary, [input.list]: paths }, checkouts),
    },
    value: null,
  };
};

/**
 * Why an item cannot take a delegate, or undefined when it can. Only a retro launch can use a closed item.
 * @param backlog Current document.
 * @param id Item id.
 * @param allowClosed Whether this is a retro launch.
 * @returns The refusal, or undefined.
 */
export const unfileable = (
  backlog: Backlog,
  id: string,
  allowClosed = false,
): string | undefined => {
  const found = backlog.items.find((item) => item.id === id);
  if (!found) return `no item ${id} in ${backlog.domain}`;
  if (isClosed(found.status) && !allowClosed)
    return `${id} is already ${found.status}; a delegate needs an open item`;
  return undefined;
};

/**
 * The item whose delegate refs name a session, open or closed.
 * @param backlog Current document.
 * @param session Session id.
 * @returns The item, or undefined when no item names it.
 */
export const filedUnder = (backlog: Backlog, session: string): Item | undefined =>
  backlog.items.find((item) => item.delegates.some((ref) => ref.session === session));

/**
 * The items still `delegated` that none of whose delegate refs names a live session. One
 * definition of "no live delegate" for `end`, `status` and `backlog show`.
 * @param backlog Current document.
 * @param live Session ids of the domain's live delegates.
 * @returns The idle delegated items, in document order.
 */
export const idleDelegated = (backlog: Backlog, live: ReadonlySet<string>): Item[] =>
  backlog.items.filter(
    (item) => item.status === "delegated" && item.delegates.every((ref) => !live.has(ref.session)),
  );

/**
 * File a delegate under an item: append its ref and set an open item to delegated. A retro
 * launch can file under a closed item without reopening it. A session can only belong to one item.
 * @param backlog Current document.
 * @param input Item id, the delegate ref, and whether this is a retro launch.
 * @returns The next document and the updated item.
 */
export const fileDelegate = (
  backlog: Backlog,
  input: { id: string; ref: DelegateRef; allowClosed?: boolean; now?: string },
): OpResult<Item> => {
  const problem = unfileable(backlog, input.id, input.allowClosed);
  if (problem) return refuse(problem);
  const item = backlog.items.find((entry) => entry.id === input.id);
  if (!item) return refuse(`no item ${input.id} in ${backlog.domain}`);
  const retro = retroOf(backlog, input.ref.session);
  if (retro) return refuse(`${input.ref.name} is already filed under retro ${retro.id}`);
  const holder = filedUnder(backlog, input.ref.session);
  if (holder) {
    const held = holder.delegates.find((ref) => ref.session === input.ref.session);
    return refuse(
      holder.id === input.id
        ? `${held?.name ?? input.ref.name} is already filed under ${holder.id}`
        : `${held?.name ?? input.ref.name} is already filed under ${holder.id}; detach it first: coordinate item detach ${holder.id} ${held?.name ?? input.ref.session}`,
    );
  }
  const filed: Item = {
    ...without(item, "startRequested"),
    ...touched(input.now),
    status: isClosed(item.status) ? item.status : "delegated",
    delegates: [...item.delegates, input.ref],
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      items: backlog.items.map((entry) => (entry.id === filed.id ? filed : entry)),
    },
    value: filed,
  };
};

/**
 * Undo a filing: remove one delegate ref from an item, matched by session id, else by name. An
 * item left `delegated` with no delegates goes back to `open`; any other status stays, so a
 * closed item keeps its outcome.
 * @param backlog Current document.
 * @param input Item id, and the delegate's session id or name.
 * @returns The next document, the updated item and the removed ref.
 */
export const unfileDelegate = (
  backlog: Backlog,
  input: { id: string; key: string; now?: string },
): OpResult<{ item: Item; ref: DelegateRef }> => {
  const found = backlog.items.find((item) => item.id === input.id);
  if (!found) return { ok: false, reason: `no item ${input.id} in ${backlog.domain}` };
  const bySession = found.delegates.filter((ref) => ref.session === input.key);
  const matches =
    bySession.length > 0 ? bySession : found.delegates.filter((ref) => ref.name === input.key);
  const [ref] = matches;
  if (ref === undefined) {
    const holder = filedUnder(backlog, input.key);
    const named = backlog.items.find((item) =>
      item.delegates.some((entry) => entry.name === input.key),
    );
    const elsewhere = holder ?? named;
    return {
      ok: false,
      reason: elsewhere
        ? `${input.key} is filed under ${elsewhere.id}, not ${input.id}`
        : `${input.id} has no delegate ${input.key}`,
    };
  }
  if (matches.length > 1)
    return {
      ok: false,
      reason: `${input.key} names ${matches.length} delegates on ${input.id}; pass a session id: ${matches.map((entry) => entry.session).join(", ")}`,
    };
  const delegates = found.delegates.filter((entry) => entry !== ref);
  const item: Item = {
    ...found,
    ...touched(input.now),
    delegates,
    status: found.status === "delegated" && delegates.length === 0 ? "open" : found.status,
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      items: backlog.items.map((entry) => (entry.id === item.id ? item : entry)),
    },
    value: { item, ref },
  };
};

const noRetro = (reason: string): OpResult<Retro> => ({ ok: false, reason });

/**
 * The retro whose delegate is a session.
 * @param backlog Current document.
 * @param session Session id.
 * @returns The retro, or undefined when none files it.
 */
export const retroOf = (backlog: Backlog, session: string): Retro | undefined =>
  backlog.retros?.find((retro) => retro.delegate.session === session);

/**
 * File a retro delegate as a new running retro, with the next `r<n>` id, and mark the document as
 * needing a reader that knows retros. No item changes: the subject is only named.
 * @param backlog Current document.
 * @param input The subject (item id, session, or both), why it runs, its delegate's ref and the
 * time as an ISO string.
 * @returns The next document and the new retro.
 */
export const addRetro = (
  backlog: Backlog,
  input: {
    item: string | undefined;
    session: string | undefined;
    reason: RetroReason;
    ref: DelegateRef;
    now: string;
  },
): OpResult<Retro> => {
  if (input.item === undefined && input.session === undefined)
    return noRetro("a retro needs a subject: an item id, a session, or both");
  if (input.item !== undefined && !/^i[1-9]\d*$/.test(input.item))
    return noRetro(`${input.item} is not an item id`);
  if (input.session !== undefined && (input.session.trim() === "" || /\s/.test(input.session)))
    return noRetro(`${JSON.stringify(input.session)} is not a session id`);
  const holder = filedUnder(backlog, input.ref.session);
  if (holder) return noRetro(`${input.ref.name} is already filed under ${holder.id}`);
  const held = retroOf(backlog, input.ref.session);
  if (held) return noRetro(`${input.ref.name} is already filed under ${held.id}`);
  const next = backlog.nextRetroId ?? 1;
  const retro: Retro = {
    id: `r${next}`,
    ...(input.item === undefined ? {} : { item: input.item }),
    ...(input.session === undefined ? {} : { session: input.session }),
    reason: input.reason,
    status: "running",
    delegate: input.ref,
    createdAt: input.now,
    closedAt: null,
    findings: [],
  };
  return {
    ok: true,
    backlog: {
      ...backlog,
      minimumReaderVersion: Math.max(backlog.minimumReaderVersion, RETRO_READER_VERSION),
      retros: [...(backlog.retros ?? []), retro],
      nextRetroId: next + 1,
    },
    value: retro,
  };
};

const replaceRetro = (backlog: Backlog, retro: Retro): Backlog => ({
  ...backlog,
  retros: (backlog.retros ?? []).map((entry) => (entry.id === retro.id ? retro : entry)),
});

/**
 * Close a running retro as done, or dismissed, with a Markdown outcome and, when written, the
 * wiki page that carries its report. A retro its delegate's end already marked done, with no
 * outcome yet, takes them too and keeps that close time.
 * @param backlog Current document.
 * @param input Retro id, outcome Markdown, whether it was dismissed, the wiki page, and the time.
 * @returns The next document and the closed retro.
 */
export const closeRetro = (
  backlog: Backlog,
  input: {
    id: string;
    outcomeMarkdown: string;
    dismissed: boolean;
    wiki: string | undefined;
    now: string;
  },
): OpResult<Retro> => {
  const found = backlog.retros?.find((retro) => retro.id === input.id);
  if (!found) return noRetro(`no retro ${input.id} in ${backlog.domain}`);
  // A retro its delegate's end marked done (no outcome yet) can still take its outcome and page.
  const endedOnly = found.status === "done" && found.outcomeMarkdown === undefined;
  if (found.status !== "running" && !endedOnly)
    return noRetro(`${input.id} is already ${found.status}`);
  if (input.outcomeMarkdown.trim() === "") return noRetro("--outcome-md is empty");
  const problem = input.wiki === undefined ? undefined : oneLine("--wiki", input.wiki);
  if (problem) return noRetro(problem);
  const retro: Retro = {
    ...found,
    status: input.dismissed ? "dismissed" : "done",
    closedAt: found.closedAt ?? input.now,
    ...(input.wiki === undefined ? {} : { wiki: input.wiki.trim() }),
    outcomeMarkdown: trimMarkdown(input.outcomeMarkdown),
  };
  return { ok: true, backlog: replaceRetro(backlog, retro), value: retro };
};

/**
 * Mark the running retro a session files as done, because its delegate ended. Never touches an
 * item.
 * @param backlog Current document.
 * @param input The ended delegate's session and the time as an ISO string.
 * @returns The next document and the retro.
 */
export const endRetro = (
  backlog: Backlog,
  input: { session: string; now: string },
): OpResult<Retro> => {
  const found = retroOf(backlog, input.session);
  if (!found) return noRetro(`no retro files session ${input.session} in ${backlog.domain}`);
  if (found.status !== "running") return noRetro(`${found.id} is already ${found.status}`);
  const retro: Retro = { ...found, status: "done", closedAt: input.now };
  return { ok: true, backlog: replaceRetro(backlog, retro), value: retro };
};
