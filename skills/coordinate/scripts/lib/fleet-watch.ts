import { Effect, Schema } from "effect";
import { remoteMachineOf } from "./delegate-capacity.ts";
import { HerdrError, herdr } from "./herdr.ts";
import type { WatchEventData } from "./watch.ts";

/**
 * One fleet reading: `m:<machine>` and `t:<address>` keys mapped to a state.
 * Terminal states fold `idle` and `done` into `settled`.
 */
export type FleetSnapshot = ReadonlyMap<string, string>;

const FleetDocument = Schema.Struct({
  machines: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          state: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  ),
  terminals: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      status: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

/**
 * Fold a terminal status into the states the manager tracks.
 * @param status Status from `hc ls`, or undefined for a partial row.
 * @returns `settled` for idle and done, `unknown` when missing, otherwise the status.
 */
export const foldStatus = (status: string | undefined): string =>
  status === undefined ? "unknown" : status === "idle" || status === "done" ? "settled" : status;

/**
 * Parse `hc ls --json` into a snapshot, leaving out excluded addresses.
 * @param text JSON text.
 * @param exclude Addresses to skip (the manager's own terminal).
 * @returns The snapshot.
 */
export const parseFleet = (text: string, exclude: ReadonlySet<string>) =>
  Effect.try({
    try: () => Schema.decodeUnknownSync(FleetDocument)(JSON.parse(text)),
    catch: (cause) =>
      new HerdrError({
        command: "hc ls",
        kind: "unreadable_output",
        message: String(cause).slice(0, 300),
      }),
  }).pipe(
    Effect.map((document): FleetSnapshot => {
      const entries: Array<[string, string]> = [];
      for (const machine of document.machines ?? [])
        entries.push([`m:${machine.name}`, machine.state ?? "unknown"]);
      for (const terminal of document.terminals)
        if (!exclude.has(terminal.address))
          entries.push([`t:${terminal.address}`, foldStatus(terminal.status ?? undefined)]);
      return new Map(entries);
    }),
  );

/**
 * Read the coordinator fleet once.
 * @param exclude Addresses to skip.
 * @returns The snapshot.
 */
export const readFleet = Effect.fn("fleet.read")(function* (exclude: ReadonlySet<string>) {
  const text = yield* herdr(["hc", "ls", "--json", "--label", "fleet.role=coordinator"], 10_000);
  return yield* parseFleet(text, exclude);
});

/**
 * What a fleet event can say about where a coordinator runs: each known address's domain, and this
 * core's name for an address with no machine prefix.
 */
export type FleetContext = { domains: ReadonlyMap<string, string>; machine: string | undefined };

const machineOf = (address: string, context: FleetContext): Record<string, string> => {
  const machine = remoteMachineOf(address) ?? context.machine;
  return machine === undefined ? {} : { machine };
};

const subject = (key: string, context: FleetContext): Record<string, string> => {
  const name = key.slice(2);
  if (key.startsWith("m:")) return { source: "machine", machine: name };
  const domain = context.domains.get(name);
  return {
    source: "terminal",
    address: name,
    ...(domain === undefined ? {} : { domain }),
    ...machineOf(name, context),
  };
};

const ARRIVED = {
  terminal: "verify it with hc get (domain, tab, harness) before trusting it",
  machine: "a machine became visible; rediscover the fleet",
};

const DEPARTED = {
  terminal:
    "hc get says why; an arrival with the same domain and tab is a harness handoff, otherwise report it",
  machine: "a machine is no longer listed; rediscover the fleet",
};

const stateText = (source: string | undefined, to: string): string => {
  if (source === "machine")
    return "its coordinators may read as departed until it reconnects; rediscover the fleet";
  return to === "blocked"
    ? "relay its question, options and recommendation, and leave the answer to the user"
    : "read its terminal";
};

/**
 * The watcher events one fleet change produces. Entering `working` is tracked silently; settling,
 * any other state change, arrival and departure each produce one event.
 * @param previous Last good snapshot.
 * @param current New snapshot.
 * @param context Domains and this core's machine name, for the events' attributes.
 * @returns Events, arrivals and changes first, then departures.
 */
export const fleetEvents = (
  previous: FleetSnapshot,
  current: FleetSnapshot,
  context: FleetContext,
): WatchEventData[] => {
  const events: WatchEventData[] = [];
  const event = (kind: string, attrs: Record<string, string>, text: string) =>
    events.push({ kind, attrs, fields: {}, text });
  for (const [key, state] of current) {
    const before = previous.get(key);
    const about = subject(key, context);
    const source = about.source as keyof typeof ARRIVED;
    if (before === undefined) event("fleet-arrived", { ...about, state }, ARRIVED[source]);
    else if (before === state || state === "working") continue;
    else if (state === "settled")
      event(
        "fleet-settled",
        { ...about, from: before },
        "read its last message and delta; relay a new ask or result, or report stranded work",
      );
    else
      event("fleet-state", { ...about, from: before, to: state }, stateText(about.source, state));
  }
  for (const key of previous.keys())
    if (!current.has(key)) {
      const about = subject(key, context);
      event("fleet-departed", about, DEPARTED[about.source as keyof typeof DEPARTED]);
    }
  return events;
};

/**
 * Events for domains with answered items but no live coordinator.
 * @param backlogs Items by domain.
 * @param liveDomains Domains with a live coordinator.
 * @returns One unattended event per affected domain, with its answered item ids.
 */
export const unattendedAnswerEvents = (
  backlogs: ReadonlyMap<string, readonly { id: string; status: string }[]>,
  liveDomains: ReadonlySet<string>,
): WatchEventData[] =>
  [...backlogs].flatMap(([domain, items]) => {
    const ids = items
      .filter((item) => item.status === "answered")
      .map((item) => item.id)
      .toSorted();
    if (liveDomains.has(domain) || ids.length === 0) return [];
    return [
      {
        kind: "fleet-unattended",
        attrs: { source: "domain", domain, items: ids.join(",") },
        fields: {},
        text: "answered items have no live coordinator; report them",
      },
    ];
  });

/**
 * The fleet as the watcher's live view lists it.
 * @param fleet Last good snapshot, or undefined before the first.
 * @param domains Known domains by address.
 * @returns One entry per coordinator or machine.
 */
export const fleetSummary = (
  fleet: FleetSnapshot | undefined,
  domains: ReadonlyMap<string, string>,
): string[] =>
  [...(fleet ?? [])].map(([key, value]) => {
    const name = key.slice(2);
    if (key.startsWith("m:")) return `machine ${name} [${value}]`;
    return `${domains.get(name) ?? "?"} ${name} [${value}]`;
  });
