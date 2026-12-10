/** An item that has gone this long without an update is stale: its PRs are polled hourly. */
export const STALE_ITEM_MS = 60 * 60_000;

/** The fields of an item the staleness check reads; every one is optional so a raw document fits. */
type LooseItem = {
  status?: unknown;
  prs?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  decided?: unknown;
  asks?: unknown;
  ask?: unknown;
  answered?: unknown;
};

/** A backlog document, or the raw JSON of one, as far as staleness reads it. */
export type StalenessSource = { items?: unknown; prSubscriptions?: unknown };

const times = (value: unknown, pick: (entry: Record<string, unknown>) => unknown): number[] =>
  (Array.isArray(value) ? value : []).flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const at = pick(entry as Record<string, unknown>);
    return typeof at === "string" ? [Date.parse(at)] : [];
  });

/**
 * When an item was last updated, in epoch milliseconds. An item written by a current coordinator
 * carries `updatedAt`; for an older one (or alongside it) the newest of its creation time and the
 * dates on its decisions, discussion requests and answers stands in. Dates without a time count as
 * midnight UTC. Returns negative infinity when nothing parses, so such an item reads as stale.
 * @param item The item.
 * @returns Epoch milliseconds.
 */
export const itemUpdatedAtMs = (item: LooseItem): number => {
  const asks = [...(Array.isArray(item.asks) ? item.asks : []), item.ask];
  const found = [
    ...times([item], (entry) => entry.createdAt),
    ...times([item], (entry) => entry.updatedAt),
    ...times(item.decided, (entry) => entry.at),
    ...times(item.answered, (entry) => entry.answeredAt),
    ...times(
      [...asks, ...(Array.isArray(item.answered) ? item.answered : [])].flatMap((ask) =>
        typeof ask === "object" && ask !== null ? [(ask as { discuss?: unknown }).discuss] : [],
      ),
      (entry) => entry.at,
    ),
  ].filter(Number.isFinite);
  return found.length === 0 ? Number.NEGATIVE_INFINITY : Math.max(...found);
};

/**
 * The PR subscriptions whose checks are paced at most hourly: each is linked from at least one open
 * item, and every open item linking it has gone an hour or more without an update. A subscription
 * no open item links (a manual one) is never stale, and neither is one a single fresh item links.
 * PR activity is not an item update.
 * @param source The domain's backlog document, or its raw JSON.
 * @param now Epoch milliseconds.
 * @param isGithub Whether a host's refs are case-insensitive, as GitHub's are.
 * @returns The stale subscriptions' ids.
 */
export const staleSubscriptionIds = (
  source: StalenessSource,
  now: number,
  isGithub: (host: string) => boolean,
): Set<string> => {
  const identity = (ref: string): string =>
    isGithub(ref.slice(0, ref.indexOf("/"))) ? ref.toLowerCase() : ref;
  const fresh = new Set<string>();
  const stale = new Set<string>();
  for (const item of (Array.isArray(source.items) ? source.items : []) as LooseItem[]) {
    if (item.status === "done" || item.status === "dismissed" || !Array.isArray(item.prs)) continue;
    const old = now - itemUpdatedAtMs(item) >= STALE_ITEM_MS;
    for (const ref of item.prs)
      if (typeof ref === "string") (old ? stale : fresh).add(identity(ref));
  }
  const ids = new Set<string>();
  for (const subscription of (Array.isArray(source.prSubscriptions)
    ? source.prSubscriptions
    : []) as { id?: unknown; pr?: unknown }[]) {
    if (typeof subscription.id !== "string" || typeof subscription.pr !== "string") continue;
    const key = identity(subscription.pr);
    if (stale.has(key) && !fresh.has(key)) ids.add(subscription.id);
  }
  return ids;
};
