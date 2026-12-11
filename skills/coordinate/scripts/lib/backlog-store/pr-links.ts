import { matchingPrSubscriptions, type OpResult } from "./ops.ts";
import { type Backlog, type Item, type PrSubscription, validateBacklog } from "./schema.ts";

/**
 * Whether a host's PR refs are case-insensitive in owner and repo, as GitHub's are.
 */
export type IsGithub = (host: string) => boolean;

const hostOf = (ref: string): string => ref.slice(0, ref.indexOf("/"));

const identity = (ref: string, isGithub: IsGithub): string =>
  isGithub(hostOf(ref)) ? ref.toLowerCase() : ref;

const isOpen = (item: Item): boolean => item.status !== "done" && item.status !== "dismissed";

const linkedRefs = (backlog: Backlog, isGithub: IsGithub): Map<string, string> =>
  new Map(
    backlog.items
      .filter(isOpen)
      .flatMap((item) => item.prs ?? [])
      .map((ref) => [identity(ref, isGithub), ref] as const),
  );

const subscribed = (backlog: Backlog, ref: string, isGithub: IsGithub): PrSubscription[] =>
  matchingPrSubscriptions(backlog, ref, isGithub(hostOf(ref)));

/**
 * The PRs linked from an open item that no subscription matches, as a recheck must subscribe.
 * @param backlog Current document.
 * @param isGithub Whether a host's refs are case-insensitive.
 * @returns Each such ref once, as the item links it.
 */
export const unsubscribedLinks = (backlog: Backlog, isGithub: IsGithub): string[] =>
  [...linkedRefs(backlog, isGithub).values()].filter(
    (ref) => subscribed(backlog, ref, isGithub).length === 0,
  );

/**
 * The PRs an operation leaves linked from an open item without a subscription: the refs whose
 * baselines the caller must fetch, outside the lock, before the write. Only items the operation
 * opened, created or re-linked count, so an unrelated update never polls the forge.
 * @param before Document before the operation.
 * @param after Document after it.
 * @param isGithub Whether a host's refs are case-insensitive.
 * @param requested Refs the caller linked explicitly; one already linked but unsubscribed counts again, so repeating a failed link retries it.
 * @returns Canonical refs to fetch, each once.
 */
export const prLinkNeeds = (
  before: Backlog,
  after: Backlog,
  isGithub: IsGithub,
  requested: readonly string[] = [],
): string[] => {
  const asked = new Set(requested.map((ref) => identity(ref, isGithub)));
  const previous = new Map(before.items.map((item) => [item.id, item] as const));
  const needed = new Map<string, string>();
  for (const item of after.items) {
    if (!isOpen(item)) continue;
    const was = previous.get(item.id);
    const wasLinked = was !== undefined && isOpen(was) ? (was.prs ?? []) : [];
    for (const ref of item.prs ?? []) {
      const known = wasLinked.includes(ref) && !asked.has(identity(ref, isGithub));
      if (known || subscribed(after, ref, isGithub).length > 0) continue;
      needed.set(identity(ref, isGithub), ref);
    }
  }
  return [...needed.values()];
};

/**
 * Bring PR subscriptions in line with an operation's item changes: subscribe each PR newly linked
 * from an open item, using the baselines fetched beforehand, and remove each linked subscription
 * whose last open item left (closed, or unlinked). A subscription made by hand (no `linked`) is
 * never removed, and one a second open item still links stays.
 * @param before Document before the operation.
 * @param after Document after it.
 * @param baselines Fresh subscriptions by canonical ref, from {@link prLinkNeeds}.
 * @param isGithub Whether a host's refs are case-insensitive.
 * @param requested Refs the caller linked explicitly, as for {@link prLinkNeeds}.
 * @returns The document with subscriptions updated, and the refs left without one for want of a baseline.
 */
export const reconcilePrLinks = (
  before: Backlog,
  after: Backlog,
  baselines: ReadonlyMap<string, PrSubscription>,
  isGithub: IsGithub,
  requested: readonly string[] = [],
): { backlog: Backlog; unconfirmed: string[] } => {
  const stillLinked = linkedRefs(after, isGithub);
  const dropped = new Set(
    [...linkedRefs(before, isGithub)]
      .filter(([key]) => !stillLinked.has(key))
      .flatMap(([, ref]) => subscribed(after, ref, isGithub).filter((entry) => entry.linked))
      .map((entry) => entry.id),
  );
  const added: PrSubscription[] = [];
  const unconfirmed: string[] = [];
  for (const ref of prLinkNeeds(before, after, isGithub, requested)) {
    const fetched = baselines.get(ref);
    if (fetched === undefined) unconfirmed.push(ref);
    else added.push({ ...fetched, linked: true });
  }
  if (dropped.size === 0 && added.length === 0) return { backlog: after, unconfirmed };
  return {
    backlog: {
      ...after,
      prSubscriptions: [
        ...(after.prSubscriptions ?? []).filter((entry) => !dropped.has(entry.id)),
        ...added,
      ],
    },
    unconfirmed,
  };
};

/**
 * Mark a subscription as made by hand, so closing the items that link it no longer removes it.
 * @param backlog Current document.
 * @param id The subscription's generation id.
 * @returns The next document, or a refusal when the subscription is gone.
 */
export const claimPrSubscription = (backlog: Backlog, id: string): OpResult<PrSubscription> => {
  const found = (backlog.prSubscriptions ?? []).find((entry) => entry.id === id);
  if (found === undefined) return { ok: false, reason: `no PR subscription ${id}` };
  const { linked: _linked, ...claimed } = found;
  const next = {
    ...backlog,
    prSubscriptions: (backlog.prSubscriptions ?? []).map((entry) =>
      entry.id === id ? claimed : entry,
    ),
  };
  const checked = validateBacklog(next);
  if (!checked.ok) return { ok: false, reason: checked.errors.join("; ") };
  return { ok: true, backlog: checked.backlog, value: claimed };
};
