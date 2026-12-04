import {
  blockerStates,
  isBlocking,
  isDiscussion,
  ITEM_STATUSES,
  prose,
  proseSource,
  questionOf,
  type Ask,
  type AnsweredAsk,
  type Prose,
  type Backlog,
  type Finding,
  type Item,
  type Policy,
  type Retro,
} from "./schema.ts";

/**
 * What `backlog show` knows beyond the document: other domains' backlogs, for blockers there, and
 * the items anywhere that wait on each of this backlog's items.
 */
export type BlockerContext = {
  other?: (domain: string) => Pick<Backlog, "items"> | undefined;
  blocks?: (id: string) => string[];
};

const multiLine = (text: string): boolean => /[\r\n]/.test(text);

/**
 * Markdown as continuation lines inside a list item whose content starts at `indent` columns,
 * after a blank line, so a list, fence or heading in it stays inside that item.
 */
const continuation = (text: string, indent: number): string[] => [
  "",
  ...text.split(/\r?\n/).map((line) => (line.trim() === "" ? "" : `${" ".repeat(indent)}${line}`)),
];

/**
 * A bullet whose value may be multi-line Markdown: one line stays after the head; more go below it.
 * Plain text stays after the head as it always has.
 * @param head The bullet up to the value, such as `  - decided 2026-01-01:`.
 * @param value The shown prose, or null for none.
 * @param indent The bullet's content column.
 */
const bullet = (head: string, value: Prose | null, indent: number): string[] =>
  value?.markdown && multiLine(value.value)
    ? [head, ...continuation(value.value, indent)]
    : [`${head} ${value?.value ?? ""}`];

const below = (value: Prose | null): boolean => value?.markdown === true && multiLine(value.value);

const pendingAskHeader = (ask: Ask, includeId: boolean): string =>
  `  - ask${includeId && ask.id !== undefined ? ` ${ask.id}` : ""}: ${questionOf(ask)}`;

const askLines = (ask: Ask, header: string): string[] => {
  const lines = [header];
  const context = prose(ask.context, ask.contextMarkdown);
  if (context) lines.push(...bullet("    - context:", context, 6));
  if (ask.discuss !== null) {
    const note = prose(ask.discuss.note, ask.discuss.noteMarkdown);
    const head = `    - discussion requested (${ask.discuss.at})`;
    lines.push(...(note ? bullet(`${head}:`, note, 6) : [head]));
  }
  const choices = ask.options.map((option, index) => ({ option, index }));
  const recIndex = ask.rec ? choices.find(({ option }) => option === ask.rec)?.index : undefined;
  const ordered =
    recIndex === undefined
      ? choices
      : [choices[recIndex]!, ...choices.filter(({ index }) => index !== recIndex)];
  const reason = prose(ask.recReason, ask.recReasonMarkdown);
  for (const { option, index } of ordered) {
    const recommended = option === ask.rec;
    const detail = prose(ask.optionDetails?.[index], ask.optionDetailsMarkdown?.[index]);
    const label = recommended
      ? `${option} (recommended${reason && !below(reason) ? `: ${reason.value}` : ""})`
      : option;
    lines.push(
      `    - ${label}${detail && !below(detail) ? `: ${detail.value}` : ""}`,
      ...(recommended && reason && below(reason) ? continuation(reason.value, 6) : []),
      ...(detail && below(detail) ? continuation(detail.value, 6) : []),
    );
  }
  return lines;
};

const oneLine = (text: string): string => text.replace(/[\r\n]+/g, " ").trim();

const answeredLines = (answeredAsks: readonly AnsweredAsk[], verbose: boolean): string[] => {
  const lines: string[] = [];
  for (let index = answeredAsks.length - 1; index >= 0; index -= 1) {
    const answered = answeredAsks[index]!;
    const answer = proseSource(answered.answer, answered.answerMarkdown);
    const note = prose(answered.note, answered.noteMarkdown);
    if (!verbose) {
      lines.push(
        `  - answered (${answered.answeredAt}): ${oneLine(questionOf(answered))} → ${oneLine(answer)}${note ? `. Note: ${oneLine(note.value)}` : ""}`,
      );
      continue;
    }
    lines.push(
      ...askLines(answered, `  - answered ask (${answered.answeredAt}): ${questionOf(answered)}`),
      `    - answer: ${answer}`,
      ...(answered.note === null && note === null ? [] : bullet("    - answer note:", note, 6)),
    );
  }
  return lines;
};

const blockerLines = (item: Item, backlog: Backlog, context: BlockerContext) => {
  const states = blockerStates(item, backlog, context.other);
  const listed = states.map((blocker) => `${blocker.ref} [${blocker.state}]`).join(", ");
  const blocked = states.some(isBlocking);
  const blocks = context.blocks?.(item.id) ?? [];
  return {
    blocked,
    lines: [
      ...(states.length === 0
        ? []
        : [blocked ? `  - blocked by ${listed}` : `  - blockers resolved: ${listed}`]),
      ...(blocks.length === 0 ? [] : [`  - blocks ${blocks.join(", ")}`]),
    ],
  };
};

