import { Effect, Option } from "effect";
import { Command } from "effect/cli";
import {
  boundaryAdd,
  boundaryReplace,
  boundaryRm,
  checkoutAdd,
  checkoutRm,
  focusSet,
  policyAdd,
  policyLs,
  policyReplace,
  policyRm,
  backlogView,
  showBacklog,
} from "../lib/backlog-doc.ts";
import { type Config } from "../lib/config.ts";
import { answerDomain, coordinatorDomain, Refused, resolveDomain } from "../lib/fleet.ts";
import { terminalId } from "../lib/cli-runtime.ts";
import { renameDomain } from "../lib/rename.ts";
import { renameCoordinatorTab } from "../lib/tab-title.ts";
import { listBacklogs } from "../lib/backlog-list.ts";
import { citedPage } from "../lib/wiki.ts";
import {
  argument,
  booleanFlag,
  execute,
  optionalArgument,
  optionalStringFlag,
  refuse,
} from "./common.ts";

export const showRecord = (config: Config, domain: string, id: string, json: boolean) =>
  backlogView(
    config,
    domain,
    { id, done: true, policies: false, verbose: true },
    json ? "json" : "markdown",
  );

const backlogShowCommand = Command.make(
  "show",
  {
    id: optionalArgument("id", "one item or finding id, including closed records"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print JSON instead of Markdown"),
    done: booleanFlag("done", "include closed items in the Done section"),
    verbose: booleanFlag(
      "verbose",
      "include full context, options and recommendation for answered asks",
    ),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(resolveDomain(Option.getOrUndefined(options.domain)), (domain) =>
        Option.match(options.id, {
          onNone: () =>
            showBacklog(config, domain, options.json, undefined, options.done, options.verbose),
          onSome: (id) => showRecord(config, domain, id, options.json),
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "render one item or finding by id, or the backlog as Markdown, hiding closed items from the list unless --done is set; --verbose restores full answered-ask details in the list",
  ),
);

const backlogListCommand = Command.make(
  "list",
  {
    domain: optionalStringFlag("domain", "only this domain (default: every domain)"),
    json: booleanFlag(
      "json",
      "print { machine, domains: [{ domain, lease }] }: lease is { machine, address, expiry, live, terminal } or null, terminal the address to focus from this machine",
    ),
    documents: booleanFlag(
      "documents",
      "with --json, also give each domain's stored document, unreadable (the reason it could not be read, or null) and ended (ended_at per delegate session with an ended record)",
    ),
  },
  (options) =>
    execute(
      (config) =>
        listBacklogs(config, {
          json: options.json,
          documents: options.documents,
          domain: Option.getOrUndefined(options.domain),
        }),
      false,
    ),
).pipe(
  Command.withDescription(
    "list every domain with a backlog and its coordinator lease; read-only, works from any coordinator machine",
  ),
);

const backlogRenameCommand = Command.make(
  "rename",
  {
    to: argument("new", "new domain name (lowercase letters, digits, . _ -)"),
    domain: optionalStringFlag("domain", "domain to rename (default: this coordinator's label)"),
    json: booleanFlag("json", "print what moved as JSON"),
  },
  (options) =>
    execute((config) =>
      renameDomain(config, {
        to: options.to,
        domain: Option.getOrUndefined(options.domain),
        json: options.json,
      }),
    ),
).pipe(
  Command.withDescription(
    "rename the domain: its backlog, archive, watcher snapshot, ended-delegate records and fleet.domain labels; refused while it has a live delegate, watcher, or source/target harness replacement",
  ),
);

const boundaryDescription =
  "owned and adjacent repos and folders, and where each owned repo is checked out on other machines; only owned ones feed status, watch and sweep";
const boundaryAddCommand = Command.make(
  "add",
  {
    path: argument("path", "repo or folder path"),
    adjacent: booleanFlag(
      "adjacent",
      "the adjacent list: read freely, change only with the user's yes",
    ),
    machine: optionalStringFlag(
      "machine",
      "with --checkout: record the owned path's checkout on this Herdr machine",
    ),
    checkout: optionalStringFlag(
      "checkout",
      "with --machine: the absolute path of the repo's checkout on that machine",
    ),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the Boundary as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const machine = Option.getOrUndefined(options.machine);
        const checkout = Option.getOrUndefined(options.checkout);
        if ((machine === undefined) !== (checkout === undefined))
          return yield* new Refused({ message: "pass --machine and --checkout together" });
        if (machine !== undefined && options.adjacent)
          return yield* new Refused({
            message: "checkouts are recorded only on owned paths; drop --adjacent",
          });
        const domain = yield* answerDomain(Option.getOrUndefined(options.domain));
        const outsideTerminal = !(yield* terminalId);
        if (machine !== undefined && checkout !== undefined)
          return yield* checkoutAdd(config, domain, {
            path: options.path,
            machine,
            checkout,
            json: options.json,
            outsideTerminal,
          });
        return yield* boundaryAdd(config, domain, {
          path: options.path,
          adjacent: options.adjacent,
          json: options.json,
          outsideTerminal,
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "add an existing path (~ expands) to the owned Boundary, or --adjacent; with --machine and --checkout, record an owned path's checkout on another Herdr machine",
  ),
);

// The time to record a backlog change at as the user's edit: only outside every Herdr terminal (the
// Backlog panel). A coordinator's own edits record nothing; it made them.
export const editedAt: Effect.Effect<string | undefined> = Effect.map(terminalId, (self) =>
  self ? undefined : new Date().toISOString(),
);

const boundaryRmCommand = Command.make(
  "rm",
  {
    path: argument("path", "repo or folder path"),
    adjacent: booleanFlag(
      "adjacent",
      "the adjacent list: read freely, change only with the user's yes",
    ),
    machine: optionalStringFlag(
      "machine",
      "remove only the owned path's checkout on this Herdr machine",
    ),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the Boundary as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const machine = Option.getOrUndefined(options.machine);
        if (machine !== undefined && options.adjacent)
          return yield* new Refused({
            message: "checkouts are recorded only on owned paths; drop --adjacent",
          });
        const domain = yield* answerDomain(Option.getOrUndefined(options.domain));
        if (machine !== undefined)
          return yield* checkoutRm(config, domain, {
            path: options.path,
            machine,
            json: options.json,
          });
        const outsideTerminal = !(yield* terminalId);
        return yield* boundaryRm(config, domain, {
          path: options.path,
          adjacent: options.adjacent,
          json: options.json,
          outsideTerminal,
          editedAt: outsideTerminal ? new Date().toISOString() : undefined,
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "remove a path (and its checkouts) from the owned Boundary, or --adjacent; with --machine, remove only that machine's checkout",
  ),
);

const boundaryReplaceCommand = Command.make(
  "replace",
  {
    path: argument("path", "the listed repo or folder path"),
    next: argument("new", "the existing path to list in its place (~ expands)"),
    adjacent: booleanFlag("adjacent", "the path is in the adjacent list"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the Boundary as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(
        Effect.zip(answerDomain(Option.getOrUndefined(options.domain)), editedAt),
        ([domain, at]) =>
          boundaryReplace(config, domain, {
            from: options.path,
            to: options.next,
            adjacent: options.adjacent,
            json: options.json,
            editedAt: at,
          }),
      ),
    ),
).pipe(
  Command.withDescription(
    "list another existing path in place of a Boundary path, keeping its place and an owned path's checkouts; allowed outside a Herdr terminal with --domain, recorded for the watcher's edited event",
  ),
);

const boundaryCommand = Command.make("boundary").pipe(
  Command.withDescription(boundaryDescription),
  Command.withSubcommands([boundaryAddCommand, boundaryRmCommand, boundaryReplaceCommand]),
);

const policyLsCommand = Command.make(
  "ls",
  {
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print policies as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(resolveDomain(Option.getOrUndefined(options.domain)), (domain) =>
        policyLs(config, domain, options.json),
      ),
    ),
).pipe(Command.withDescription("list reusable policies by id and date"));

const policyAddCommand = Command.make(
  "add",
  {
    text: optionalArgument("text", "deprecated: the policy as plain text, on one line; use --md"),
    md: optionalStringFlag("md", "the policy as Markdown"),
    at: optionalStringFlag("at", "date it was set, YYYY-MM-DD (default: today)"),
    wiki: optionalStringFlag(
      "wiki",
      "the domain or shared wiki page that explains it, by name; refused when no such page exists",
    ),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the policy as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = yield* coordinatorDomain(Option.getOrUndefined(options.domain));
        const wiki = Option.getOrUndefined(options.wiki);
        if (wiki !== undefined) yield* citedPage(config, domain, wiki);
        return yield* policyAdd(config, domain, {
          text: Option.getOrUndefined(options.text),
          markdown: Option.getOrUndefined(options.md),
          at: Option.getOrUndefined(options.at),
          wiki,
          json: options.json,
          now: new Date().toISOString(),
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "add a reusable policy (Markdown with --md), optionally citing a wiki page; prints its short id",
  ),
);

const policyRmCommand = Command.make(
  "rm",
  {
    id: argument("id", "policy id, such as p1"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the removed policy as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(
        Effect.zip(answerDomain(Option.getOrUndefined(options.domain)), editedAt),
        ([domain, at]) =>
          policyRm(config, domain, { id: options.id, json: options.json, editedAt: at }),
      ),
    ),
).pipe(
  Command.withDescription(
    "remove a policy by id; allowed outside a Herdr terminal with --domain, recorded for the watcher's edited event",
  ),
);

const policyReplaceCommand = Command.make(
  "replace",
  {
    id: argument("id", "policy id, such as p1"),
    text: optionalArgument(
      "text",
      "deprecated: the replacement policy as plain text, on one line; use --md",
    ),
    md: optionalStringFlag("md", "the replacement policy as Markdown"),
    at: optionalStringFlag("at", "date it was replaced, YYYY-MM-DD (default: today)"),
    wiki: optionalStringFlag(
      "wiki",
      "cite this domain or shared wiki page instead (default: keep its citation); refused when no such page exists",
    ),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the replacement policy as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = yield* answerDomain(Option.getOrUndefined(options.domain));
        const wiki = Option.getOrUndefined(options.wiki);
        if (wiki !== undefined) yield* citedPage(config, domain, wiki);
        return yield* policyReplace(config, domain, {
          editedAt: yield* editedAt,
          id: options.id,
          text: Option.getOrUndefined(options.text),
          markdown: Option.getOrUndefined(options.md),
          at: Option.getOrUndefined(options.at),
          wiki,
          json: options.json,
          now: new Date().toISOString(),
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "replace a policy (Markdown with --md) and its date while keeping its id, optionally citing another wiki page; allowed outside a Herdr terminal with --domain, recorded for the watcher's edited event",
  ),
);

const policyCommand = Command.make("policy").pipe(
  Command.withDescription("reusable policies, in the user's words"),
  Command.withSubcommands([
    policyAddCommand,
    policyLsCommand,
    policyRmCommand,
    policyReplaceCommand,
  ]),
);

const focusCommand = Command.make(
  "focus",
  {
    text: optionalArgument(
      "text",
      "deprecated: one plain-text line on what the domain is doing now; use --md",
    ),
    md: optionalStringFlag("md", "one line of inline Markdown on what the domain is doing now"),
    clear: booleanFlag("clear", "clear the focus line"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the focus as JSON"),
  },
  (options) => {
    const text = Option.getOrUndefined(options.text);
    const markdown = Option.getOrUndefined(options.md);
    if ([text !== undefined, markdown !== undefined, options.clear].filter(Boolean).length !== 1) {
      return refuse("refused: pass exactly one of --md, <text> or --clear");
    }
    return execute((config) =>
      Effect.flatMap(
        Effect.zip(answerDomain(Option.getOrUndefined(options.domain)), editedAt),
        ([domain, at]) =>
          focusSet(config, domain, {
            focus: text ?? null,
            markdown,
            json: options.json,
            editedAt: at,
          }).pipe(
            // The coordinator's tab follows its focus; a missing tab or window leaves the focus set.
            Effect.tap(() =>
              renameCoordinatorTab(domain, markdown ?? text ?? null).pipe(Effect.ignore),
            ),
          ),
      ),
    );
  },
).pipe(
  Command.withDescription(
    "set the domain's focus line, or clear it with --clear; allowed outside a Herdr terminal with --domain, recorded for the watcher's edited event",
  ),
);

export const backlogCommand = Command.make("backlog").pipe(
  Command.withDescription(
    "read and edit the domain's structured backlog (the CLI is its only writer)",
  ),
  Command.withSubcommands([
    backlogShowCommand,
    backlogListCommand,
    backlogRenameCommand,
    boundaryCommand,
    policyCommand,
    focusCommand,
  ]),
);
