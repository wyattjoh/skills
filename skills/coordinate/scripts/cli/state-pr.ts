import { Effect, Option } from "effect";
import { Command } from "effect/cli";
import { prList, prRecheck, prSubscribe, prUnsubscribe } from "../lib/backlog-doc.ts";
import { answerDomain, resolveDomain } from "../lib/fleet.ts";
import { migrateState } from "../lib/migrate.ts";
import { listenStatusPath, readListeningIds } from "../lib/pr-listen.ts";
import { watcherAlive } from "../lib/watch-lock.ts";
import { latestPrStatuses, readPrCursors } from "../lib/watch.ts";
import { argument, booleanFlag, choiceFlag, execute, optionalStringFlag } from "./common.ts";

const stateMigrateCommand = Command.make(
  "migrate",
  {
    to: choiceFlag("to", ["herdr-doc", "files"], "where the shared documents go"),
  },
  (options) => execute((config) => migrateState(config, options.to), false),
).pipe(
  Command.withDescription(
    "move every backlog, capacity queue, the harness policy and ended records between this machine's files and the home's document store (state_home); run it on the home, refused while any watcher, delegate or queued retry is live; the source files are kept as a read-only files-backup folder, and the config is not edited",
  ),
);

export const stateCommand = Command.make("state").pipe(
  Command.withDescription("move coordinate's shared state between storage backends"),
  Command.withSubcommands([stateMigrateCommand]),
);

const prSubscribeCommand = Command.make(
  "subscribe",
  {
    ref: argument("ref", "PR ref (host/owner/repo#number)"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(answerDomain(Option.getOrUndefined(options.domain)), (domain) =>
        prSubscribe(config, domain, options.ref),
      ),
    ),
).pipe(
  Command.withDescription(
    "subscribe after fetching a complete baseline; a failed fetch changes nothing",
  ),
);

const prUnsubscribeCommand = Command.make(
  "unsubscribe",
  {
    ref: argument("ref", "PR ref (host/owner/repo#number)"),
    id: optionalStringFlag("id", "subscription generation UUID, to resolve conflicting aliases"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(answerDomain(Option.getOrUndefined(options.domain)), (domain) =>
        prUnsubscribe(config, domain, options.ref, Option.getOrUndefined(options.id)),
      ),
    ),
).pipe(Command.withDescription("remove an explicit PR subscription"));

const prListCommand = Command.make(
  "list",
  {
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag(
      "json",
      "print subscriptions as JSON, each with its latest known status (the watcher's, else the baseline's)",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(resolveDomain(Option.getOrUndefined(options.domain)), (domain) =>
        Effect.flatMap(
          options.json
            ? Effect.all({
                latest: latestPrStatuses(config, domain),
                cursors: readPrCursors(config, domain),
                listening: watcherAlive(config.stateDir, domain).pipe(
                  Effect.map((holder) =>
                    readListeningIds(listenStatusPath(config.stateDir, domain), holder),
                  ),
                ),
              })
            : Effect.succeed({ latest: {}, cursors: {}, listening: [] as string[] }),
          ({ latest, cursors, listening }) =>
            prList(config, domain, options.json, latest, cursors, listening),
        ),
      ),
    ),
).pipe(Command.withDescription("list explicit PR subscriptions"));

const prRecheckCommand = Command.make(
  "recheck",
  {
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(answerDomain(Option.getOrUndefined(options.domain)), (domain) =>
        prRecheck(config, domain, new Date().toISOString()),
      ),
    ),
).pipe(
  Command.withDescription(
    "record a request that the domain's watcher poll every PR subscription on its next tick, bypassing quiet backoff, the idle cap, listener relaxation and cached batches; allowed outside a Herdr terminal with --domain, as item start is",
  ),
);

export const prCommand = Command.make("pr").pipe(
  Command.withDescription("manage domain-scoped PR subscriptions"),
  Command.withSubcommands([
    prSubscribeCommand,
    prUnsubscribeCommand,
    prListCommand,
    prRecheckCommand,
  ]),
);