const itemLines = (
  item: Item,
  idle: ReadonlySet<string>,
  verbose: boolean,
  backlog: Backlog,
  context: BlockerContext,
): string[] => {
  const blockers = blockerLines(item, backlog, context);
  const facts = [
    ...(item.due ? [`due ${item.due}`] : []),
    ...(item.touches.length > 0 ? [`touches ${item.touches.join(", ")}`] : []),
  ];
  const lines = [
    `- ${item.id} [${item.status}${idle.has(item.id) ? ", none live" : ""}${blockers.blocked ? ", blocked" : ""}] ${item.title}${facts.map((fact) => ` · ${fact}`).join("")}`,
  ];
  lines.push(...blockers.lines);
  if (item.startRequested)
    lines.push(`  - start requested ${item.startRequested.at}, not yet acted on`);
  const asks = item.asks ?? (item.ask === null ? [] : [item.ask]);
  for (const ask of asks) lines.push(...askLines(ask, pendingAskHeader(ask, asks.length > 1)));
  lines.push(...answeredLines(item.answered, verbose));
  for (const entry of item.decided)
    lines.push(
      ...(isDiscussion(entry.text)
        ? [`  - discuss ${entry.at}: ${entry.text.slice("Discuss ".length)}`]
        : bullet(`  - decided ${entry.at}:`, prose(entry.text, entry.markdown), 4)),
    );
  for (const ref of item.delegates)
    lines.push(
      `  - delegate ${ref.name} session ${ref.session}${ref.branch ? ` branch ${ref.branch}` : ""}${ref.worktree ? ` worktree ${ref.worktree}` : ""}${ref.brief ? ` brief ${ref.brief}` : ""}${ref.report ? ` report ${ref.report}` : ""}`,
    );
  return lines;
};

const findingLines = (finding: Finding, verbose: boolean): string[] => [
  `- ${finding.id} [${finding.kind}] ${finding.title}${findingOrigin(finding)}`,
  ...(finding.asks ?? []).flatMap((ask) => askLines(ask, pendingAskHeader(ask, true))),
  ...answeredLines(finding.answered ?? [], verbose),
];

const closedLines = (item: Item, verbose: boolean): string[] => [
  ...bullet(
    `- ${item.id} [${item.status} ${(item.closedAt ?? "").slice(0, 10)}] ${item.title}:`,
    prose(item.outcome, item.outcomeMarkdown),
    2,
  ),
  ...answeredLines(item.answered, verbose),
];

const closed = (item: Item): boolean => item.status === "done" || item.status === "dismissed";

/** Render one record without the surrounding backlog sections. */
export const renderBacklogRecord = (record: Item | Finding, backlog: Backlog): string => {
  const outcome = prose(record.outcome, record.outcomeMarkdown);
  const lines =
    "kind" in record
      ? [
          ...findingLines(record, true),
          `  - status: ${record.status}`,
          ...bullet("  - detail:", prose(record.detail, record.detailMarkdown), 4),
        ]
      : itemLines(record, new Set(), true, backlog, {});
  if (outcome !== null) lines.push(...bullet("  - outcome:", outcome, 4));
  if (record.closedAt !== null) lines.push(`  - closed: ${record.closedAt}`);
  return lines.join("\n");
};

/**
 * A policy's wiki citation as printed after its text, or nothing when it cites no page.
 * @param policy The policy.
 * @returns ` (wiki: [[page]])` or an empty string.
 */
export const policyCitation = (policy: Policy): string =>
  policy.wiki === undefined ? "" : ` (wiki: [[${policy.wiki}]])`;

const findingOrigin = (finding: Finding): string => {
  const parts = [
    ...(finding.from ? [`from ${finding.from}`] : []),
    ...(finding.source ? [`source ${finding.source}`] : []),
  ];
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
};

const retroSubject = (retro: Retro): string =>
  [
    ...(retro.item === undefined ? [] : [retro.item]),
    ...(retro.session === undefined ? [] : [`session ${retro.session}`]),
  ].join(", ");

/**
 * A retro's list line: id, status (with its close date), delegate, subject and reason, then its
 * wiki page and findings once it has them.
 * @param retro The retro.
 * @returns The line, without a trailing newline.
 */
export const retroLine = (retro: Retro): string => {
  const status =
    retro.closedAt === null ? retro.status : `${retro.status} ${retro.closedAt.slice(0, 10)}`;
  const facts = [
    `reviews ${retroSubject(retro)}`,
    `reason ${retro.reason}`,
    ...(retro.wiki === undefined ? [] : [`wiki [[${retro.wiki}]]`]),
    ...(retro.findings.length === 0 ? [] : [`findings ${retro.findings.join(", ")}`]),
  ];
  return `- ${retro.id} [${status}] ${retro.delegate.name}${facts.map((fact) => ` · ${fact}`).join("")}`;
};

