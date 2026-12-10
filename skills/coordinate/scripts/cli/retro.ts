import { Effect, Option } from "effect";
import { Command } from "effect/cli";
import { retroClose, retroList, retroShow } from "../lib/backlog-doc.ts";
import { answerDomain, resolveDomain } from "../lib/fleet.ts";
import { citedPage } from "../lib/wiki.ts";
import { argument, booleanFlag, execute, optionalStringFlag, stringFlag } from "./common.ts";

const retroListCommand = Command.make(
  "list",
  {
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    done: booleanFlag("done", "include closed retros"),
    json: booleanFlag("json", "print the retros as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(resolveDomain(Option.getOrUndefined(options.domain)), (domain) =>
        retroList(config, domain, { done: options.done, json: options.json }),
      ),
    ),
).pipe(Command.withDescription("list running retros, or every retro with --done"));

const retroShowCommand = Command.make(
  "show",
  {
    id: argument("id", "retro id, such as r2"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print JSON instead of Markdown"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(resolveDomain(Option.getOrUndefined(options.domain)), (domain) =>
        retroShow(config, domain, { id: options.id, json: options.json }),
      ),
    ),
).pipe(Command.withDescription("render one retro by id, including closed ones"));

const retroCloseCommand = Command.make(
  "close",
  {
    id: argument("id", "retro id, such as r2"),
    outcomeMd: stringFlag("outcome-md", "what the retro found and what was done, as Markdown"),
    dismissed: booleanFlag("dismissed", "close as dismissed instead of done"),
    wiki: optionalStringFlag(
      "wiki",
      "the type: retro wiki page written from its report, by name; refused when no such page exists",
    ),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the closed retro as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = yield* answerDomain(Option.getOrUndefined(options.domain));
        const wiki = Option.getOrUndefined(options.wiki);
        if (wiki !== undefined) yield* citedPage(config, domain, wiki);
        return yield* retroClose(config, domain, {
          id: options.id,
          outcomeMarkdown: options.outcomeMd,
          dismissed: options.dismissed,
          wiki,
          json: options.json,
          now: new Date().toISOString(),
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "close a running retro as done (or dismissed) with an outcome and, with --wiki, its wiki page; ending its delegate marks a still-running retro done, and this still adds both afterwards",
  ),
);

export const retroCommand = Command.make("retro").pipe(
  Command.withDescription(
    "read and close retros: records of retro delegates, kept apart from items (launch one with coordinate delegate --retro)",
  ),
  Command.withSubcommands([retroListCommand, retroShowCommand, retroCloseCommand]),
);
