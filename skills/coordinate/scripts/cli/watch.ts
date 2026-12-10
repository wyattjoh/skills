import { Cause, Effect, Exit, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { domainOfCaller, Refused, resolveDomain } from "../lib/fleet.ts";
import { resumeWatcher, withCoordinatorClaim } from "../lib/coordinator-owner.ts";
import { StdoutLine, terminalId } from "../lib/cli-runtime.ts";
import { readFleetAttention } from "../lib/attention.ts";
import { showOutbox, watch, WATCH_ROLES } from "../lib/watch.ts";
import { showCapacityQueue } from "../lib/capacity-queue.ts";
import { stopWatcher, watcherInfoLine } from "../lib/watch-terminal.ts";
import { wikiList } from "../lib/wiki.ts";
import {
  booleanFlag,
  execute,
  optionalStringFlag,
  stringFlag,
  watchTerminalRenderer,
} from "./common.ts";

const watchOutboxCommand = Command.make(
  "outbox",
  {
    domain: optionalStringFlag("domain", "domain (default: the calling terminal's label)"),
    json: booleanFlag(
      "json",
      "print { domain, events } with each event's kind, attrs, fields and text",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = yield* domainOfCaller(Option.getOrUndefined(options.domain));
        return yield* showOutbox(config, domain, options.json);
      }),
    ),
).pipe(
  Command.withDescription(
    "show the watcher events queued for the coordinator but not yet delivered; read-only",
  ),
);

const queueShowCommand = Command.make(
  "show",
  {
    domain: optionalStringFlag("domain", "domain (default: the calling terminal's label)"),
    json: booleanFlag(
      "json",
      "print { domain, entries } with each entry's item, machine, order and per-machine position",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = yield* domainOfCaller(Option.getOrUndefined(options.domain));
        return yield* showCapacityQueue(config, domain, options.json);
      }),
    ),
).pipe(
  Command.withDescription(
    "show the items waiting for a free delegate slot, with each one's machine and place in that machine's queue; read-only",
  ),
);

export const queueCommand = Command.make("queue").pipe(
  Command.withDescription("read the capacity queue that delegate --queue-if-full writes"),
  Command.withSubcommands([queueShowCommand]),
);

export const attentionCommand = Command.make(
  "attention",
  {
    json: booleanFlag("json", "print { counts, domains } as JSON"),
  },
  (options) =>
    execute(
      (config) =>
        Effect.map(readFleetAttention(config), (summary) =>
          options.json
            ? [JSON.stringify(summary)]
            : [
                `asks ${summary.counts.asks}; done/idle ${summary.counts.delegates}; queued ${summary.counts.queued}; unreachable ${summary.counts.unreachable}`,
                ...summary.domains.map(
                  ({ domain, counts }) =>
                    `${domain}: asks ${counts.asks}; done/idle ${counts.delegates}; queued ${counts.queued}; unreachable ${counts.unreachable}`,
                ),
              ],
        ),
      false,
    ),
).pipe(
  Command.withDescription(
    "read fleet-wide asks, done/idle delegates, queued launches and unreachable machines; read-only",
  ),
);

const panelSource = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isSuccess(exit)
      ? { ok: true as const, data: exit.value }
      : { ok: false as const, error: Cause.pretty(exit.cause) },
  );

const panelSnapshotCommand = Command.make(
  "snapshot",
  {
    domain: optionalStringFlag(
      "domain",
      "domain (default: the calling terminal's label; outside a labelled terminal, fleet attention only)",
    ),
    json: booleanFlag("json", "print one batched read-only panel snapshot as JSON"),
  },
  (options) =>
    execute(
      (config) =>
        Effect.gen(function* () {
          const requested = Option.getOrUndefined(options.domain);
          // The panel reads the listing view with no domain and no terminal label: give it the
          // fleet attention alone rather than refusing.
          const domain =
            requested ??
            (yield* domainOfCaller(undefined).pipe(Effect.catch(() => Effect.succeed(undefined))));
          if (domain === undefined) {
            const attention = yield* panelSource(readFleetAttention(config));
            return [JSON.stringify({ attention, domains: [] })];
          }
          const [attention, queue, outbox, wiki] = yield* Effect.all([
            panelSource(readFleetAttention(config)),
            panelSource(
              Effect.map(showCapacityQueue(config, domain, true), (lines) =>
                JSON.parse(lines[0] ?? "{}"),
              ),
            ),
            panelSource(
              Effect.map(showOutbox(config, domain, true), (lines) => JSON.parse(lines[0] ?? "{}")),
            ),
            panelSource(
              Effect.map(wikiList(config, domain, true), (lines) => JSON.parse(lines[0] ?? "{}")),
            ),
          ]);
          const payload = {
            attention,
            domains: [{ domain, queue, outbox, wiki }],
          };
          return [JSON.stringify(payload)];
        }),
      false,
    ),
).pipe(
  Command.withDescription(
    "read outbox, wiki list, fleet attention and capacity queue for a panel in one invocation; read-only",
  ),
);

