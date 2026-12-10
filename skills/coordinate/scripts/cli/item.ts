import { Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import {
  findingAsk,
  itemAdd,
  itemClose,
  itemEdit,
  itemStart,
  itemUpdate,
  readDocument,
} from "../lib/backlog-doc.ts";
import {
  hasMatchingOpenAsk,
  openAskQuestions,
  ITEM_STATUSES,
  type ItemStatus,
} from "../lib/backlog-store/schema.ts";
import { recordKindFromId, type ItemUpdate } from "../lib/backlog-store/ops.ts";
import { checkRecordKind, itemUpdateDomain } from "../lib/item-update-rule.ts";
import {
  ANSWER_VIAS,
  answerDomain,
  answerRoute,
  callerRole,
  coordinatorDomain,
  Refused,
  resolveDomain,
} from "../lib/fleet.ts";
import { attachDelegate, detachDelegate } from "../lib/attach.ts";
import { CliExit, Stdin } from "../lib/cli-runtime.ts";
import { updateWaitingIndicatorBestEffort } from "../lib/waiting-indicator.ts";
import { runQuestionHook } from "../question-tool-hook.ts";
import {
  argument,
  booleanFlag,
  choiceFlag,
  execute,
  optionalArgument,
  optionalChoiceFlag,
  optionalStringFlag,
  refuse,
  repeatedStringFlag,
  stringFlag,
} from "./common.ts";
import { editedAt, showRecord } from "./backlog.ts";

export const recordShowCommand = (kind: "item" | "finding") =>
  Command.make(
    "show",
    {
      id: argument("id", `${kind} id`),
      domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
      json: booleanFlag("json", "print JSON instead of Markdown"),
    },
    (options) =>
      execute((config) =>
        Effect.gen(function* () {
          yield* checkRecordKind(options.id, kind, "show");
          const domain = yield* resolveDomain(Option.getOrUndefined(options.domain));
          return yield* showRecord(config, domain, options.id, options.json);
        }),
      ),
  ).pipe(Command.withDescription(`render one ${kind} by id, including closed records`));

const itemAddCommand = Command.make(
  "add",
  {
    title: argument("title", "one-line title"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    touch: repeatedStringFlag("touch", "record a repo the item touches (repeatable)"),
    due: optionalStringFlag("due", "due date, YYYY-MM-DD"),
    pr: repeatedStringFlag(
      "pr",
      "link a pull request, host/owner/repo#number, and subscribe to it (repeatable)",
    ),
    json: booleanFlag("json", "print the new item as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(coordinatorDomain(Option.getOrUndefined(options.domain)), (domain) =>
        itemAdd(config, domain, {
          title: options.title,
          touch: options.touch,
          due: Option.getOrUndefined(options.due),
          prs: options.pr,
          json: options.json,
          now: new Date().toISOString(),
        }),
      ),
    ),
).pipe(Command.withDescription("add an open item; prints its short id (i1, i2, ...)"));

const itemUpdateCommand = Command.make(
  "update",
  {
    id: argument("id", "item id, such as i3"),
    status: optionalChoiceFlag("status", ITEM_STATUSES, "set the status"),
    outcome: optionalStringFlag(
      "outcome",
      "deprecated: one plain-text line on how it ended; use --outcome-md",
    ),
    outcomeMd: optionalStringFlag(
      "outcome-md",
      "how it ended, as Markdown (with --status done or dismissed)",
    ),
    decided: repeatedStringFlag(
      "decided",
      "deprecated: append a plain-text decision; use --decided-md (repeatable)",
    ),
    decidedMd: repeatedStringFlag(
      "decided-md",
      "append a decision as Markdown, dated today (repeatable; after any --decided)",
    ),
    touch: repeatedStringFlag("touch", "record a repo the item touches (repeatable)"),
    untouch: repeatedStringFlag("untouch", "remove a touched repo (repeatable)"),
    blockedBy: repeatedStringFlag(
      "blocked-by",
      "record an item this one waits on: <id> in this backlog or <domain>:<id> in another (repeatable)",
    ),
    unblock: repeatedStringFlag("unblock", "remove a recorded blocker ref (repeatable)"),
    pr: repeatedStringFlag(
      "pr",
      "link a pull request, host/owner/repo#number, and subscribe to it while the item is open (repeatable)",
    ),
    removePr: repeatedStringFlag(
      "remove-pr",
      "unlink a pull request; its subscription goes unless another open item or a manual subscribe keeps it (repeatable)",
    ),
    due: optionalStringFlag("due", "due date, YYYY-MM-DD"),
    noDue: booleanFlag("no-due", "clear the due date").pipe(Flag.withoutNegation),
    ask: optionalStringFlag("ask", "deprecated: a plain-text question; use --ask-md"),
    askMd: optionalStringFlag(
      "ask-md",
      "attach a question for the user as one line of inline Markdown, replacing any ask",
    ),
    context: optionalStringFlag("context", "deprecated: plain-text context; use --context-md"),
    contextMd: optionalStringFlag(
      "context-md",
      "why the ask is asked, as Markdown (with --ask-md)",
    ),
    option: repeatedStringFlag(
      "option",
      "deprecated: an answer choice, optionally '<label> :: <detail>' in plain text; use --option-md (repeatable)",
    ),
    optionMd: repeatedStringFlag(
      "option-md",
      "an answer choice, a plain one-line label optionally followed by ' :: <Markdown detail>' (with --ask-md, repeatable)",
    ),
    rec: optionalStringFlag(
      "rec",
      "the recommended option label, one of the options (with --ask-md)",
    ),
    why: optionalStringFlag("why", "deprecated: a plain-text reason; use --why-md"),
    whyMd: optionalStringFlag("why-md", "why the recommended option, as Markdown (with --rec)"),
    note: optionalStringFlag("note", "deprecated: a plain-text answer note; use --note-md"),
    noteMd: optionalStringFlag("note-md", "a note attached to the answer, as Markdown"),
    answer: optionalStringFlag(
      "answer",
      "the user's answer, an option label, clears the ask; Discuss or Discuss: <note> keeps it open for conversation",
    ),
    answerMd: optionalStringFlag(
      "answer-md",
      "the user's free-text answer as one line of inline Markdown (not an option label), clears the ask",
    ),
    expectedAsk: optionalStringFlag(
      "expected-ask",
      "JSON snapshot of the full ask displayed when the answer was composed; refuses if it has changed",
    ),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the updated item as JSON"),
  },
  (options) => {
    const status = Option.getOrUndefined(options.status) as ItemStatus | undefined;
    const domainFlag = Option.getOrUndefined(options.domain);
    const update: ItemUpdate = {
      id: options.id,
      status,
      outcome: Option.getOrUndefined(options.outcome),
      outcomeMarkdown: Option.getOrUndefined(options.outcomeMd),
      decided: [...options.decided],
      decidedMarkdown: [...options.decidedMd],
      touch: [...options.touch],
      untouch: [...options.untouch],
      blockedBy: [...options.blockedBy],
      unblock: [...options.unblock],
      pr: [...options.pr],
      removePr: [...options.removePr],
      due: options.noDue ? null : Option.getOrUndefined(options.due),
      ask: Option.getOrUndefined(options.ask),
      askMarkdown: Option.getOrUndefined(options.askMd),
      context: Option.getOrUndefined(options.context),
      contextMarkdown: Option.getOrUndefined(options.contextMd),
      options: [...options.option],
      optionsMarkdown: [...options.optionMd],
      rec: Option.getOrUndefined(options.rec),
      why: Option.getOrUndefined(options.why),
      whyMarkdown: Option.getOrUndefined(options.whyMd),
      answer: Option.getOrUndefined(options.answer),
      answerMarkdown: Option.getOrUndefined(options.answerMd),
      expectedAsk: Option.getOrUndefined(options.expectedAsk),
      note: Option.getOrUndefined(options.note),
      noteMarkdown: Option.getOrUndefined(options.noteMd),
      now: new Date().toISOString(),
    };
    return execute((config) =>
      Effect.flatMap(itemUpdateDomain(domainFlag, update), (domain) =>
        Effect.tap(itemUpdate(config, domain, { ...update, json: options.json }), () =>
          updateWaitingIndicatorBestEffort(config, domain),
        ),
      ),
    );
  },
).pipe(
  Command.withDescription(
    "change an item's status, decisions, touched repos, blockers, due date or ask; Discuss keeps an ask open for conversation; waiting-user needs an ask or a decision, delegated needs a delegate; --status open, building, in-review or parked alone is allowed outside a Herdr terminal with --domain",
  ),
);

export const askCommand = Command.make(
  "ask",
  {
    kind: optionalChoiceFlag(
      "kind",
      ["item", "finding"] as const,
      "record type (default: inferred from id)",
    ),
    id: argument("id", "item or finding id, such as i3 or f2"),
    question: stringFlag("question", "the question as one line of Markdown"),
    contextMd: optionalStringFlag("context-md", "why the ask is asked, as Markdown"),
    optionMd: repeatedStringFlag(
      "option-md",
      "an answer choice, a plain one-line label optionally followed by ' :: <Markdown detail>' (repeatable)",
    ),
    rec: optionalStringFlag("rec", "the recommended option label, one of the options"),
    whyMd: optionalStringFlag("why-md", "why the recommended option, as Markdown (with --rec)"),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const kind = recordKindFromId(options.id);
        if (kind === undefined)
          return yield* new Refused({
            message: `expected an item (i) or finding (f) id, got ${options.id}`,
          });
        const explicitKind = Option.getOrUndefined(options.kind);
        if (explicitKind !== undefined && explicitKind !== kind)
          return yield* new Refused({
            message: `--kind ${explicitKind} contradicts ${options.id} (${kind} id)`,
          });
        const domain = yield* answerDomain(Option.getOrUndefined(options.domain));
        return yield* (kind === "item" ? itemUpdate : findingAsk)(config, domain, {
          id: options.id,
          status: kind === "item" ? "waiting-user" : undefined,
          outcome: undefined,
          decided: [],
          touch: [],
          untouch: [],
          due: undefined,
          ask: undefined,
          context: undefined,
          contextMarkdown: Option.getOrUndefined(options.contextMd),
          options: [],
          rec: Option.getOrUndefined(options.rec),
          why: undefined,
          whyMarkdown: Option.getOrUndefined(options.whyMd),
          answer: undefined,
          note: undefined,
          now: new Date().toISOString(),
          json: false,
          askMarkdown: options.question,
          appendAsk: true,
          prompt: true,
          optionsMarkdown: [...options.optionMd],
          blockedBy: [],
          unblock: [],
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "record an ask on an item or finding and print its question-tool prompt; items become waiting-user; repeat for several asks",
  ),
);

export const askCheckCommand = Command.make(
  "ask-check",
  {
    question: repeatedStringFlag(
      "question",
      "a question from the tool prompt, repeat for each question",
    ),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
  },
  (options) =>
    execute(
      (config) =>
        Effect.flatMap(callerRole(), (caller) => {
          if (caller.kind === "other") return Effect.succeed(["not a coordinator; check skipped"]);
          if (options.question.length === 0)
            return Effect.fail(new Refused({ message: "pass at least one --question" }));
          const domain = Option.getOrUndefined(options.domain) ?? caller.domain;
          return Effect.flatMap(readDocument(config, domain), ({ backlog }) => {
            const missing = options.question.filter(
              (question) => !hasMatchingOpenAsk(backlog, question),
            );
            return missing.length === 0
              ? Effect.succeed(["all questions match open backlog asks"])
              : Effect.fail(
                  new Refused({
                    message: `no open ask matches ${missing.map((question) => `“${question}”`).join(", ")} in ${domain}; ask with an open ask's exact question (more text may follow it), or record it first with coordinate ask <id> --question ...${
                      openAskQuestions(backlog).length === 0
                        ? "; there are no open asks"
                        : `; open asks: ${openAskQuestions(backlog)
                            .map((asked) => `“${asked}”`)
                            .join(", ")}`
                    }`,
                  }),
                );
          });
        }),
      false,
    ),
).pipe(
  Command.withDescription(
    "check that each question has a matching open ask; used by question-tool hooks",
  ),
);

// Exit 2 blocks the tool call: Claude Code reads exit 1 from a hook as a non-blocking error.
export const hookCommand = Command.make(
  "hook",
  { type: choiceFlag("type", ["question"], "which hook: question checks AskUserQuestion") },
  () =>
    Effect.gen(function* () {
      const stdin = yield* Stdin;
      const code = yield* runQuestionHook(yield* stdin);
      if (code !== 0) return yield* new CliExit({ code });
    }),
).pipe(
  Command.withDescription(
    "run a harness hook on its stdin payload; question blocks (exit 2) an AskUserQuestion with no matching open ask",
  ),
);

const itemAnswerCommand = Command.make(
  "answer",
  {
    id: argument("id", "item id, such as i3"),
    askId: optionalStringFlag("ask-id", "the specific open ask id, such as a3"),
    answer: optionalArgument(
      "answer",
      "the user's answer as an option label, Discuss or Discuss: <note> (put -- before the arguments if it starts with -)",
    ),
    md: optionalStringFlag(
      "md",
      "the user's free-text answer as one line of inline Markdown, instead of <answer>",
    ),
    via: optionalChoiceFlag("via", ANSWER_VIAS, "chat skips the watcher echo; panel keeps it"),
    expectedAsk: optionalStringFlag(
      "expected-ask",
      "JSON snapshot of the full ask displayed when the answer was composed; refuses if it has changed",
    ),
    note: optionalStringFlag("note", "deprecated: a plain-text answer note; use --note-md"),
    noteMd: optionalStringFlag("note-md", "a note attached to the answer, as Markdown"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the updated item as JSON"),
  },
  (options) => {
    if (Option.isSome(options.answer) === Option.isSome(options.md)) {
      return refuse("refused: pass exactly one of <answer> or --md");
    }
    return execute(
      (config) =>
        Effect.flatMap(
          Effect.andThen(
            checkRecordKind(options.id, "item", "answer"),
            answerRoute(Option.getOrUndefined(options.domain), Option.getOrUndefined(options.via)),
          ),
          ({ domain, relayed }) =>
            Effect.tap(
              itemUpdate(config, domain, {
                id: options.id,
                askId: Option.getOrUndefined(options.askId),
                status: undefined,
                outcome: undefined,
                decided: [],
                touch: [],
                untouch: [],
                due: undefined,
                ask: undefined,
                context: undefined,
                options: [],
                rec: undefined,
                why: undefined,
                answer: Option.getOrUndefined(options.answer),
                answerMarkdown: Option.getOrUndefined(options.md),
                expectedAsk: Option.getOrUndefined(options.expectedAsk),
                answerSource: "user",
                relayed,
                note: Option.getOrUndefined(options.note),
                noteMarkdown: Option.getOrUndefined(options.noteMd),
                json: options.json,
                now: new Date().toISOString(),
              }),
              () => updateWaitingIndicatorBestEffort(config, domain),
            ),
        ),
      false,
    );
  },
).pipe(
  Command.withDescription(
    "record the user's answer (an option label, or free-text inline Markdown with --md) or Discuss request for an item's ask, as item update --answer and --answer-md do; this, item close and backlog boundary add/rm are allowed outside a Herdr terminal with --domain",
  ),
);

const itemCloseCommand = Command.make(
  "close",
  {
    id: argument("id", "item id, such as i3"),
    outcome: stringFlag(
      "outcome",
      "deprecated: one plain-text line on how it ended; use --outcome-md",
    ).pipe(Flag.withDefault("")),
    outcomeMd: optionalStringFlag("outcome-md", "how it ended, as Markdown (required)"),
    dismissed: booleanFlag("dismissed", "close as dismissed instead of done"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the closed item as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(
        Effect.andThen(
          checkRecordKind(options.id, "item", "close"),
          answerDomain(Option.getOrUndefined(options.domain)),
        ),
        (domain) =>
          Effect.tap(
            itemClose(config, domain, {
              id: options.id,
              outcome: options.outcome,
              outcomeMarkdown: Option.getOrUndefined(options.outcomeMd),
              dismissed: options.dismissed,
              json: options.json,
              now: new Date().toISOString(),
            }),
            () => updateWaitingIndicatorBestEffort(config, domain),
          ),
      ),
    ),
).pipe(
  Command.withDescription(
    "close an item as done (or dismissed) with an outcome; allowed outside a Herdr terminal with --domain, as item answer is",
  ),
);

const itemStartCommand = Command.make(
  "start",
  {
    id: argument("id", "item id, such as i3"),
    noteMd: optionalStringFlag(
      "note-md",
      "the user's note given with Start, as Markdown: kept on the request and recorded as a decision",
    ),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the item as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(
        Effect.andThen(
          checkRecordKind(options.id, "item", "start"),
          answerDomain(Option.getOrUndefined(options.domain)),
        ),
        (domain) =>
          itemStart(config, domain, {
            id: options.id,
            noteMarkdown: Option.getOrUndefined(options.noteMd),
            json: options.json,
            now: new Date().toISOString(),
          }),
      ),
    ),
).pipe(
  Command.withDescription(
    "record the user's request that the coordinator start an item now, which the watcher delivers as a start event; a non-empty --note-md is stored on the request and as a decision in the same write and rides on the event; refused for a done, dismissed or delegated item, and a pending request is kept (one with a note is refused); allowed outside a Herdr terminal with --domain, as item answer is",
  ),
);

const itemEditCommand = Command.make(
  "edit",
  {
    id: argument("id", "item id, such as i3"),
    title: optionalStringFlag("title", "the new title, one plain-text line"),
    outcomeMd: optionalStringFlag("outcome-md", "a closed item's new outcome, as Markdown"),
    decision: optionalStringFlag(
      "decision",
      "the decision to change, by its key (<index>:<fingerprint>; an unknown key is refused with the item's current keys)",
    ),
    md: optionalStringFlag("md", "with --decision: the decision's new text, as Markdown"),
    remove: booleanFlag("remove", "with --decision: delete the decision"),
    domain: optionalStringFlag(
      "domain",
      "domain (default: this coordinator's label; required outside a terminal)",
    ),
    json: booleanFlag("json", "print the item as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        yield* checkRecordKind(options.id, "item", "edit");
        const title = Option.getOrUndefined(options.title);
        const outcome = Option.getOrUndefined(options.outcomeMd);
        const key = Option.getOrUndefined(options.decision);
        const md = Option.getOrUndefined(options.md);
        const picked = [title, outcome, key].filter((value) => value !== undefined).length;
        if (picked !== 1)
          return yield* new Refused({
            message: "pass exactly one of --title, --outcome-md or --decision",
          });
        if (
          key === undefined
            ? md !== undefined || options.remove
            : (md === undefined) === !options.remove
        )
          return yield* new Refused({
            message: "--decision takes exactly one of --md or --remove, and they need --decision",
          });
        const domain = yield* answerDomain(Option.getOrUndefined(options.domain));
        return yield* itemEdit(config, domain, {
          id: options.id,
          edit:
            key !== undefined
              ? { field: "decision", key, markdown: options.remove ? null : (md ?? "") }
              : title !== undefined
                ? { field: "title", value: title }
                : { field: "outcome", value: outcome ?? "" },
          json: options.json,
          editedAt: yield* editedAt,
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "edit an item's title, a closed item's outcome, or one coordinator decision (by key), or delete that decision; answers and discussion requests stay as recorded; allowed outside a Herdr terminal with --domain, recorded for the watcher's edited event",
  ),
);

const delegateArgumentDescription =
  "delegate name or Herdr terminal address (detach also takes a session id)";
const itemAttachCommand = Command.make(
  "attach",
  {
    id: argument("id", "item id, such as i3"),
    target: argument("delegate", delegateArgumentDescription),
    session: optionalStringFlag(
      "session",
      "the agent's session id, when Herdr sees none (Claude Code shows it in /status)",
    ),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the updated item as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.andThen(
        checkRecordKind(options.id, "item", "attach"),
        attachDelegate(config, {
          id: options.id,
          target: options.target,
          domain: Option.getOrUndefined(options.domain),
          json: options.json,
          session: Option.getOrUndefined(options.session),
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "file an already-running agent session under an item, as delegate --item would; labels a hand-started one so status, watch, end and resume track it",
  ),
);

const itemDetachCommand = Command.make(
  "detach",
  {
    id: argument("id", "item id, such as i3"),
    target: argument("delegate", delegateArgumentDescription),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    json: booleanFlag("json", "print the updated item as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.andThen(
        checkRecordKind(options.id, "item", "detach"),
        detachDelegate(config, {
          id: options.id,
          target: options.target,
          domain: Option.getOrUndefined(options.domain),
          json: options.json,
          session: undefined,
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "remove a delegate from an item; an item left with no delegates goes back to open",
  ),
);

export const itemCommand = Command.make("item").pipe(
  Command.withDescription("add, update and close backlog items"),
  Command.withSubcommands([
    itemAddCommand,
    recordShowCommand("item"),
    itemUpdateCommand,
    itemAnswerCommand,
    itemCloseCommand,
    itemStartCommand,
    itemEditCommand,
    itemAttachCommand,
    itemDetachCommand,
  ]),
);
