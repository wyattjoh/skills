import {
  questionOf,
  proseSource,
  type Ask,
  type Backlog,
  type Finding,
  type Policy,
  type Item,
  type Retro,
} from "./backlog-store/schema.ts";

/** What a backlog read returns: closed records, one record, policies and full detail are opt-in. */
export type BacklogViewOptions = {
  /** Include closed items and findings. */
  done: boolean;
  /** One item or finding by id, with its full detail. */
  id: string | undefined;
  /** Include the domain's policies. */
  policies: boolean;
  /** Include every decision, answered ask and finding detail in the list view. */
  verbose: boolean;
};

const isClosedItem = (item: Item): boolean => item.status === "done" || item.status === "dismissed";

const askView = (recordId: string, ask: Ask) => ({
  record: recordId,
  id: ask.id ?? null,
  question: questionOf(ask),
  context: proseSource(ask.context, ask.contextMarkdown) || null,
  options: ask.options.map((label, index) => ({
    label,
    detail: ask.optionDetailsMarkdown?.[index] || ask.optionDetails?.[index] || null,
  })),
  recommendation: ask.rec,
  why: proseSource(ask.recReason, ask.recReasonMarkdown) || null,
  discuss: ask.discuss === null ? null : proseSource(ask.discuss.note, ask.discuss.noteMarkdown),
});

const opensOf = (record: { ask?: Ask | null; asks?: Ask[] }): Ask[] =>
  record.asks ?? (record.ask === null || record.ask === undefined ? [] : [record.ask]);

/** A policy as an agent reads it: its Markdown, with the wiki page that explains it. */
export const policyView = (policy: Policy) => ({
  id: policy.id,
  at: policy.at,
  wiki: policy.wiki ?? null,
  markdown: proseSource(policy.text, policy.markdown),
});

const itemView = (item: Item, full: boolean) => ({
  id: item.id,
  title: item.title,
  status: item.status,
  due: item.due,
  touches: item.touches,
  blockedBy: item.blockedBy ?? [],
  prs: item.prs ?? [],
  delegates: item.delegates.map(({ name, session, branch }) => ({ name, session, branch })),
  openAsks: opensOf(item).map((ask) => ask.id ?? null),
  startRequested: item.startRequested !== undefined,
  decisionCount: item.decided.length,
  closedAt: item.closedAt,
  outcome: proseSource(item.outcome, item.outcomeMarkdown) || null,
  ...(full
    ? {
        createdAt: item.createdAt,
        decided: item.decided.map((entry) => ({
          at: entry.at,
          text: proseSource(entry.text, entry.markdown),
        })),
        answered: item.answered.map((ask) => ({
          ...askView(item.id, ask),
          answer: proseSource(ask.answer, ask.answerMarkdown),
          note: proseSource(ask.note, ask.noteMarkdown) || null,
          answeredAt: ask.answeredAt,
        })),
      }
    : {}),
});

const findingView = (finding: Finding, full: boolean) => ({
  id: finding.id,
  kind: finding.kind,
  title: finding.title,
  status: finding.status,
  path: finding.path,
  from: finding.from,
  source: finding.source ?? null,
  createdAt: finding.createdAt ?? null,
  closedAt: finding.closedAt,
  outcome: proseSource(finding.outcome, finding.outcomeMarkdown) || null,
  openAsks: opensOf(finding).map((ask) => ask.id ?? null),
  ...(full ? { detail: proseSource(finding.detail, finding.detailMarkdown) } : {}),
});

/** A retro as an agent reads it. */
export const retroView = (retro: Retro) => ({
  id: retro.id,
  item: retro.item ?? null,
  session: retro.session ?? null,
  reason: retro.reason,
  status: retro.status,
  delegate: { name: retro.delegate.name, session: retro.delegate.session },
  createdAt: retro.createdAt,
  closedAt: retro.closedAt,
  wiki: retro.wiki ?? null,
  findings: retro.findings,
  outcome: retro.outcomeMarkdown ?? null,
});

/** Find one item or finding by id in the loaded document. */
export const findBacklogRecord = (backlog: Backlog, id: string): Item | Finding | undefined =>
  backlog.items.find((item) => item.id === id) ??
  backlog.findings.find((finding) => finding.id === id);

/**
 * A backlog shaped for an agent to read: the focus as Markdown, open items and findings (closed
 * ones with `done`), and every open ask, instead of the raw document. With `id` it returns that
 * one item or finding in full.
 * @param backlog The domain's document, with archived closed items added when `done` is set.
 * @param options What to include.
 * @returns A JSON object, or the reason `id` names nothing.
 */
export const shapeBacklog = (
  backlog: Backlog,
  options: BacklogViewOptions,
): Record<string, unknown> | string => {
  const focus = proseSource(backlog.focus, backlog.focusMarkdown) || null;
  const policies = options.policies ? { policies: backlog.policies.map(policyView) } : {};
  if (options.id !== undefined) {
    const record = findBacklogRecord(backlog, options.id);
    if (record !== undefined)
      return {
        domain: backlog.domain,
        focus,
        ...("kind" in record
          ? { kind: "finding", finding: findingView(record, true) }
          : { kind: "item", item: itemView(record, true) }),
        asks: opensOf(record).map((ask) => askView(record.id, ask)),
        ...policies,
      };
    return `no item or finding ${options.id} in ${backlog.domain}${options.done ? "" : "; pass done to include closed ones"}`;
  }
  const items = backlog.items.filter((item) => options.done || !isClosedItem(item));
  const findings = backlog.findings.filter((finding) => options.done || finding.status === "open");
  // Only a document that has retros lists them: running ones, or all with done.
  const retros =
    backlog.retros === undefined || backlog.retros.length === 0
      ? {}
      : {
          retros: backlog.retros
            .filter((retro) => options.done || retro.status === "running")
            .map(retroView),
        };
  return {
    domain: backlog.domain,
    focus,
    items: items.map((item) => itemView(item, options.verbose)),
    findings: findings.map((finding) => findingView(finding, options.verbose)),
    asks: [
      ...items.flatMap((item) => opensOf(item).map((ask) => askView(item.id, ask))),
      ...findings.flatMap((finding) => opensOf(finding).map((ask) => askView(finding.id, ask))),
    ],
    ...retros,
    ...policies,
  };
};
