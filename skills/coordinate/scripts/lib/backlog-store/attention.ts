import { isRecord } from "./schema.ts";
import type { Backlog, DelegateRef } from "./schema.ts";

/** The fleet label naming a coordinator or delegate's domain. */
export const DOMAIN_LABEL = "fleet.domain";
/** The fleet label naming the session a delegate ref keys on. */
export const SESSION_LABEL = "fleet.session";
/** The fleet label naming a terminal's role. */
export const ROLE_LABEL = "fleet.role";

/** Statuses the panel recognizes on a live agent terminal. */
export const LIVE_STATUSES = ["working", "idle", "blocked", "done", "error"] as const;
/** A recognized live status, or unknown when Herdr reports none of its known words. */
export type LiveStatus = (typeof LIVE_STATUSES)[number] | "unknown";

/** A delegate's current live, ended, or missing state. */
export type DelegateState =
  | { kind: "live"; status: LiveStatus }
  | { kind: "ended"; at: string | null }
  | { kind: "gone" };

/** One delegate line, keyed by its session or terminal address. */
export type DelegateRow = {
  source: "ref" | "terminal";
  key: string;
  name: string;
  depth: number;
  state: DelegateState;
  machine?: string;
};

/**
 * Delegate rows grouped by their backlog item, by their retro, and unfiled domain terminals. A
 * retro's delegate is filed (never unfiled) and adds no attention.
 */
export type DelegateJoin = {
  byItem: ReadonlyMap<string, DelegateRow[]>;
  byRetro: ReadonlyMap<string, DelegateRow[]>;
  unfiled: DelegateRow[];
};
/** Readable ended delegate records, by session and optional end date. */
export type EndedRecords = ReadonlyMap<string, string | null>;

/** The four counts shown by Coordinate attention surfaces. */
export type AttentionCounts = {
  asks: number;
  delegates: number;
  queued: number;
  unreachable: number;
};

/** One readable domain's contribution to the fleet-wide attention summary. */
export type DomainAttention = { domain: string; counts: AttentionCounts };
/** The fleet totals and each readable domain's counts. */
export type AttentionSummary = { counts: AttentionCounts; domains: DomainAttention[] };

type Terminal = Record<string, unknown>;

/** Read a string label from an unknown terminal record. */
export const labelOf = (terminal: Terminal, key: string): string | undefined => {
  const labels = terminal.labels;
  if (!isRecord(labels)) return undefined;
  const value = labels[key];
  return typeof value === "string" ? value : undefined;
};

/** Keep live terminal records with a string address. */
export const liveTerminals = (terminals: readonly Terminal[]): Terminal[] =>
  terminals.filter((terminal) => terminal.state === "live" && typeof terminal.address === "string");

const liveStatus = (terminal: Terminal): LiveStatus => {
  const status = terminal.status;
  return LIVE_STATUSES.find((known) => known === status) ?? "unknown";
};

const machineOfAddress = (address: string): string | undefined => {
  const slash = address.indexOf("/");
  return slash === -1 ? undefined : address.slice(0, slash);
};

const onMachine = (machine: string | undefined): { machine?: string } =>
  machine === undefined ? {} : { machine };

const terminalName = (terminal: Terminal): string =>
  typeof terminal.name === "string" && terminal.name !== ""
    ? terminal.name
    : String(terminal.address);

/** Collect each delegate session named by a backlog, items' then retros', in document order. */
export const referencedSessions = (backlog: Backlog): string[] => {
  const seen = new Set<string>();
  for (const item of backlog.items) for (const ref of item.delegates) seen.add(ref.session);
  for (const retro of backlog.retros ?? []) seen.add(retro.delegate.session);
  return [...seen];
};

/**
 * Join a backlog's delegate refs and unfiled live terminals.
 * @param backlog The validated backlog.
 * @param terminals Live terminal records from Herdr.
 * @param ended Readable ended records keyed by session.
 * @param domain The domain being summarized.
 * @returns The delegate rows for each item and each retro, and any unfiled rows.
 */
export const joinDelegates = (
  backlog: Backlog,
  terminals: readonly Terminal[],
  ended: EndedRecords,
  domain: string,
): DelegateJoin => {
  const live = liveTerminals(terminals);
  const referenced = new Set(referencedSessions(backlog));
  const bySession = new Map<string, Terminal>();
  for (const terminal of live) {
    const session = labelOf(terminal, SESSION_LABEL);
    if (session !== undefined && !bySession.has(session)) bySession.set(session, terminal);
  }
  const unreferenced = live.filter((terminal) => {
    const session = labelOf(terminal, SESSION_LABEL);
    return session === undefined || !referenced.has(session);
  });
  const candidates = unreferenced.filter(
    (terminal) =>
      labelOf(terminal, DOMAIN_LABEL) === domain && labelOf(terminal, ROLE_LABEL) !== "coordinator",
  );
  const parents = new Set<unknown>([
    ...[...bySession.values()].map((terminal) => terminal.address),
    ...candidates.map((terminal) => terminal.address),
  ]);
  const placed = new Set<unknown>();
  const nested = (address: unknown, depth: number): DelegateRow[] =>
    unreferenced
      .filter((terminal) => terminal.parent === address && !placed.has(terminal.address))
      .flatMap((terminal) => {
        placed.add(terminal.address);
        return [terminalRow(terminal, depth), ...nested(terminal.address, depth + 1)];
      });
  const terminalRow = (terminal: Terminal, depth: number): DelegateRow => ({
    source: "terminal",
    key: String(terminal.address),
    name: terminalName(terminal),
    depth,
    state: { kind: "live", status: liveStatus(terminal) },
    ...onMachine(machineOfAddress(String(terminal.address))),
  });
  const refRows = (ref: DelegateRef): DelegateRow[] => {
    const terminal = bySession.get(ref.session);
    const at = ended.get(ref.session);
    const state: DelegateState =
      terminal !== undefined
        ? { kind: "live", status: liveStatus(terminal) }
        : at !== undefined
          ? { kind: "ended", at }
          : { kind: "gone" };
    const row: DelegateRow = {
      source: "ref",
      key: ref.session,
      name: ref.name,
      depth: 0,
      state,
      ...onMachine(ref.machine),
    };
    return terminal === undefined ? [row] : [row, ...nested(terminal.address, 1)];
  };
  const byItem = new Map<string, DelegateRow[]>();
  for (const item of backlog.items) byItem.set(item.id, item.delegates.flatMap(refRows));
  const byRetro = new Map<string, DelegateRow[]>();
  for (const retro of backlog.retros ?? []) byRetro.set(retro.id, refRows(retro.delegate));
  const unfiled = candidates
    .filter((terminal) => !parents.has(terminal.parent) && !placed.has(terminal.address))
    .flatMap((terminal) => {
      placed.add(terminal.address);
      return [terminalRow(terminal, 0), ...nested(terminal.address, 1)];
    });
  return { byItem, byRetro, unfiled };
};

