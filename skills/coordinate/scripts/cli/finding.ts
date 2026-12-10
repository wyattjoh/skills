import { Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import {
  findingAdd,
  findingAnswer,
  findingClose,
  findingEdit,
  findingPromote,
} from "../lib/backlog-doc.ts";
import { FINDING_DETAIL_SHAPE } from "../lib/backlog-store/schema.ts";
import { checkRecordKind } from "../lib/item-update-rule.ts";
import { ANSWER_VIAS, answerDomain, answerRoute, domainOfCaller, Refused } from "../lib/fleet.ts";
import {
  argument,
  booleanFlag,
  choiceFlag,
  execute,
  optionalChoiceFlag,
  optionalStringFlag,
  stringFlag,
} from "./common.ts";
import { editedAt } from "./backlog.ts";
import { recordShowCommand } from "./item.ts";

const findingAddCommand = Command.make(
  "add",
  {
    title: argument("title", "one-line title"),
    kind: choiceFlag("kind", ["issue", "opportunity"], "what was noticed"),
    detail: optionalStringFlag("detail", "deprecated: plain-text detail; use --detail-md"),
    detailMd: optionalStringFlag(
      "detail-md",
      "the detail (required, or --detail): Markdown with all four sections **What**, **Where**, **Why it matters** and **Suggested fix**; a detail missing one is refused",
    ),
    detailFile: optionalStringFlag(
      "detail-file",
      "path to Markdown detail (recommended for multiline text)",
    ),
    path: optionalStringFlag("path", "file or folder it concerns"),
    from: optionalStringFlag("from", "item it was noticed while working on, such as i3"),
    source: optionalStringFlag("source", "where it came from, such as retro:fix-a"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this terminal's fleet.domain label, coordinator or delegate)",
    ),
    json: booleanFlag("json", "print the new finding as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const file = Option.getOrUndefined(options.detailFile);
        const markdown = Option.getOrUndefined(options.detailMd);
        if (file !== undefined && markdown !== undefined)
          return yield* new Refused({
            message: "--detail-file and --detail-md cannot be combined",
          });
        const detailMarkdown =
          file === undefined
            ? markdown
            : yield* Effect.tryPromise({
                try: () => Bun.file(file).text(),
                catch: () => new Refused({ message: `cannot read detail file: ${file}` }),
              });
        const domain = yield* domainOfCaller(Option.getOrUndefined(options.domain));
        return yield* findingAdd(config, domain, {
          kind: options.kind as "issue" | "opportunity",
          title: options.title,
          detail: Option.getOrUndefined(options.detail),
          detailMarkdown,
          path: Option.getOrUndefined(options.path),
          from: Option.getOrUndefined(options.from),
          source: Option.getOrUndefined(options.source),
          json: options.json,
          now: new Date().toISOString(),
        });
      }),
    ),
).pipe(
  Command.withDescription(
    `add an open finding; delegates may run this. Prints its short id (f1, f2, ... ). Refused without a detail: --detail-md or --detail-file with ${FINDING_DETAIL_SHAPE}. A --detail-md or --detail-file lacking one of the four sections is refused; the deprecated plain-text --detail is not checked`,
  ),
);

