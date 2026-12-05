const pendingAttentionReads = new Map<string, Promise<unknown>>();

/** Share identical in-flight reads across copies of the status mod. */
export const coalesceAttentionRead = <A>(key: string, read: () => Promise<A>): Promise<A> => {
  const current = pendingAttentionReads.get(key);
  if (current !== undefined) return current as Promise<A>;

  const pending = Promise.resolve()
    .then(read)
    .finally(() => {
      if (pendingAttentionReads.get(key) === pending) pendingAttentionReads.delete(key);
    });
  pendingAttentionReads.set(key, pending);
  return pending;
};

/** Parse a fleet-wide Coordinate attention JSON response, returning undefined when it is invalid. */
export { parseAttentionSummary as attentionOutput } from "../../lib/attention.ts";
