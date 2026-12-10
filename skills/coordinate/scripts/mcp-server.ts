#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfigProvider, Effect, Layer } from "effect";
import { z } from "zod";
import {
  askPrompt,
  backlogView,
  findingAdd,
  findingAnswer,
  findingAsk,
  findingClose,
  findingPromote,
  focusSet,
  itemAdd,
  itemClose,
  itemUpdate,
  policyLs,
  retroClose,
  retroList,
} from "./lib/backlog-doc.ts";
import { recordKindFromId } from "./lib/backlog-store/ops.ts";
import { policyView } from "./lib/backlog-view.ts";
import type { Policy } from "./lib/backlog-store/schema.ts";
import { loadConfig, type Config } from "./lib/config.ts";
import { ITEM_STATUSES } from "./lib/backlog-store/schema.ts";
import {
  coordinatorDomain,
  ANSWER_VIAS,
  answerDomain,
  answerRoute,
  statusDomain,
  domainOfCaller,
  resolveDomain,
  Refused,
} from "./lib/fleet.ts";
import { domainStatusJson } from "./lib/status.ts";
import { renameCoordinatorTab } from "./lib/tab-title.ts";
import { updateWaitingIndicatorBestEffort } from "./lib/waiting-indicator.ts";
import { envProvider, terminalId } from "./lib/cli-runtime.ts";
import { HerdrDocs } from "./lib/herdr-docs.ts";
import { Proc } from "./lib/proc.ts";
import { useStateBackend } from "./lib/state.ts";
import { COORDINATE_VERSION } from "./lib/version.ts";
import { citedPage } from "./lib/wiki.ts";

// Every tool's domain is optional and defaults as the matching CLI command does: the calling
// terminal's fleet.domain label (HC_TERMINAL_ID). When that cannot be resolved the CLI's own
// refusal is returned.
const domainInput = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Domain name. Defaults to the fleet.domain label of the terminal this server runs in (HC_TERMINAL_ID); required when the server runs outside a labelled Herdr terminal.",
  );
const idInput = (kind: string) =>
  z
    .string()
    .min(1)
    .describe(
      `The ${kind}'s id, such as ${kind === "item" ? "i3" : kind === "finding" ? "f2" : "i3 or f2"}.`,
    );
const isFinding = (id: string): boolean => recordKindFromId(id) === "finding";
const markdownLine = (what: string) => z.string().min(1).describe(what);

