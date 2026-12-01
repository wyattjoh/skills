/** The only durable data retained for a capacity-blocked delegate. */
export type CapacityWait = { item: string; machine: string; order: number };

/** One domain's durable capacity queue. */
export type CapacityQueue = { version: 1; nextOrder: number; entries: CapacityWait[] };

/** One queued item as `queue show` reports it, with its per-machine position. */
export type QueuedCapacityWait = CapacityWait & { position: number };

/** An empty capacity queue. */
export const emptyCapacityQueue = (): CapacityQueue => ({ version: 1, nextOrder: 1, entries: [] });

export const isCapacityItemId = (value: unknown): value is string =>
  typeof value === "string" && /^i[1-9][0-9]*$/u.test(value);

export const isCapacityMachineName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);

const ownKeysAre = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/**
 * Parse a durable capacity queue, rejecting payloads or unknown metadata.
 * @param value Parsed JSON value, or null for an absent queue.
 * @returns The validated queue, using an empty queue when the file is absent.
 */
export const parseCapacityQueue = (value: unknown): CapacityQueue => {
  if (value === null) return emptyCapacityQueue();
  if (
    typeof value !== "object" ||
    Array.isArray(value) ||
    !ownKeysAre(value as Record<string, unknown>, ["version", "nextOrder", "entries"])
  )
    throw new Error("must contain only version, nextOrder and entries");
  const queue = value as Record<string, unknown>;
  if (queue.version !== 1) throw new Error("has an unsupported version");
  if (!Number.isSafeInteger(queue.nextOrder) || (queue.nextOrder as number) < 1)
    throw new Error("nextOrder must be a positive safe integer");
  if (!Array.isArray(queue.entries)) throw new Error("entries must be a list");
  const entries: CapacityWait[] = [];
  const items = new Set<string>();
  for (const raw of queue.entries) {
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw) ||
      !ownKeysAre(raw as Record<string, unknown>, ["item", "machine", "order"])
    )
      throw new Error("each entry must contain only item, machine and order");
    const entry = raw as Record<string, unknown>;
    if (!isCapacityItemId(entry.item)) throw new Error("each item must be an item id such as i1");
    if (!isCapacityMachineName(entry.machine))
      throw new Error("each machine must be a Herdr machine name");
    if (!Number.isSafeInteger(entry.order) || (entry.order as number) < 1)
      throw new Error("each order must be a positive safe integer");
    if (items.has(entry.item)) throw new Error(`item ${entry.item} occurs more than once`);
    items.add(entry.item);
    entries.push({ item: entry.item, machine: entry.machine, order: entry.order as number });
  }
  const orders = entries.map((entry) => entry.order);
  if (new Set(orders).size !== orders.length) throw new Error("entry orders must be unique");
  if (entries.some((entry) => entry.order >= (queue.nextOrder as number)))
    throw new Error("nextOrder must be greater than every entry order");
  return { version: 1, nextOrder: queue.nextOrder as number, entries };
};

/**
 * Number entries by their per-machine queue position, oldest first.
 * @param queue Queue in any order.
 * @returns Entries in enqueue order, each with its per-machine position.
 */
export const queuePositions = (queue: CapacityQueue): QueuedCapacityWait[] => {
  const seen = new Map<string, number>();
  // The shared module is also type-checked with Herdr's pre-ES2023 library.
  const ordered = [...queue.entries];
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy; see above.
  ordered.sort((left, right) => left.order - right.order);
  return ordered.map((entry) => {
    const position = (seen.get(entry.machine) ?? 0) + 1;
    seen.set(entry.machine, position);
    return { ...entry, position };
  });
};
