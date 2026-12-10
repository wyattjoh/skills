import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { coordinatorDomain, domainOfCaller, Refused } from "../lib/fleet.ts";
import {
  commitWiki,
  LINT_INTERVAL_DAYS,
  lintLines,
  lintWiki,
  markLint,
  wikiList,
  wikiPath,
  wikiShow,
} from "../lib/wiki.ts";
import {
  LinesWithExit,
  argument,
  booleanFlag,
  execute,
  optionalStringFlag,
  stringFlag,
} from "./common.ts";

const sharedFlag = booleanFlag(
  "shared",
  "the shared wiki instead of this domain's (only the manager coordinator writes it)",
);
const wikiDomainFlag = optionalStringFlag("domain", "domain (default: this coordinator's label)");

const wikiPathCommand = Command.make(
  "path",
  {
    shared: sharedFlag,
    domain: wikiDomainFlag,
    json: booleanFlag("json", "print domain, shared and path as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(coordinatorDomain(Option.getOrUndefined(options.domain)), (domain) =>
        wikiPath(config, domain, { shared: options.shared, json: options.json }),
      ),
    ),
).pipe(
  Command.withDescription(
    "print the wiki's folder, creating and git-initializing it on first use (--shared: the manager's shared wiki)",
  ),
);

const wikiLintCommand = Command.make(
  "lint",
  {
    shared: sharedFlag,
    domain: wikiDomainFlag,
    json: booleanFlag("json", "print path, page count and problems as JSON"),
    mark: booleanFlag(
      "mark",
      "when lint passes, record today as the last lint, restarting the watcher's weekly lint-due",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = yield* coordinatorDomain(Option.getOrUndefined(options.domain));
        if (options.mark && options.shared)
          return yield* new Refused({
            message: "--mark records the domain wiki's lint clock; run it without --shared",
          });
        const now = new Date();
        const result = yield* lintWiki(config, domain, { shared: options.shared, now });
        // Problems exit 1: fix the pages (or close the findings) and lint again.
        const marked =
          options.mark && result.problems.length === 0 ? now.toISOString().slice(0, 10) : null;
        if (marked !== null) yield* markLint(config, domain, marked);
        const code = result.problems.length > 0 ? 1 : 0;
        if (options.json)
          return new LinesWithExit(
            [JSON.stringify(options.mark ? { ...result, marked } : result, null, 2)],
            code,
          );
        return new LinesWithExit(
          [
            ...lintLines(result),
            ...(marked === null
              ? []
              : [
                  `recorded the last lint as ${marked}; the watcher's next lint-due is ${LINT_INTERVAL_DAYS} days later`,
                ]),
          ],
          code,
        );
      }),
    ),
).pipe(
  Command.withDescription(
    "check the wiki: frontmatter, orphans, index.md, [[links]], undated claims about code, covers globs, findings open over 14 days; exit 1 on problems; --mark records a pass for the watcher's weekly lint-due",
  ),
);

const wikiCommitCommand = Command.make(
  "commit",
  {
    message: stringFlag("message", "one-line commit message (required)").pipe(Flag.withAlias("m")),
    shared: sharedFlag,
    domain: wikiDomainFlag,
    json: booleanFlag(
      "json",
      "print path, committed hash, blocking lint problems and warnings as JSON",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(coordinatorDomain(Option.getOrUndefined(options.domain)), (domain) =>
        commitWiki(config, domain, {
          shared: options.shared,
          message: options.message,
          now: new Date(),
        }).pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* (result) {
              if (options.json)
                return new LinesWithExit(
                  [JSON.stringify(result, null, 2)],
                  result.problems.length > 0 ? 1 : 0,
                );
              for (const { kind, message } of result.warnings)
                yield* Console.error(`warning: ${kind}: ${message}`);
              if (result.warnings.length > 0)
                yield* Console.error(
                  `wiki lint: ${result.warnings.length} warnings in ${result.path}`,
                );
              if (result.problems.length > 0) {
                // Lint refuses the commit: exit 1 with the problems, as `wiki lint` prints them.
                yield* Console.error(
                  `refused: wiki lint found ${result.problems.length} problems in ${result.path}, nothing committed`,
                );
                return new LinesWithExit(
                  result.problems.map((problem) => `${problem.kind}: ${problem.message}`),
                  1,
                );
              }
              return [
                result.committed === null
                  ? `nothing to commit in ${result.path}`
                  : `committed ${result.committed} in ${result.path}: ${options.message.trim()}`,
              ];
            }),
          ),
        ),
      ),
    ),
).pipe(
  Command.withDescription(
    "commit wiki changes locally; lint problems in changed files and links to removed pages block the commit; other lint problems are warnings",
  ),
);

const wikiReadDomainFlag = optionalStringFlag(
  "domain",
  "domain (default: the calling terminal's label)",
);

const wikiListCommand = Command.make(
  "list",
  {
    domain: wikiReadDomainFlag,
    json: booleanFlag(
      "json",
      "print { domain, path, lastLint, pages, invalid }: each valid page's frontmatter in index order, and the names of pages with invalid frontmatter",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(domainOfCaller(Option.getOrUndefined(options.domain)), (domain) =>
        wikiList(config, domain, options.json),
      ),
    ),
).pipe(
  Command.withDescription(
    "list the domain wiki's pages in index order with their type and description, and the last lint; read-only, a missing wiki lists none and is not created",
  ),
);

const wikiShowCommand = Command.make(
  "show",
  {
    name: argument("name", "page name, as wiki list prints it"),
    domain: wikiReadDomainFlag,
    json: booleanFlag(
      "json",
      "print { domain, name, file, meta, errors, body }: meta is null when the frontmatter is invalid",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(domainOfCaller(Option.getOrUndefined(options.domain)), (domain) =>
        wikiShow(config, domain, { name: options.name, json: options.json }),
      ),
    ),
).pipe(
  Command.withDescription(
    "print one domain wiki page's frontmatter and Markdown body; read-only, refused for a name wiki list does not print",
  ),
);

export const wikiCommand = Command.make("wiki").pipe(
  Command.withDescription(
    "locate, read, lint and commit the domain's wiki of dated knowledge pages (the coordinator is its only writer)",
  ),
  Command.withSubcommands([
    wikiPathCommand,
    wikiListCommand,
    wikiShowCommand,
    wikiLintCommand,
    wikiCommitCommand,
  ]),
);
