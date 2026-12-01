#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Effect } from "effect";
import { z } from "zod";
import { findingAdd, itemAdd, itemClose, itemUpdate, showBacklog } from "./lib/backlog-doc.ts";
import { loadConfig, type Config } from "./lib/config.ts";
import { ITEM_STATUSES } from "./lib/backlog-store/schema.ts";
import {
  coordinatorDomain,
  answerDomain,
  statusDomain,
  domainOfCaller,
  Refused,
} from "./lib/fleet.ts";
import { domainStatusJson } from "./lib/status.ts";
import { Proc } from "./lib/proc.ts";
import { useStateBackend } from "./lib/state.ts";

const domainInput = z.string().min(1);
const backlogShowInput = z.object({
  domain: domainInput,
  done: z.boolean().optional(),
  verbose: z.boolean().optional(),
});
const statusInput = z.object({ domain: domainInput });
const itemAddInput = z.object({ domain: domainInput, title: z.string().min(1) });
const itemUpdateInput = z.object({
  domain: domainInput,
  id: z.string().min(1),
  status: z.enum(ITEM_STATUSES).optional(),
  decisions: z.array(z.string()).optional(),
  touch: z.array(z.string()).optional(),
  due: z.string().nullable().optional(),
});
const itemCloseInput = z.object({
  domain: domainInput,
  id: z.string().min(1),
  outcomeMarkdown: z.string().min(1),
  dismissed: z.boolean().optional(),
});
const findingAddInput = z.object({
  domain: domainInput,
  title: z.string().min(1),
  kind: z.enum(["issue", "opportunity"]),
  detailMarkdown: z.string().min(1),
  path: z.string().optional(),
  from: z.string().optional(),
  source: z.string().optional(),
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

const run = <A, E>(operation: (config: Config) => Effect.Effect<A, E, Proc>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const config = yield* loadConfig();
      useStateBackend(config);
      return yield* operation(config);
    }).pipe(Effect.provide(Proc.layer)),
  );

const runJsonLines = (
  operation: (config: Config) => Effect.Effect<readonly string[], unknown, Proc>,
): Promise<JsonObject> => run(operation).then(parseJsonObject);

const createCoordinateMcpServer = (): McpServer => {
  const server = new McpServer({ name: "coordinate", version: "0.1.0" });

  server.registerTool(
    "backlog_show",
    {
      title: "Show coordinate backlog",
      description: "Return a domain's backlog document as JSON, reading current stored state.",
      inputSchema: backlogShowInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ domain, done, verbose }) =>
      jsonResult(
        await runJsonLines((config) =>
          showBacklog(config, domain, true, undefined, done ?? false, verbose ?? false),
        ),
      ),
  );

  server.registerTool(
    "status",
    {
      title: "Coordinate status",
      description: "Return the current live and ended delegate status for a domain as JSON.",
      inputSchema: statusInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ domain }) =>
      jsonResult(await runJsonLines((config) => domainStatusJson(config, domain))),
  );

  server.registerTool(
    "item_add",
    {
      title: "Add backlog item",
      description: "Add an open item to a domain backlog. Requires coordinator role.",
      inputSchema: itemAddInput,
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ domain, title }) =>
      jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(coordinatorDomain(domain), (checkedDomain) =>
            itemAdd(config, checkedDomain, { title, json: true, now: new Date().toISOString() }),
          ),
        ),
      ),
  );

  server.registerTool(
    "item_update",
    {
      title: "Update backlog item",
      description:
        "Update an item's status, Markdown decisions, touched paths, or due date. Coordinator role is required except for the CLI's outside-terminal status-only transition.",
      inputSchema: itemUpdateInput,
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async ({ domain, id, status, decisions, touch, due }) => {
      if (
        status === undefined &&
        (decisions === undefined || decisions.length === 0) &&
        (touch === undefined || touch.length === 0) &&
        due === undefined
      )
        throw new Refused({ message: "pass at least one item update field" });
      const statusOnly =
        status !== undefined &&
        (decisions === undefined || decisions.length === 0) &&
        (touch === undefined || touch.length === 0) &&
        due === undefined;
      return jsonResult(
        await runJsonLines((config) =>
          Effect.flatMap(
            statusOnly && status !== undefined
              ? statusDomain(domain, status)
              : coordinatorDomain(domain),
            (checkedDomain) =>
              itemUpdate(config, checkedDomain, {
                id,
                status,
                outcome: undefined,
                decided: [],
                decidedMarkdown: decisions ?? [],
                touch: touch ?? [],
                untouch: [],
                due,
                ask: undefined,
                context: undefined,
                options: [],
                rec: undefined,
                why: undefined,
                answer: undefined,
                now: new Date().toISOString(),
                json: true,
              }),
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
      annotations: { readOnlyHint: false, openWorldHint: false },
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
              now: new Date().toISOString(),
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
        "Record an issue or opportunity with Markdown detail. A delegate may add findings.",
      inputSchema: findingAddInput,
      annotations: { readOnlyHint: false, openWorldHint: false },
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
              now: new Date().toISOString(),
            }),
          ),
        ),
      ),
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
