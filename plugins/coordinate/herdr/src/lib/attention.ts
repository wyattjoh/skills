/** The four fleet-wide counts in the Coordinate attention strip. */
export type AttentionCounts = {
  asks: number;
  delegates: number;
  queued: number;
  unreachable: number;
};

/** One readable domain's contribution to the attention strip. */
export type DomainAttention = { domain: string; counts: AttentionCounts };

/**
 * Aggregate per-domain attention counts and the fleet-wide unique unavailable-machine count.
 */
export const attentionSummary = (
  domains: readonly DomainAttention[],
  unreachable: number,
): { counts: AttentionCounts; domains: DomainAttention[] } => {
  const counts = domains.reduce(
    (total, entry) => ({
      asks: total.asks + entry.counts.asks,
      delegates: total.delegates + entry.counts.delegates,
      queued: total.queued + entry.counts.queued,
      unreachable,
    }),
    { asks: 0, delegates: 0, queued: 0, unreachable },
  );
  return { counts, domains: [...domains] };
};
