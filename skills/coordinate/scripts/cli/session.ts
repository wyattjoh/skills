import { Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { itemUpdate, readDocument } from "../lib/backlog-doc.ts";
import { type ItemStatus, RETRO_REASONS, type RetroReason } from "../lib/backlog-store/schema.ts";
import { filedUnder, retroOf } from "../lib/backlog-store/ops.ts";
import { answerDialog, answerDialogHerdr } from "../lib/answer-dialog.ts";
import {
  checkDomainName,
  coordinatorDomain,
  domainOfCaller,
  Refused,
  resolveDomain,
} from "../lib/fleet.ts";
import type { DelegateFirstMessage, Harness } from "../lib/harness.ts";
import { watcherBanner } from "../lib/banner.ts";
import { acknowledgeHandoff, resumeWatcher, takeover } from "../lib/coordinator-owner.ts";
import {
  delegate,
  endDelegate,
  listIdle,
  NEXT_STATUSES,
  notifyCoordinator,
  resumeDelegate,
  sendTo,
  spawn,
  spawnOutput,
  start,
  stopCoordinator,
} from "../lib/lifecycle.ts";
import { environment, terminalId } from "../lib/cli-runtime.ts";
import { localMachine } from "../lib/delegate-capacity.ts";
import { inspectPlacement, placementLines } from "../lib/placement.ts";
import { domainStatus, domainStatusJson } from "../lib/status.ts";
import { fetchRemoteBranch } from "../lib/remote-fetch.ts";
import { verifyDelegate } from "../lib/sessions.ts";
import { pathWrapper } from "../lib/path-wrapper.ts";
import { preflightStart } from "../lib/preflight.ts";
import {
  LinesWithExit,
  SKILL_DIR,
  argument,
  booleanFlag,
  execute,
  optionalArgument,
  optionalBooleanFlag,
  optionalChoiceFlag,
  optionalStringFlag,
  refuse,
  repeatedStringFlag,
  stringFlag,
} from "./common.ts";

export const startCommand = Command.make(
  "start",
  { domain: argument("domain", "domain name, also the backlog's file name") },
  ({ domain }) =>
    execute((config) =>
      Effect.gen(function* () {
        yield* preflightStart(config, domain, yield* environment);
        const lines = [...(yield* start(config, domain))];
        lines.push("", ...(yield* domainStatus(config, domain, false, Date.now())));
        lines.push(
          "",
          "sweep:",
          "run coordinate sweep report for the full worktree and branch review",
        );
        lines.push("", ...(yield* listIdle(config, domain, Date.now())));
        lines.push(...(yield* pathWrapper(SKILL_DIR)));
        return lines;
      }),
    ),
).pipe(
  Command.withDescription(
    "take the domain's lease, label this terminal as coordinator, and arm its watcher; refuse another live coordinator or lease holder",
  ),
);

export const takeoverCommand = Command.make(
  "takeover",
  { domain: argument("domain", "domain to take over from its one live incumbent") },
  ({ domain }) =>
    execute(
      (config) =>
        Effect.gen(function* () {
          yield* preflightStart(config, domain, yield* environment);
          return yield* takeover(config, domain, yield* terminalId);
        }),
      false,
    ),
).pipe(
  Command.withDescription(
    "request an acknowledged coordinator handoff to this terminal on the same Herdr core",
  ),
);

export const handoffAckCommand = Command.make(
  "handoff-ack",
  {
    domain: argument("domain", "domain being handed off"),
    token: argument("token", "request ID received from coordinate takeover"),
    report: stringFlag(
      "report",
      "Backlog record IDs, delegate state and next steps for the successor",
    ),
  },
  ({ domain, token, report: handoffReport }) =>
    execute(
      (config) =>
        Effect.flatMap(terminalId, (self) =>
          acknowledgeHandoff(config, domain, token, handoffReport, self),
        ),
      false,
    ),
).pipe(
  Command.withDescription(
    "acknowledge a specific takeover from the incumbent terminal after filing open work",
  ),
);

export const stopCommand = Command.make("stop", {}, () =>
  execute((config) => stopCoordinator(config), false),
).pipe(
  Command.withDescription(
    "stop this coordinator's watcher, cancel queued launches, reset orphaned active items, release its lease, and leave delegates running",
  ),
);

const placementRequirementsFlag = () =>
  repeatedStringFlag("require", "require os:darwin, os:linux, or tool:<executable> (repeatable)");

export const placementCommand = Command.make(
  "placement",
  {
    domain: optionalStringFlag("domain", "domain (default: this terminal's label)"),
    require: placementRequirementsFlag(),
  },
  (options) =>
    execute(
      (config) =>
        Effect.gen(function* () {
          const domain = yield* domainOfCaller(Option.getOrUndefined(options.domain));
          yield* checkDomainName(domain);
          const core = yield* localMachine();
          const placement = yield* inspectPlacement(config, domain, core, options.require);
          return placementLines(domain, placement);
        }),
      false,
    ),
).pipe(
  Command.withDescription(
    "show live scores and eligibility for the domain's enabled machines without launching",
  ),
);

export const delegateCommand = Command.make(
  "delegate",
  {
    name: argument("name", "terminal and session name (a-z 0-9 - _), also the worktree folder"),
    task: stringFlag("task", "a few words; the tab label"),
    repo: optionalStringFlag(
      "repo",
      "repository: creates <repo>/.claude/worktrees/<name> on <branch_prefix><name>",
    ),
    worktree: optionalStringFlag(
      "worktree",
      "existing linked Git worktree to use without creating a branch",
    ),
    cwd: optionalStringFlag("cwd", "folder for work with no repo (no worktree is made)"),
    seedCommit: repeatedStringFlag(
      "seed-commit",
      "make a local commit available to a remote delegate (with --repo; repeatable)",
    ),
    base: optionalStringFlag(
      "base",
      "base for the new branch (default: local default branch, origin default, main, or master)",
    ),
    harness: optionalChoiceFlag(
      "harness",
      ["pi", "claude"],
      "agent harness (omitted only when policy has an enabled default)",
    ),
    model: optionalStringFlag("model", "model (pi: provider/id; claude: opus, sonnet, ... )"),
    role: optionalStringFlag(
      "role",
      "delegate model role, such as implementer, reviewer, researcher or retro",
    ),
    effort: optionalStringFlag("effort", "claude --effort, or pi --thinking"),
    brief: optionalStringFlag(
      "brief",
      "brief to copy to <worktree>/.scratch/BRIEF.md, or <cwd>/.scratch/<name>/BRIEF.md (with --skill: its boundary, stop points and report)",
    ),
    skill: optionalStringFlag(
      "skill",
      "start with any skill installed for the harness (implement, implement-spec, retro, pr-review, ...); the harness itself reports a missing one; --brief may accompany it",
    ),
    args: stringFlag("args", "arguments after the skill prefix").pipe(Flag.withDefault("")),
    noSpace: booleanFlag(
      "no-space",
      "open a tab in the coordinator's space instead of a new space",
    ).pipe(Flag.withoutNegation),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    overBudget: booleanFlag(
      "over-budget",
      "start even when this machine's per-machine delegate budget is reached",
    ),
    trustSetup: booleanFlag(
      "trust-setup",
      "with --repo: run the worktree's setup commands even when .claude/coordinate.json differs from the main checkout's",
    ),
    queueIfFull: booleanFlag(
      "queue-if-full",
      "retain only item, machine and enqueue order when the budget is full",
    ),
    retryQueued: booleanFlag(
      "retry-queued",
      "recheck an existing queued item; requires its original authorized --harness choice",
    ),
    item: optionalStringFlag(
      "item",
      "item to file the delegate under (required from a coordinator unless --retro, refused from a delegate)",
    ),
    retro: optionalStringFlag(
      "retro",
      "for a --role retro or --skill retro launch: the item id or delegate session it reviews; files the delegate as a new retro record (r1, r2, ...) instead of under an item",
    ),
    retroReason: optionalChoiceFlag(
      "retro-reason",
      RETRO_REASONS,
      "why the retro runs, from the settled event's reason (default: manual)",
    ),
    machine: optionalStringFlag(
      "machine",
      "Herdr machine to start it on: makes the worktree in the repo's recorded checkout there (with --repo)",
    ),
    placement: optionalChoiceFlag(
      "placement",
      ["auto"],
      "pick an eligible machine by live capacity and load (with --repo)",
    ),
    require: placementRequirementsFlag(),
  },
  (options) => {
    const brief = Option.getOrUndefined(options.brief);
    const skill = Option.getOrUndefined(options.skill);
    if (brief === undefined && skill === undefined) {
      return refuse(
        "refused: pass --brief <path>, --skill <name> (an installed skill such as implement, implement-spec or retro), or both",
      );
    }
    if (skill !== undefined && (skill === "" || /\s/.test(skill) || skill.startsWith("/"))) {
      return refuse(
        `refused: --skill takes a bare skill name such as implement or pr-review, not "${skill}" (no spaces, no leading /; the script adds the prefix)`,
      );
    }
    if (skill === "coordinate") {
      return refuse(
        "refused: --skill coordinate starts a coordinator, which only coordinate spawn does",
      );
    }
    const message: DelegateFirstMessage =
      skill === undefined
        ? { kind: "brief", path: brief ?? "" }
        : { kind: "skill", skill, args: options.args, brief };
    return execute((config) =>
      delegate(config, {
        name: options.name,
        task: options.task,
        repo: Option.getOrUndefined(options.repo),
        seedCommits: options.seedCommit,
        worktree: Option.getOrUndefined(options.worktree),
        cwd: Option.getOrUndefined(options.cwd),
        base: Option.getOrUndefined(options.base),
        harness: Option.getOrUndefined(options.harness) as Harness | undefined,
        model: Option.getOrUndefined(options.model),
        role: Option.getOrUndefined(options.role),
        effort: Option.getOrUndefined(options.effort),
        message,
        space: !options.noSpace,
        domain: Option.getOrUndefined(options.domain),
        item: Option.getOrUndefined(options.item),
        retro: Option.getOrUndefined(options.retro),
        retroReason: Option.getOrUndefined(options.retroReason) as RetroReason | undefined,
        overBudget: options.overBudget,
        trustSetup: options.trustSetup,
        queueIfFull: options.queueIfFull,
        retryQueued: options.retryQueued,
        machine: Option.getOrUndefined(options.machine),
        autoPlacement: Option.isSome(options.placement),
        requirements: options.require,
      }),
    );
  },
).pipe(
  Command.withDescription(
    "start an authorized pi or Claude Code delegate in a new or existing worktree, recording it on the item (or, with --retro, as a new retro)",
  ),
);

export const spawnCommand = Command.make(
  "spawn",
  {
    domain: argument("domain", "domain the new coordinator owns"),
    cwd: optionalStringFlag(
      "cwd",
      "folder the new coordinator starts in, added to its owned Boundary (default: an existing backlog's first owned path)",
    ),
    harness: optionalChoiceFlag(
      "harness",
      ["pi", "claude"],
      "agent harness (omitted only when the domain's policy has an enabled default)",
    ),
    model: optionalStringFlag("model", "model (pi: provider/id; claude: opus, sonnet, ... )"),
    effort: optionalStringFlag("effort", "claude --effort, or pi --thinking"),
    item: repeatedStringFlag(
      "item",
      "title added as an open item to the new coordinator's backlog (repeatable)",
    ),
    json: booleanFlag("json", "print terminal, space, watcher and status as JSON"),
  },
  (options) =>
    execute((config) =>
      spawn(config, {
        domain: options.domain,
        cwd: Option.getOrUndefined(options.cwd),
        harness: Option.getOrUndefined(options.harness) as Harness | undefined,
        model: Option.getOrUndefined(options.model),
        effort: Option.getOrUndefined(options.effort),
        items: options.item,
        now: new Date().toISOString(),
      }).pipe(
        Effect.map((result) => {
          // Not ready within the bound exits 1; the terminal is left running.
          const lines = options.json ? [JSON.stringify(result, null, 2)] : spawnOutput(result);
          return new LinesWithExit(lines, result.status === "ready" ? 0 : 1);
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "from a coordinator: seed the domain's backlog, then start its coordinator in its own unfocused Herdr space, labelled at launch with no parent; refused while the domain has a live coordinator or another live lease; waits about 120s for its watcher, exit 1 if not ready",
  ),
);

export const sendCommand = Command.make(
  "send",
  {
    target: argument("target", "delegate name or address (<machine>/<address> on another machine)"),
    text: argument("text", "message"),
  },
  ({ target, text }) => execute((config) => sendTo(target, text, config)),
).pipe(
  Command.withDescription(
    "send a delegate or coordinator a message; refuses a terminal blocked on a dialog, waits for the user's draft; on herdr-doc, off the home, a <machine>/<address> this machine's Herdr does not reach is relayed through the home",
  ),
);

export const answerDialogCommand = Command.make(
  "answer-dialog",
  {
    target: argument("target", "blocked delegate name or terminal address"),
    choice: argument("choice", "exact displayed option label or its 1-based number"),
    source: optionalChoiceFlag(
      "source",
      ["brief", "policy", "user"] as const,
      "basis for this decision",
    ),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
  },
  (options) =>
    execute((config) => {
      const source = Option.getOrUndefined(options.source);
      if (source === undefined)
        return Effect.fail(
          new Refused({ message: "answer-dialog requires --source brief|policy|user" }),
        );
      return Effect.gen(function* () {
        const domain = yield* coordinatorDomain(Option.getOrUndefined(options.domain));
        const [statusLines] = yield* domainStatusJson(config, domain);
        const status = JSON.parse(statusLines ?? "{}");
        const foundDelegate = status.delegates?.find(
          (entry: { name?: string; address?: string }) =>
            entry.name === options.target || entry.address === options.target,
        );
        if (foundDelegate === undefined)
          return yield* new Refused({
            message: `${options.target} is not a live delegate in ${domain}`,
          });
        const { backlog } = yield* readDocument(config, domain);
        const item = filedUnder(backlog, foundDelegate.session);
        const retro = retroOf(backlog, foundDelegate.session);
        if (item === undefined)
          return yield* new Refused({
            message:
              retro === undefined
                ? `${options.target} is not filed under a backlog item`
                : `${options.target} is filed under retro ${retro.id}, not an item, so there is no item to record the answer on; answer its dialog in its tab`,
          });
        return yield* answerDialog({
          target: foundDelegate.address,
          choice: options.choice,
          item: item.id,
          source,
          read: answerDialogHerdr.read,
          keys: answerDialogHerdr.keys,
          record: (id, decision) =>
            Effect.asVoid(
              itemUpdate(config, domain, {
                id,
                status: undefined,
                outcome: undefined,
                decided: [],
                decidedMarkdown: [`Delegate dialog answer (${source}): ${decision}`],
                touch: [],
                untouch: [],
                due: undefined,
                ask: undefined,
                context: undefined,
                options: [],
                rec: undefined,
                why: undefined,
                answer: undefined,
                now: new Date().toISOString(),
                json: false,
              }),
            ),
        });
      });
    }),
).pipe(
  Command.withDescription(
    "answer a confirmed question dialog for a filed live delegate, verify it closed, and record the sourced decision on its item; refuses permission, trust, login, limit and unknown dialogs",
  ),
);

export const notifyCommand = Command.make(
  "notify",
  { text: argument("text", 'one line, such as "<name>: done, report at <path>"') },
  ({ text }) => execute(() => notifyCoordinator(text)),
).pipe(
  Command.withDescription(
    "from a delegate: wake its coordinator with one line, as send does; with no live coordinator, prints and exits 0",
  ),
);

export const endCommand = Command.make(
  "end",
  {
    target: optionalArgument("target", "delegate name or address"),
    now: booleanFlag("now", "end it even while working"),
    itemStatus: optionalChoiceFlag(
      "item-status",
      NEXT_STATUSES,
      "when it was the item's last live delegate, set the item's next status",
    ),
    listIdle: booleanFlag(
      "list-idle",
      "list delegates settled for quiet_hours, each with its end command",
    ),
    domain: optionalStringFlag(
      "domain",
      "domain for --list-idle (default: this coordinator's label)",
    ),
  },
  (options) =>
    execute((config) => {
      if (options.listIdle)
        return Effect.flatMap(resolveDomain(Option.getOrUndefined(options.domain)), (domain) =>
          listIdle(config, domain, Date.now()),
        );
      const target = Option.getOrUndefined(options.target);
      if (!target) return Effect.succeed(["give a delegate name, or --list-idle"]);
      return endDelegate(
        config,
        target,
        options.now,
        Option.getOrUndefined(options.itemStatus) as ItemStatus | undefined,
      );
    }),
).pipe(
  Command.withDescription(
    "end a settled delegate, keeping its worktree, branch and session for resume",
  ),
);

export const resumeCommand = Command.make(
  "resume",
  {
    name: argument("name", "ended delegate's name"),
    space: optionalBooleanFlag("space", "give it its own space"),
    noSpace: booleanFlag("no-space", "open it as a tab in the coordinator's space").pipe(
      Flag.withoutNegation,
    ),
  },
  ({ name, space, noSpace }) =>
    execute((config) =>
      resumeDelegate(config, name, noSpace ? false : Option.getOrUndefined(space)),
    ),
).pipe(
  Command.withDescription(
    "start an ended delegate's session again, same name, labels and session id",
  ),
);

export const fetchCommand = Command.make(
  "fetch",
  {
    target: argument("delegate", "remote delegate's name or machine/tN address, live or ended"),
    domain: optionalStringFlag("domain", "only a delegate of this domain (default: any)"),
  },
  ({ target, domain }) =>
    execute((config) => fetchRemoteBranch(config, target, Option.getOrUndefined(domain))),
).pipe(
  Command.withDescription(
    "fetch a remote delegate's branch into its repo here as a git bundle read over Herdr",
  ),
);

export const verifyCommand = Command.make(
  "verify",
  {
    target: argument("delegate", "delegate name or address, live or ended"),
    ok: booleanFlag("ok", "the delegate's work verified clean"),
    problem: optionalStringFlag(
      "problem",
      "why verification found a problem (a crossed stop point, a bad review verdict, work outside the brief)",
    ),
    json: booleanFlag("json", "print the session's verdict and resume count as JSON"),
  },
  (options) =>
    execute((config) => {
      const problem = Option.getOrUndefined(options.problem);
      if (options.ok === (problem !== undefined))
        return Effect.fail(
          new Refused({ message: 'pass exactly one of --ok or --problem "<why>"' }),
        );
      return verifyDelegate(
        config,
        options.target,
        problem === undefined ? { result: "ok" } : { result: "problem", reason: problem },
        options.json,
      );
    }),
).pipe(
  Command.withDescription(
    "record the verify verdict for a settled delegate's session: --ok, or --problem with why",
  ),
);

export const statusCommand = Command.make(
  "status",
  {
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    resume: booleanFlag("resume", "also print the rendered backlog and arm or report the watcher"),
    done: booleanFlag("done", "include closed items in the rendered backlog (with --resume)"),
    verbose: booleanFlag(
      "verbose",
      "include full answered-ask details in the rendered backlog (with --resume)",
    ),
    json: booleanFlag(
      "json",
      "print live and ended delegates, with each session's verdict and resume count, as JSON",
    ),
  },
  (options) =>
    execute(
      (config) =>
        Effect.gen(function* () {
          const domain = yield* resolveDomain(Option.getOrUndefined(options.domain));
          if (options.json && options.resume)
            return yield* new Refused({ message: "--json does not combine with --resume" });
          if (options.json) return yield* domainStatusJson(config, domain);
          const owner = yield* terminalId;
          if (options.resume && !owner)
            return yield* new Refused({
              message:
                "status --resume requires the coordinator's Herdr terminal; use status for a read-only view",
            });
          if (options.resume) yield* readDocument(config, domain);
          const watcher =
            options.resume && owner ? yield* resumeWatcher(config, domain, owner) : undefined;
          const lines = yield* domainStatus(
            config,
            domain,
            options.resume,
            Date.now(),
            options.done,
            watcher,
            options.verbose,
          );
          if (options.resume) lines.push(...(yield* pathWrapper(SKILL_DIR)));
          const line = watcher ? undefined : yield* watcherBanner(config);
          return line ? [line, ...lines] : lines;
        }),
      false,
    ),
).pipe(
  Command.withDescription(
    "delegates, ended delegates and PRs (GitHub and Forgejo), with who acts next; --resume renders the backlog and arms or reports the watcher, --done includes closed items, and --verbose restores full answered-ask details",
  ),
);