/**
 * One retro in full: its list line, then its delegate, start time and outcome.
 * @param retro The retro.
 * @returns Markdown, without a trailing newline.
 */
export const renderRetro = (retro: Retro): string =>
  [
    retroLine(retro),
    `  - delegate ${retro.delegate.name} session ${retro.delegate.session}${retro.delegate.worktree ? ` worktree ${retro.delegate.worktree}` : ""}${retro.delegate.brief ? ` brief ${retro.delegate.brief}` : ""}${retro.delegate.report ? ` report ${retro.delegate.report}` : ""}`,
    `  - started: ${retro.createdAt}`,
    ...(retro.outcomeMarkdown === undefined
      ? []
      : bullet("  - outcome:", { markdown: true, value: retro.outcomeMarkdown }, 4)),
    ...(retro.closedAt === null ? [] : [`  - closed: ${retro.closedAt}`]),
  ].join("\n");

// A Retros section only for a document that has retros: running ones, or all with --done.
const retroSection = (backlog: Backlog, showDone: boolean): string[] => {
  const retros = backlog.retros ?? [];
  if (retros.length === 0) return [];
  const shown = showDone ? retros : retros.filter((retro) => retro.status === "running");
  const hidden = retros.length - shown.length;
  return [
    "## Retros",
    "",
    ...shown.map(retroLine),
    ...(hidden > 0 ? [`${hidden} closed retros hidden (coordinate backlog show --done)`] : []),
    "",
  ];
};

// Each owned path's checkouts on other machines, by machine name, under the Owned line.
const checkoutLines = (backlog: Backlog): string[] =>
  backlog.boundary.owned.flatMap((path) =>
    Object.entries(backlog.boundary.checkouts?.[path] ?? {})
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([machine, checkout]) => `  - ${path} on ${machine}: ${checkout}`),
  );

const list = (paths: string[]): string => (paths.length > 0 ? paths.join(", ") : "(none)");

/**
 * Render a backlog as Markdown for reading; the document stays the only source of truth.
 * @param backlog Document.
 * @param idle Ids of delegated items with no live delegate, marked `[delegated, none live]`.
 * @param blockers Other domains' backlogs and the items waiting on each item, for blocker lines.
 * @param showDone Include closed items instead of the hidden-count line.
 * @param verbose Render full context, options and recommendations for answered asks.
 * @returns Markdown, ending in a newline.
 */
export const renderBacklog = (
  backlog: Backlog,
  idle: ReadonlySet<string> = new Set(),
  showDone = false,
  verbose = false,
  blockers: BlockerContext = {},
): string => {
  const open = ITEM_STATUSES.flatMap((status) =>
    backlog.items.filter((item) => item.status === status && !closed(item)),
  );
  const done = backlog.items
    .filter(closed)
    .toSorted((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  const findings = backlog.findings.filter((finding) => finding.status === "open");
  const lines = [`# ${backlog.domain} backlog`, ""];
  if (backlog.legacy)
    lines.push(`Legacy Markdown backlog (reference only, not read): ${backlog.legacy}`, "");
  const focus = proseSource(backlog.focus, backlog.focusMarkdown);
  if (focus) lines.push(`Focus: ${oneLine(focus)}`, "");
  lines.push(
    "## Boundary",
    "",
    `- Owned: ${list(backlog.boundary.owned)}`,
    ...checkoutLines(backlog),
    `- Adjacent: ${list(backlog.boundary.adjacent)}`,
    "",
    "## Policies",
    "",
    ...(backlog.policies.length > 0
      ? backlog.policies.flatMap((policy) => {
          const body = prose(policy.text, policy.markdown);
          return body?.markdown && multiLine(body.value)
            ? [
                `- ${policy.id} ${policy.at}:${policyCitation(policy)}`,
                ...continuation(body.value, 2),
              ]
            : [`- ${policy.id} ${policy.at}: ${body?.value ?? ""}${policyCitation(policy)}`];
        })
      : ["(none)"]),
    "",
    "## Open",
    "",
    ...(open.length > 0
      ? open.flatMap((item) => itemLines(item, idle, verbose, backlog, blockers))
      : ["(none)"]),
    "",
    "## Findings",
    "",
    ...(findings.length > 0
      ? findings.flatMap((finding) => findingLines(finding, verbose))
      : ["(none)"]),
    "",
    ...retroSection(backlog, showDone),
    "## Done",
    "",
    ...(showDone
      ? done.length > 0
        ? done.flatMap((item) => closedLines(item, verbose))
        : ["(none)"]
      : done.length > 0
        ? [`${done.length} closed items hidden (coordinate backlog show --done)`]
        : []),
  );
  return `${lines.join("\n")}\n`;
};