const findingCloseCommand = Command.make(
  "close",
  {
    id: argument("id", "finding id, such as f2"),
    outcome: stringFlag(
      "outcome",
      "deprecated: one plain-text line on what was done; use --outcome-md",
    ).pipe(Flag.withDefault("")),
    outcomeMd: optionalStringFlag("outcome-md", "what was done, as Markdown (required)"),
    dismissed: booleanFlag("dismissed", "close as dismissed instead of acted"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the closed finding as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(
        Effect.andThen(
          checkRecordKind(options.id, "finding", "close"),
          answerDomain(Option.getOrUndefined(options.domain)),
        ),
        (domain) =>
          findingClose(config, domain, {
            id: options.id,
            outcome: options.outcome,
            outcomeMarkdown: Option.getOrUndefined(options.outcomeMd),
            dismissed: options.dismissed,
            json: options.json,
            now: new Date().toISOString(),
          }),
      ),
    ),
).pipe(
  Command.withDescription(
    "close a finding as acted (or dismissed) with an outcome; allowed outside a Herdr terminal with --domain, as item close is",
  ),
);

const findingPromoteCommand = Command.make(
  "promote",
  {
    id: argument("id", "finding id, such as f2"),
    title: optionalStringFlag("title", "the new item's title (default: the finding's title)"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the new item and the closed finding as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(
        Effect.andThen(
          checkRecordKind(options.id, "finding", "promote"),
          answerDomain(Option.getOrUndefined(options.domain)),
        ),
        (domain) =>
          findingPromote(config, domain, {
            id: options.id,
            title: Option.getOrUndefined(options.title),
            json: options.json,
            now: new Date().toISOString(),
          }),
      ),
    ),
).pipe(
  Command.withDescription(
    'turn an open finding into an open item in the same domain and close it as acted with the outcome "promoted to <item id>"; allowed outside a Herdr terminal with --domain',
  ),
);

const findingAnswerCommand = Command.make(
  "answer",
  {
    id: argument("id", "finding id, such as f2"),
    askId: stringFlag("ask-id", "the open ask id, such as a3"),
    expectedAsk: optionalStringFlag(
      "expected-ask",
      "JSON snapshot of the full ask displayed when the answer was composed; refuses if it has changed",
    ),
    answer: stringFlag("answer", "the one-line answer"),
    via: optionalChoiceFlag("via", ANSWER_VIAS, "chat skips the watcher echo; panel keeps it"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the updated finding as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(
        Effect.andThen(
          checkRecordKind(options.id, "finding", "answer"),
          answerRoute(Option.getOrUndefined(options.domain), Option.getOrUndefined(options.via)),
        ),
        ({ domain, relayed }) =>
          findingAnswer(config, domain, {
            id: options.id,
            askId: options.askId,
            expectedAsk: Option.getOrUndefined(options.expectedAsk),
            answer: options.answer,
            relayed,
            now: new Date().toISOString(),
            json: options.json,
          }),
      ),
    ),
).pipe(Command.withDescription("answer one open finding ask by its ask id"));

const findingEditCommand = Command.make(
  "edit",
  {
    id: argument("id", "finding id, such as f2"),
    title: optionalStringFlag("title", "the new title, one plain-text line"),
    detailMd: optionalStringFlag("detail-md", "the new detail, as Markdown"),
    outcomeMd: optionalStringFlag("outcome-md", "a closed finding's new outcome, as Markdown"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the finding as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        yield* checkRecordKind(options.id, "finding", "edit");
        const fields = [
          ["title", Option.getOrUndefined(options.title)],
          ["detail", Option.getOrUndefined(options.detailMd)],
          ["outcome", Option.getOrUndefined(options.outcomeMd)],
        ] as const;
        const given = fields.filter(([, value]) => value !== undefined);
        const [picked] = given;
        if (given.length !== 1 || picked === undefined)
          return yield* new Refused({
            message: "pass exactly one of --title, --detail-md or --outcome-md",
          });
        const domain = yield* answerDomain(Option.getOrUndefined(options.domain));
        return yield* findingEdit(config, domain, {
          id: options.id,
          field: picked[0],
          value: picked[1] ?? "",
          json: options.json,
          editedAt: yield* editedAt,
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "edit a finding's title, detail, or a closed finding's outcome; allowed outside a Herdr terminal with --domain, recorded for the watcher's edited event",
  ),
);

export const findingCommand = Command.make("finding").pipe(
  Command.withDescription(
    "record, promote and close issues and opportunities noticed outside an item's scope",
  ),
  Command.withSubcommands([
    findingAddCommand,
    recordShowCommand("finding"),
    findingCloseCommand,
    findingAnswerCommand,
    findingPromoteCommand,
    findingEditCommand,
  ]),
);