const backlogShowInput = z.object({
  domain: domainInput,
  id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Read one item or finding by id (i3, f2) in full: every decision, answered ask and the finding's detail. Closed items need done.",
    ),
  done: z
    .boolean()
    .optional()
    .describe(
      "Include closed items (done, dismissed, archived) and closed findings. Default false.",
    ),
  verbose: z
    .boolean()
    .optional()
    .describe(
      "In the list view, include every decision, answered ask and each finding's detail. Default false (compact).",
    ),
  policies: z
    .boolean()
    .optional()
    .describe("Include the domain's policies. Default false; policy_list returns only them."),
});
const policyListInput = z.object({ domain: domainInput });
const statusInput = z.object({
  domain: domainInput,
  ended: z
    .boolean()
    .optional()
    .describe(
      "Include every ended delegate's record. Default false: only endedCount is returned, which is much smaller and faster.",
    ),
});
const itemAddInput = z.object({
  domain: domainInput,
  title: markdownLine("One-line title of the new open item."),
  pr: z
    .array(z.string())
    .optional()
    .describe("Pull requests to link and subscribe to, as host/owner/repo#number."),
});
const itemUpdateInput = z.object({
  domain: domainInput,
  id: idInput("item"),
  status: z
    .enum(ITEM_STATUSES)
    .optional()
    .describe(
      "New status. waiting-user needs an ask (use item_ask), delegated needs a delegate; close with item_close.",
    ),
  decisionsMarkdown: z
    .array(z.string())
    .optional()
    .describe("Decisions to append, as Markdown, each dated today."),
  touch: z.array(z.string()).optional().describe("Repos or paths to record as touched."),
  untouch: z.array(z.string()).optional().describe("Touched repos or paths to remove."),
  blockedBy: z
    .array(z.string())
    .optional()
    .describe("Items this one waits on: an id in this backlog (i3) or domain:id (app:i3)."),
  unblock: z.array(z.string()).optional().describe("Blocker refs to remove."),
  pr: z
    .array(z.string())
    .optional()
    .describe(
      "Pull requests to link, as host/owner/repo#number. Linking subscribes the domain while the item is open.",
    ),
  removePr: z
    .array(z.string())
    .optional()
    .describe(
      "Pull requests to unlink. The subscription goes unless another open item or a manual subscribe keeps it.",
    ),
  due: z.string().nullable().optional().describe("Due date as YYYY-MM-DD, or null to clear it."),
});
const itemCloseInput = z.object({
  domain: domainInput,
  id: idInput("item"),
  outcomeMarkdown: markdownLine("How it ended, as Markdown."),
  dismissed: z.boolean().optional().describe("Close as dismissed instead of done. Default false."),
});
const optionInput = z.object({
  label: z
    .string()
    .min(1)
    .refine((label) => !label.includes(" :: "), 'The label cannot contain " :: ".')
    .describe("The answer choice, one plain line."),
  detailMarkdown: z.string().optional().describe("What picking this option means, as Markdown."),
});
const itemAskInput = z.object({
  domain: domainInput,
  id: idInput("record"),
  questionMarkdown: markdownLine("The question for the user, as one line of inline Markdown."),
  contextMarkdown: z.string().optional().describe("Why the ask is asked, as Markdown."),
  options: z
    .array(optionInput)
    .optional()
    .describe("The answer choices, with an optional detail each."),
  recommendation: z
    .string()
    .optional()
    .describe("The recommended option's label; it must be one of the options."),
  whyMarkdown: z
    .string()
    .optional()
    .describe("Why that option is recommended, as Markdown (needs recommendation)."),
});
const itemAnswerInput = z.object({
  domain: domainInput,
  id: idInput("record"),
  via: z.enum(ANSWER_VIAS).optional().describe("Chat skips the watcher echo; panel keeps it."),
  answer: z
    .string()
    .optional()
    .describe(
      "The user's answer as an option label, or Discuss or 'Discuss: <note>' to keep the ask open for conversation. Pass exactly one of answer or answerMarkdown.",
    ),
  answerMarkdown: z
    .string()
    .optional()
    .describe("The user's free-text answer as one line of inline Markdown, not an option label."),
  noteMarkdown: z.string().optional().describe("A note attached to the answer, as Markdown."),
  askId: z
    .string()
    .optional()
    .describe("The specific open ask to answer, such as a3; required for a finding."),
  expectedAsk: z
    .string()
    .optional()
    .describe(
      "JSON snapshot of the full ask shown when the answer was composed; the answer is refused if the ask has changed since.",
    ),
});
const findingAddInput = z.object({
  domain: domainInput,
  title: markdownLine("One-line title."),
  kind: z.enum(["issue", "opportunity"]).describe("What was noticed."),
  detailMarkdown: markdownLine(
    "The detail as Markdown with all four sections **What**, **Where**, **Why it matters** and **Suggested fix**; a detail missing one is refused.",
  ),
  path: z.string().optional().describe("File or folder it concerns."),
  from: z.string().optional().describe("The item it was noticed under, such as i3."),
  source: z.string().optional().describe("Where it came from, such as retro:fix-a."),
});
const findingCloseInput = z.object({
  domain: domainInput,
  id: idInput("finding"),
  outcomeMarkdown: markdownLine("What was done, as Markdown."),
  dismissed: z
    .boolean()
    .optional()
    .describe("Close as dismissed (not acted on) instead of acted. Default false."),
});
const findingPromoteInput = z.object({
  domain: domainInput,
  id: idInput("finding"),
  title: z.string().optional().describe("The new item's title. Default: the finding's title."),
});
const backlogFocusInput = z.object({
  domain: domainInput,
  focusMarkdown: z
    .string()
    .optional()
    .describe(
      "One line of inline Markdown on what the domain is doing now. Pass exactly one of focusMarkdown or clear.",
    ),
  clear: z.boolean().optional().describe("Clear the focus line."),
});