export const panelCommand = Command.make("panel").pipe(
  Command.withDescription("read panel-oriented snapshots"),
  Command.withSubcommands([panelSnapshotCommand]),
);

export const watchCommand = Command.make(
  "watch",
  {
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    owner: optionalStringFlag("owner", "coordinator terminal address (required with --deliver)"),
    role: stringFlag(
      "role",
      "coordinator, or manager to also watch the coordinator fleet (labels, plus leases on herdr-doc)",
    ).pipe(Flag.withDefault("coordinator")),
    interval: stringFlag("interval", "herdr-core poll interval").pipe(Flag.withDefault("5")),
    forgeInterval: stringFlag(
      "forge-interval",
      "fastest GitHub/Forgejo and due-date poll interval; quiet and finished PRs poll slower",
    ).pipe(Flag.withDefault("90")),
    maxMinutes: stringFlag(
      "max-minutes",
      "exit with an alive line after this long without events",
    ).pipe(Flag.withDefault("110")),
    replace: booleanFlag("replace", "with --arm, replace only this coordinator's watcher"),
    deliver: booleanFlag("deliver", "send each tick's event batch to the explicit owner address"),
    arm: booleanFlag("arm", "launch the domain watcher in its own Herdr terminal"),
    stop: booleanFlag("stop", "stop the domain's Herdr watcher terminal"),
    follow: booleanFlag(
      "follow",
      "keep running and write event lines to stdout (no alive line or time limit)",
    ),
  },
  (options) =>
    execute(
      (config) =>
        Effect.gen(function* () {
          const domainFlag = Option.getOrUndefined(options.domain);
          const ownerFlag = Option.getOrUndefined(options.owner);
          if (options.arm && options.stop)
            return yield* new Refused({ message: "choose either --arm or --stop" });
          if ((options.arm || options.stop) && (options.deliver || options.follow))
            return yield* new Refused({ message: "--arm and --stop cannot run a watch loop" });
          if (options.deliver && (!domainFlag || !ownerFlag))
            return yield* new Refused({
              message:
                "watch --deliver requires explicit --domain <domain> and --owner <coordinator address>",
            });
          const role = WATCH_ROLES.find((candidate) => candidate === options.role);
          if (role === undefined)
            return yield* new Refused({
              message: `--role must be one of ${WATCH_ROLES.join(", ")}, not ${options.role}`,
            });
          const domain = yield* resolveDomain(domainFlag);
          const self = yield* terminalId;
          const owner = ownerFlag ?? self;
          if (options.arm) {
            if (!owner)
              return yield* new Refused({
                message: "HC_TERMINAL_ID is unset: run this in the coordinator terminal",
              });
            if (owner !== self)
              return yield* new Refused({
                message: "run watch --arm from the watcher owner's terminal",
              });
            return [watcherInfoLine(yield* resumeWatcher(config, domain, owner, options.replace))];
          }
          if (options.stop) {
            if (!owner)
              return yield* new Refused({
                message: "HC_TERMINAL_ID is unset: run this in the coordinator terminal",
              });
            if (owner !== self)
              return yield* new Refused({
                message: "run watch --stop from the watcher owner's terminal",
              });
            return yield* withCoordinatorClaim(config, domain, stopWatcher(config, domain, owner));
          }
          return yield* watch(config, {
            domain,
            role,
            intervalMs: Number(options.interval) * 1000,
            forgeIntervalMs: Number(options.forgeInterval) * 1000,
            maxMs: Number(options.maxMinutes) * 60_000,
            owner,
            replace: options.replace,
            deliver: options.deliver,
            today: () => new Date().toISOString().slice(0, 10),
            now: () => Date.now(),
            follow: options.follow || options.deliver,
            emit: yield* StdoutLine,
            render: options.deliver ? yield* watchTerminalRenderer : undefined,
          });
        }),
      false,
    ),
).pipe(
  Command.withDescription(
    "watch a domain's delegates, PRs and backlog events; use --deliver with explicit --domain and --owner in the dedicated Herdr watcher terminal",
  ),
  Command.withSubcommands([watchOutboxCommand]),
);
