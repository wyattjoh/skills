import { Effect } from "effect";
import type { DomainAttention } from "./backlog-store/attention.ts";
import { attentionForDomain, attentionSummary, joinDelegates } from "./backlog-store/attention.ts";
import { validateBacklog } from "./backlog-store/schema.ts";
import type { Config } from "./config.ts";
import { backlogList } from "./backlog-list.ts";
import { readCapacityQueue } from "./capacity-queue.ts";
import * as hc from "./herdr.ts";
import { stateStore } from "./state.ts";
import { readUnreachableMachines } from "./watch.ts";

/**
 * Read fleet-wide attention counts and per-domain breakdowns from the CLI's canonical sources.
 * Unreadable or invalid domain data contributes no counts. A failed Herdr read contributes no
 * done/idle delegate counts, while the other readable signals remain available.
 * @param config Coordinate config.
 * @returns Fleet counts and the per-domain breakdown.
 */
export const readFleetAttention = Effect.fn("readFleetAttention")(function* (config: Config) {
  const listing = yield* backlogList(stateStore(config.stateDir), {
    machine: undefined,
    now: Date.now(),
    documents: true,
    domain: undefined,
  });
  const listedTerminals = yield* hc.list().pipe(Effect.catch(() => Effect.succeed([])));
  const terminals: Record<string, unknown>[] = [];
  for (const listed of listedTerminals) {
    if (!listed.live) continue;
    const terminal = yield* hc
      .get(listed.address)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (terminal === undefined || !terminal.live) continue;
    terminals.push({
      address: terminal.address,
      name: terminal.name,
      parent: terminal.parent,
      state: "live",
      status: terminal.status,
      labels: terminal.labels,
    });
  }

  const domains: DomainAttention[] = [];
  const unreachable = new Set<string>();
  for (const row of listing.domains) {
    if (!("document" in row) || row.document === null || row.unreadable !== null) continue;
    const checked = validateBacklog(row.document);
    if (!checked.ok) continue;
    const unavailable = yield* readUnreachableMachines(config, row.domain).pipe(
      Effect.catch(() => Effect.succeed([])),
    );
    for (const machine of unavailable) unreachable.add(machine);
    const queued = yield* readCapacityQueue(config, row.domain).pipe(
      Effect.map((queue) => queue.entries),
      Effect.catch(() => Effect.succeed([])),
    );
    const ended = new Map(Object.entries(row.ended));
    const delegates = joinDelegates(checked.backlog, terminals, ended, row.domain);
    domains.push(attentionForDomain(row.domain, checked.backlog, queued, delegates, unavailable));
  }
  return attentionSummary(domains, unreachable.size);
});
