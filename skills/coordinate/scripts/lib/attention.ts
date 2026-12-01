import { Effect } from "effect";
import type { AttentionDomainInput } from "./backlog-store/attention.ts";
import { summarizeFleetAttention } from "./backlog-store/attention.ts";
import { validateBacklog } from "./backlog-store/schema.ts";
import type { Config } from "./config.ts";
import { backlogList } from "./backlog-list.ts";
import { readCapacityQueue } from "./capacity-queue.ts";
import * as hc from "./herdr.ts";
import { stateStore } from "./state.ts";
import { readUnreachableMachines } from "./watch.ts";

const readCoreTerminals = () =>
  Effect.gen(function* () {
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
    return terminals;
  });

/**
 * Read fleet-wide attention from the CLI's canonical state sources and an injected live terminal
 * source. Unreadable or invalid domain data contributes no counts. A failed terminal read
 * contributes no done/idle delegate counts, while the other readable signals remain available.
 * @param config Coordinate config.
 * @param terminalSource Live terminal data provider, defaulting to Herdr core.
 * @returns Fleet counts and the per-domain breakdown.
 */
export const readFleetAttention = Effect.fn("readFleetAttention")(function* (
  config: Config,
  terminalSource: typeof readCoreTerminals = readCoreTerminals,
) {
  const listing = yield* backlogList(stateStore(config.stateDir), {
    machine: undefined,
    now: Date.now(),
    documents: true,
    domain: undefined,
  });
  const terminals = yield* terminalSource().pipe(Effect.catch(() => Effect.succeed([])));
  const inputs: AttentionDomainInput[] = [];
  for (const row of listing.domains) {
    if (!("document" in row) || row.document === null || row.unreadable !== null) continue;
    const checked = validateBacklog(row.document);
    if (!checked.ok) continue;
    const unreachable = yield* readUnreachableMachines(config, row.domain).pipe(
      Effect.catch(() => Effect.succeed([])),
    );
    const queued = yield* readCapacityQueue(config, row.domain).pipe(
      Effect.map((queue) => queue.entries),
      Effect.catch(() => Effect.succeed([])),
    );
    inputs.push({
      domain: row.domain,
      backlog: checked.backlog,
      queued,
      ended: new Map(Object.entries(row.ended)),
      unreachable,
    });
  }
  return summarizeFleetAttention(inputs, terminals);
});