const retroListInput = z.object({
  domain: domainInput,
  done: z.boolean().optional().describe("Include closed retros. Default false: running ones only."),
});
const retroCloseInput = z.object({
  domain: domainInput,
  id: z.string().min(1).describe("The retro's id, such as r2."),
  outcomeMarkdown: markdownLine("What the retro found and what was done, as Markdown."),
  dismissed: z.boolean().optional().describe("Close as dismissed instead of done. Default false."),
  wiki: z
    .string()
    .min(1)
    .optional()
    .describe("The type: retro wiki page written from its report, by name; it must exist."),
});

type JsonObject = Record<string, unknown>;

const parseJsonObject = (lines: readonly string[]): JsonObject => {
  const parsed: unknown = JSON.parse(lines[0] ?? "null");
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("coordinate operation did not return a JSON object");
  return parsed as JsonObject;
};

const jsonResult = (value: JsonObject) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
});

/**
 * What a tool call's operation runs with: its environment (Config), `Proc` and `HerdrDocs`.
 */
export type McpRuntime = <A, E>(
  effect: Effect.Effect<A, E, Proc | HerdrDocs>,
) => Effect.Effect<A, E>;

// Config reads the server's environment as it is at each call, keeping empty values.
const processRuntime: McpRuntime = (effect) =>
  Effect.suspend(() =>
    effect.pipe(
      Effect.provide(HerdrDocs.layer.pipe(Layer.provideMerge(Proc.layer))),
      Effect.provideService(ConfigProvider.ConfigProvider, envProvider({ ...process.env })),
    ),
  );

const run = <A, E>(
  runtime: McpRuntime,
  operation: (config: Config) => Effect.Effect<A, E, Proc | HerdrDocs>,
): Promise<A> =>
  Effect.runPromise(
    runtime(
      Effect.gen(function* () {
        const config = yield* loadConfig();
        yield* useStateBackend(config);
        return yield* operation(config);
      }),
    ),
  );

const now = (): string => new Date().toISOString();

const none = (list: readonly unknown[] | undefined): boolean =>
  list === undefined || list.length === 0;

/**
 * The coordinate MCP server, its tools not yet connected to a transport.
 * @param runtime What each tool call runs with: the process environment and real `Proc` and
 * `HerdrDocs` by default.
 * @returns The server.
 */