/**
 * Count a readable domain's open asks, queued launches, unreachable machines, and live done/idle
 * delegates without an open ask. A retro's delegate adds none: its retro waits on the
 * coordinator, not the user.
 * @param domain The domain.
 * @param backlog The validated backlog.
 * @param queued The domain's queued launch entries.
 * @param delegates Its joined delegate rows.
 * @param unreachableMachines Machine names the watcher marked unreachable for this domain.
 * @returns The domain's attention counts.
 */
export const attentionForDomain = <Queued>(
  domain: string,
  backlog: Backlog,
  queued: readonly Queued[],
  delegates: DelegateJoin,
  unreachableMachines: readonly string[] = [],
): DomainAttention => {
  const keys = new Set<string>();
  for (const item of backlog.items) {
    if (item.ask !== null) continue;
    for (const row of delegates.byItem.get(item.id) ?? [])
      if (row.state.kind === "live" && (row.state.status === "done" || row.state.status === "idle"))
        keys.add(row.key);
  }
  for (const row of delegates.unfiled)
    if (row.state.kind === "live" && (row.state.status === "done" || row.state.status === "idle"))
      keys.add(row.key);
  return {
    domain,
    counts: {
      asks: backlog.items.filter(
        (item) => item.ask !== null && item.status !== "done" && item.status !== "dismissed",
      ).length,
      delegates: keys.size,
      queued: queued.length,
      unreachable: new Set(unreachableMachines).size,
    },
  };
};

/**
 * Sum domain counts and apply the fleet-wide unique unreachable-machine count.
 * @param domains Readable domain counts.
 * @param unreachable The number of unique unavailable machines across the fleet.
 * @returns The fleet counts and domain breakdown.
 */
export const attentionSummary = (
  domains: readonly DomainAttention[],
  unreachable: number,
): AttentionSummary => ({
  counts: domains.reduce(
    (total, entry) => ({
      asks: total.asks + entry.counts.asks,
      delegates: total.delegates + entry.counts.delegates,
      queued: total.queued + entry.counts.queued,
      unreachable,
    }),
    { asks: 0, delegates: 0, queued: 0, unreachable },
  ),
  domains: [...domains],
});

/** The validated state files and queues used to calculate one domain's attention. */
export type AttentionDomainInput = {
  domain: string;
  backlog: Backlog;
  queued: readonly unknown[];
  ended: EndedRecords;
  unreachable: readonly string[];
};

/**
 * Calculate the CLI's fleet attention summary from state inputs and an injected live terminal list.
 * @param inputs Readable domain state from the selected backend.
 * @param terminals Live terminal data from the CLI or Herdr mod host.
 * @returns The fleet totals and per-domain breakdown.
 */
export const summarizeFleetAttention = (
  inputs: readonly AttentionDomainInput[],
  terminals: readonly Terminal[],
): AttentionSummary => {
  const unreachable = new Set<string>();
  const domains = inputs.map((input) => {
    for (const machine of input.unreachable) unreachable.add(machine);
    return attentionForDomain(
      input.domain,
      input.backlog,
      input.queued,
      joinDelegates(input.backlog, terminals, input.ended, input.domain),
      input.unreachable,
    );
  });
  return attentionSummary(domains, unreachable.size);
};

const nonNegativeInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const countsOf = (value: unknown): AttentionCounts | undefined => {
  if (!isRecord(value)) return undefined;
  const { asks, delegates, queued, unreachable } = value;
  if (
    !nonNegativeInteger(asks) ||
    !nonNegativeInteger(delegates) ||
    !nonNegativeInteger(queued) ||
    !nonNegativeInteger(unreachable)
  )
    return undefined;
  return { asks, delegates, queued, unreachable };
};

/**
 * Validate the JSON object returned by `coordinate attention --json`.
 * @param text CLI stdout.
 * @returns The checked summary, or undefined for invalid output.
 */
export const parseAttentionSummary = (text: string): AttentionSummary | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !Array.isArray(parsed.domains)) return undefined;
    const counts = countsOf(parsed.counts);
    if (counts === undefined) return undefined;
    const domains: DomainAttention[] = [];
    for (const entry of parsed.domains) {
      if (!isRecord(entry) || typeof entry.domain !== "string" || entry.domain === "")
        return undefined;
      const domainCounts = countsOf(entry.counts);
      if (domainCounts === undefined) return undefined;
      domains.push({ domain: entry.domain, counts: domainCounts });
    }
    return { counts, domains };
  } catch {
    return undefined;
  }
};