export const createCoordinateMcpServer = (runtime: McpRuntime = processRuntime): McpServer => {
  const runJsonLines = (
    operation: (config: Config) => Effect.Effect<readonly string[], unknown, Proc | HerdrDocs>,
  ): Promise<JsonObject> => run(runtime, operation).then(parseJsonObject);
  const server = new McpServer({ name: "coordinate", version: COORDINATE_VERSION });
  const read = { readOnlyHint: true, openWorldHint: false };
  const write = { readOnlyHint: false, openWorldHint: false };

  server.registerTool(
    "backlog_show",
    {
      title: "Show coordinate backlog",
      description:
        "Return a domain's backlog shaped for reading: focus (Markdown), open items, open findings and every open ask. Closed records are left out unless done is set; id reads one item or finding in full; policies adds the policy list.",
      inputSchema: backlogShowInput,
      annotations: read,
    },
    async ({ domain, id, done, verbose, policies }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(resolveDomain(domain), (resolved) =>
            backlogView(config, resolved, {
              id,
              done: done ?? false,
              verbose: verbose ?? false,
              policies: policies ?? false,
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    "policy_list",
    {
      title: "List domain policies",
      description: "Return the domain's reusable policies in document order, as Markdown.",
      inputSchema: policyListInput,
      annotations: read,
    },
    async ({ domain }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(resolveDomain(domain), (resolved) =>
            Effect.map(policyLs(config, resolved, true), (lines) => [
              JSON.stringify({
                domain: resolved,
                policies: (JSON.parse(lines[0] ?? "[]") as Policy[]).map(policyView),
              }),
            ]),
          ),
        ),
      ),
  );

  server.registerTool(
    "status",
    {
      title: "Coordinate status",
      description:
        "Return the domain's live delegates as JSON. Ended delegates are only counted (endedCount) unless ended is set.",
      inputSchema: statusInput,
      annotations: read,
    },
    async ({ domain, ended }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(resolveDomain(domain), (resolved) =>
            domainStatusJson(config, resolved, ended ?? false),
          ),
        ),
      ),
  );

  server.registerTool(
    "item_add",
    {
      title: "Add backlog item",
      description: "Add an open item to a domain backlog. Requires coordinator role.",
      inputSchema: itemAddInput,
      annotations: write,
    },
    async ({ domain, title, pr }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(coordinatorDomain(domain), (checkedDomain) =>
            itemAdd(config, checkedDomain, { title, prs: pr ?? [], json: true, now: now() }),
          ),
        ),
      ),
  );

  server.registerTool(
    "item_update",
    {
      title: "Update backlog item",
      description:
        "Update an item's status, Markdown decisions, touched paths, blockers, linked pull requests or due date. Record asks and answers with item_ask and item_answer. Coordinator role is required except for the CLI's outside-terminal status-only transition.",
      inputSchema: itemUpdateInput,
      annotations: write,
    },
    async ({
      domain,
      id,
      status,
      decisionsMarkdown,
      touch,
      untouch,
      blockedBy,
      unblock,
      pr,
      removePr,
      due,
    }) => {
      const listsEmpty =
        none(decisionsMarkdown) &&
        none(touch) &&
        none(untouch) &&
        none(blockedBy) &&
        none(unblock) &&
        none(pr) &&
        none(removePr);
      if (status === undefined && listsEmpty && due === undefined)
        throw new Refused({ message: "pass at least one item update field" });
      const statusOnly = status !== undefined && listsEmpty && due === undefined;
      return jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(
            statusOnly ? statusDomain(domain, status) : coordinatorDomain(domain),
            (checkedDomain) =>
              Effect.tap(
                itemUpdate(config, checkedDomain, {
                  id,
                  status,
                  outcome: undefined,
                  decided: [],
                  decidedMarkdown: decisionsMarkdown ?? [],
                  touch: touch ?? [],
                  untouch: untouch ?? [],
                  blockedBy: blockedBy ?? [],
                  unblock: unblock ?? [],
                  pr: pr ?? [],
                  removePr: removePr ?? [],
                  due,
                  ask: undefined,
                  context: undefined,
                  options: [],
                  rec: undefined,
                  why: undefined,
                  answer: undefined,
                  now: now(),
                  json: true,
                }),
                () => updateWaitingIndicatorBestEffort(config, checkedDomain),
              ),
          ),
        ),
      );
    },
  );

  server.registerTool(
    "item_ask",
    {
      title: "Ask the user about an item",
      description:
        "Record an ask on an item or finding (question, context, options with details, recommendation and why); an item becomes waiting-user. Appends: call again for several asks. Returns the ask and the question-tool prompt text, as coordinate ask does.",
      inputSchema: itemAskInput,
      annotations: write,
    },
    async ({
      domain,
      id,
      questionMarkdown,
      contextMarkdown,
      options,
      recommendation,
      whyMarkdown,
    }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(answerDomain(domain), (checkedDomain) =>
            Effect.map(
              (isFinding(id) ? findingAsk : itemUpdate)(config, checkedDomain, {
                id,
                status: isFinding(id) ? undefined : "waiting-user",
                outcome: undefined,
                decided: [],
                touch: [],
                untouch: [],
                due: undefined,
                ask: undefined,
                context: undefined,
                contextMarkdown,
                options: [],
                optionsMarkdown: (options ?? []).map(({ label, detailMarkdown }) =>
                  detailMarkdown === undefined || detailMarkdown === ""
                    ? label
                    : `${label} :: ${detailMarkdown}`,
                ),
                rec: recommendation,
                why: undefined,
                whyMarkdown,
                answer: undefined,
                note: undefined,
                now: now(),
                json: true,
                askMarkdown: questionMarkdown,
                appendAsk: true,
                blockedBy: [],
                unblock: [],
              }),
              (lines) => {
                const item = JSON.parse(lines[0] ?? "{}") as {
                  id: string;
                  status: string;
                  asks?: Parameters<typeof askPrompt>[1][];
                };
                const ask = item.asks?.at(-1);
                return [
                  JSON.stringify({
                    id: item.id,
                    status: item.status,
                    ask,
                    prompt: askPrompt(item.id, ask).join("\n"),
                  }),
                ];
              },
            ),
          ),
        ),
      ),
  );

  server.registerTool(
    "item_answer",
    {
      title: "Record the user's answer",
      description:
        "Record the user's answer to an item's or finding's ask (an option label, or free-text Markdown) or a Discuss request, as coordinate item answer and finding answer do. A finding answer needs askId and a plain answer (no answerMarkdown or noteMarkdown), as in the CLI. Stale-ask protection: pass expectedAsk (the ask as shown) and the answer is refused if the ask changed.",
      inputSchema: itemAnswerInput,
      annotations: write,
    },
    async ({ domain, id, answer, answerMarkdown, noteMarkdown, askId, expectedAsk, via }) => {
      if (isFinding(id)) {
        if (answer === undefined || answerMarkdown !== undefined || noteMarkdown !== undefined)
          throw new Refused({
            message:
              "a finding answer takes answer and askId only, not answerMarkdown or noteMarkdown",
          });
        if (askId === undefined) throw new Refused({ message: "a finding answer needs askId" });
        return jsonResult(
          await runJsonLines((config) =>
            Effect.flatMap(answerRoute(domain, via), ({ domain: checkedDomain, relayed }) =>
              findingAnswer(config, checkedDomain, {
                id,
                askId,
                expectedAsk,
                answer,
                relayed,
                now: now(),
                json: true,
              }),
            ),
          ),
        );
      }
      if ((answer !== undefined) === (answerMarkdown !== undefined))
        throw new Refused({ message: "pass exactly one of answer or answerMarkdown" });
      return jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(answerRoute(domain, via), ({ domain: checkedDomain, relayed }) =>
            Effect.tap(
              itemUpdate(config, checkedDomain, {
                id,
                askId,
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
                answer,
                answerMarkdown,
                expectedAsk,
                answerSource: "user",
                relayed,
                noteMarkdown,
                now: now(),
                json: true,
              }),
              () => updateWaitingIndicatorBestEffort(config, checkedDomain),
            ),
          ),
        ),
      );
    },
  );

  server.registerTool(
    "item_close",
    {
      title: "Close backlog item",
      description: "Close an item as done or dismissed with a Markdown outcome.",
      inputSchema: itemCloseInput,
      annotations: write,
    },
    async ({ domain, id, outcomeMarkdown, dismissed }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(answerDomain(domain), (checkedDomain) =>
            itemClose(config, checkedDomain, {
              id,
              outcome: "",
              outcomeMarkdown,
              dismissed: dismissed ?? false,
              json: true,
              now: now(),
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    "finding_add",
    {
      title: "Add coordinate finding",
      description:
        "Record an issue or opportunity. The detail must carry the sections **What**, **Where**, **Why it matters** and **Suggested fix**, or it is refused. A delegate may add findings.",
      inputSchema: findingAddInput,
      annotations: write,
    },
    async ({ domain, title, kind, detailMarkdown, path, from, source }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(domainOfCaller(domain), (checkedDomain) =>
            findingAdd(config, checkedDomain, {
              title,
              kind,
              detail: undefined,
              detailMarkdown,
              path,
              from,
              source,
              json: true,
              now: now(),
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    "finding_close",
    {
      title: "Close coordinate finding",
      description: "Close a finding as acted (or dismissed) with a Markdown outcome.",
      inputSchema: findingCloseInput,
      annotations: write,
    },
    async ({ domain, id, outcomeMarkdown, dismissed }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(answerDomain(domain), (checkedDomain) =>
            findingClose(config, checkedDomain, {
              id,
              outcome: "",
              outcomeMarkdown,
              dismissed: dismissed ?? false,
              json: true,
              now: now(),
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    "finding_promote",
    {
      title: "Promote finding to an item",
      description:
        'Turn an open finding into an open item in the same domain and close the finding as acted with the outcome "promoted to <item id>", in one write.',
      inputSchema: findingPromoteInput,
      annotations: write,
    },
    async ({ domain, id, title }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(answerDomain(domain), (checkedDomain) =>
            findingPromote(config, checkedDomain, { id, title, json: true, now: now() }),
          ),
        ),
      ),
  );

  server.registerTool(
    "retro_list",
    {
      title: "List retros",
      description:
        "Return the domain's retros (records of retro delegates, kept apart from items): running ones, or every retro with done.",
      inputSchema: retroListInput,
      annotations: read,
    },
    async ({ domain, done }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(resolveDomain(domain), (resolved) =>
            Effect.map(
              retroList(config, resolved, { done: done ?? false, json: true }),
              (lines) => [
                JSON.stringify({ domain: resolved, retros: JSON.parse(lines[0] ?? "[]") }),
              ],
            ),
          ),
        ),
      ),
  );

  server.registerTool(
    "retro_close",
    {
      title: "Close a retro",
      description:
        "Close a running retro as done (or dismissed) with an outcome (Markdown) and, when written, its wiki page.",
      inputSchema: retroCloseInput,
      annotations: write,
    },
    async ({ domain, id, outcomeMarkdown, dismissed, wiki }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.gen(function* () {
            const checkedDomain = yield* answerDomain(domain);
            if (wiki !== undefined) yield* citedPage(config, checkedDomain, wiki);
            return yield* retroClose(config, checkedDomain, {
              id,
              outcomeMarkdown,
              dismissed: dismissed ?? false,
              wiki,
              json: true,
              now: now(),
            });
          }),
        ),
      ),
  );

  server.registerTool(
    "backlog_focus",
    {
      title: "Set the domain focus",
      description:
        "Set the domain's one-line focus (Markdown), or clear it. As the CLI does, it also renames this domain's coordinator Herdr tab to match; a missing tab leaves the focus set.",
      inputSchema: backlogFocusInput,
      annotations: write,
    },
    async ({ domain, focusMarkdown, clear }) => {
      if ((focusMarkdown !== undefined) === (clear === true))
        throw new Refused({ message: "pass exactly one of focusMarkdown or clear" });
      return jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(Effect.zip(answerDomain(domain), terminalId), ([checkedDomain, self]) =>
            focusSet(config, checkedDomain, {
              focus: null,
              markdown: focusMarkdown,
              json: true,
              // Recorded as the user's edit only outside every Herdr terminal, as the CLI does.
              editedAt: self ? undefined : now(),
            }).pipe(
              Effect.tap(() =>
                renameCoordinatorTab(checkedDomain, focusMarkdown ?? null).pipe(Effect.ignore),
              ),
            ),
          ),
        ),
      );
    },
  );

  return server;
};

const main = async (): Promise<void> => {
  const server = createCoordinateMcpServer();
  await server.connect(new StdioServerTransport());
};

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
