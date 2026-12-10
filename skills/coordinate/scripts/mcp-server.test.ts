import { beforeAll, describe, expect, it } from "@effect/vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ConfigProvider, Effect, Layer } from "effect";
import { emptyBacklog } from "./lib/backlog-store/ops.ts";
import { cli, stubDocs, stubProc } from "./lib/cli-fixture.ts";
import { envProvider } from "./lib/cli-runtime.ts";
import { cliEnv, removeAfterAll, tempDir, writeState } from "./lib/fixture.ts";
import { keys } from "./lib/state-store.ts";
import manifest from "../package.json" with { type: "json" };
import { createCoordinateMcpServer, type McpRuntime } from "./mcp-server.ts";

const DOMAIN = "mcp-spike";
const TERMINAL = "mcp-spike-coordinator";
const SERVER_PATH = fileURLToPath(new URL("./mcp-server.ts", import.meta.url));

type JsonObject = Record<string, unknown>;

const made = removeAfterAll();

const coordinator = (address: string, domain: string) => ({
  address,
  state: "live",
  labels: { "fleet.role": "coordinator", "fleet.domain": domain },
});

/**
 * A state dir on the files backend whose `hc` stub knows this server's coordinator terminal (of
 * mcp-spike) and other-coordinator (of other), and the environment the server and CLI run with.
 */
const mcpSandbox = () => {
  const state = tempDir("coordinate-mcp-");
  made.push(state);
  const env = cliEnv(state, coordinator(TERMINAL, DOMAIN).labels, undefined, {
    [TERMINAL]: coordinator(TERMINAL, DOMAIN),
    "other-coordinator": coordinator("other-coordinator", "other"),
  });
  return { state, env: { ...env, HC_TERMINAL_ID: TERMINAL } };
};

// Tool calls run in this process with the sandbox's environment, the `hc` stubs and its documents.
const runtimeFor =
  (env: Record<string, string>): McpRuntime =>
  (effect) =>
    effect.pipe(
      Effect.provide(Layer.merge(stubProc(env), stubDocs(env))),
      Effect.provideService(ConfigProvider.ConfigProvider, envProvider(env)),
    );

const structured = (result: Awaited<ReturnType<Client["callTool"]>>): JsonObject => {
  expect(result.isError ?? false).toBe(false);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as JsonObject;
};

const callOn = (client: Client, request: Parameters<Client["callTool"]>[0]) =>
  Effect.promise(() => client.callTool(request));

describe("coordinate MCP server", () => {
  const sandbox = mcpSandbox();
  let client: Client | undefined;

  const seed = (domain: string): void =>
    writeState(sandbox.state, keys.backlog(domain), emptyBacklog(domain, null));

  // A client of a new server in this process, closed with the scope.
  const connect = (overrides: Record<string, string>) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const server = createCoordinateMcpServer(runtimeFor({ ...sandbox.env, ...overrides }));
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        const connecting = new Client({ name: "coordinate-mcp-test", version: "0.2.0" });
        await connecting.connect(clientTransport);
        return connecting;
      }),
      (connected) => Effect.promise(() => connected.close()),
    );

  const cliResult = (args: string[], domain = DOMAIN, terminal = TERMINAL) =>
    Effect.map(
      cli([...args, "--domain", domain], { ...sandbox.env, HC_TERMINAL_ID: terminal }),
      ({ exit, stdout, stderr }) => ({ exitCode: exit, stdout, stderr }),
    );

  const cliRun = (...params: Parameters<typeof cliResult>) =>
    Effect.flatMap(cliResult(...params), ({ exitCode, stdout, stderr }) =>
      exitCode === 0
        ? Effect.succeed(stdout)
        : Effect.die(
            new Error(`coordinate CLI ${params[0].join(" ")} exited ${exitCode}: ${stderr}`),
          ),
    );

  const cliAdd = (title: string) =>
    Effect.map(cliRun(["item", "add", "--json", title]), (stdout): JsonObject => {
      const parsed: unknown = JSON.parse(stdout);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new Error("coordinate CLI item add did not return a JSON object");
      return parsed as JsonObject;
    });

  beforeAll(() =>
    Effect.gen(function* () {
      seed(DOMAIN);
      client = yield* connect({});
    }),
  );

  const connected = (): Client => {
    if (!client) throw new Error("MCP client was not connected");
    return client;
  };

  const call = (name: string, args: JsonObject) => callOn(connected(), { name, arguments: args });

  const failure = (name: string, args: JsonObject) =>
    Effect.gen(function* () {
      const result = yield* call(name, args);
      expect(result.isError).toBe(true);
      return (result.content as Array<{ text: string }>)[0]?.text ?? "";
    });

  it.effect("reports the skill package version from the server and the CLI", () =>
    Effect.gen(function* () {
      expect(manifest.version).toBe("1.0.0");
      expect(connected().getServerVersion()?.version).toBe(manifest.version);
      const { exit, stdout } = yield* cli(["--version"], sandbox.env);
      expect({ exit, stdout: stdout.trim() }).toEqual({
        exit: 0,
        stdout: `coordinate v${manifest.version}`,
      });
    }),
  );

  it.effect("refuses a domain with a path separator and creates no file", () =>
    Effect.gen(function* () {
      const message = "../evil is not a domain name: lowercase letters, digits, . _ -";
      expect(yield* failure("backlog_show", { domain: "../evil" })).toBe(message);
      expect(yield* failure("item_add", { domain: "../evil", title: "x" })).toBe(message);
      expect(existsSync(join(sandbox.state, "evil"))).toBe(false);
      expect(existsSync(join(sandbox.state, "evil.json"))).toBe(false);
    }),
  );

  const FINDING_DETAIL =
    "**What**: optional adapter\n**Where**: skills/coordinate\n**Why it matters**: typed calls\n**Suggested fix**: keep the CLI";

  it.effect("lists every tool with a described, optional domain and described fields", () =>
    Effect.gen(function* () {
      const listed = yield* Effect.promise(() => connected().listTools());
      expect(listed.tools.map(({ name }) => name).toSorted()).toEqual([
        "backlog_focus",
        "backlog_show",
        "finding_add",
        "finding_close",
        "finding_promote",
        "item_add",
        "item_answer",
        "item_ask",
        "item_close",
        "item_update",
        "policy_list",
        "retro_close",
        "retro_list",
        "status",
      ]);
      for (const tool of listed.tools) {
        const schema = tool.inputSchema as {
          properties: Record<string, { description?: string }>;
          required?: string[];
        };
        const undescribed = Object.entries(schema.properties)
          .filter(([, property]) => !property.description)
          .map(([key]) => key);
        expect([tool.name, undescribed]).toEqual([tool.name, []]);
        expect([tool.name, (schema.required ?? []).includes("domain")]).toEqual([tool.name, false]);
      }
      expect(listed.tools.find(({ name }) => name === "finding_add")?.inputSchema).toMatchObject({
        properties: {
          detailMarkdown: { type: "string" },
          domain: { type: "string" },
          kind: { enum: ["issue", "opportunity"] },
          title: { type: "string" },
        },
      });
    }),
  );

  it.effect("serves the original flow with the domain defaulted from the terminal label", () =>
    Effect.gen(function* () {
      const empty = structured(yield* call("backlog_show", {}));
      expect(empty).toEqual({ domain: DOMAIN, focus: null, items: [], findings: [], asks: [] });

      expect(structured(yield* call("status", {}))).toEqual({
        domain: DOMAIN,
        delegates: [],
        endedCount: 0,
      });
      expect(structured(yield* call("status", { ended: true }))).toEqual({
        domain: DOMAIN,
        delegates: [],
        ended: [],
      });

      const addedItem = structured(yield* call("item_add", { title: "Check MCP flow" }));
      expect(addedItem.id).toBe("i1");
      expect(addedItem.title).toBe("Check MCP flow");

      const updatedItem = structured(
        yield* call("item_update", {
          domain: DOMAIN,
          id: "i1",
          status: "building",
          decisionsMarkdown: ["Keep **Markdown** intact"],
          touch: ["skills/coordinate", "skills/other"],
        }),
      );
      expect(updatedItem.status).toBe("building");
      expect((updatedItem.decided as Array<{ markdown: string }>)[0]?.markdown).toBe(
        "Keep **Markdown** intact",
      );

      const finding = structured(
        yield* call("finding_add", {
          kind: "opportunity",
          title: "Add MCP adapter",
          detailMarkdown: FINDING_DETAIL,
          from: "i1",
        }),
      );
      expect(finding.id).toBe("f2");
      expect(finding.from).toBe("i1");

      const closedItem = structured(
        yield* call("item_close", { id: "i1", outcomeMarkdown: "Verified through MCP." }),
      );
      expect(closedItem.status).toBe("done");

      const [mcpAdded, cliAdded] = yield* Effect.all(
        [
          call("item_add", { domain: DOMAIN, title: "Concurrent MCP write" }),
          cliAdd("Concurrent CLI write"),
        ],
        { concurrency: "unbounded" },
      );
      expect([cliAdded.id, structured(mcpAdded).id].toSorted()).toEqual(["i3", "i4"]);
    }),
  );

  it.effect(
    "shapes backlog_show: open records by default, done adds closed ones, id reads one",
    () =>
      Effect.gen(function* () {
        const open = structured(yield* call("backlog_show", {}));
        expect(Object.keys(open).toSorted()).toEqual([
          "asks",
          "domain",
          "findings",
          "focus",
          "items",
        ]);
        expect((open.items as Array<{ id: string }>).map(({ id }) => id)).toEqual(["i3", "i4"]);
        expect((open.findings as Array<{ id: string }>).map(({ id }) => id)).toEqual(["f2"]);
        expect(open.findings).toEqual([
          {
            id: "f2",
            kind: "opportunity",
            title: "Add MCP adapter",
            status: "open",
            path: null,
            from: "i1",
            source: null,
            createdAt: (open.findings as Array<{ createdAt: string }>)[0]?.createdAt,
            closedAt: null,
            outcome: null,
            openAsks: [],
          },
        ]);

        const withDone = structured(yield* call("backlog_show", { done: true }));
        expect((withDone.items as Array<{ id: string }>).map(({ id }) => id)).toEqual([
          "i1",
          "i3",
          "i4",
        ]);

        const one = structured(yield* call("backlog_show", { id: "i1", done: true }));
        expect(one.kind).toBe("item");
        const oneItem = one.item as {
          status: string;
          outcome: string;
          decided: Array<{ text: string }>;
        };
        expect([oneItem.status, oneItem.outcome, oneItem.decided.map(({ text }) => text)]).toEqual([
          "done",
          "Verified through MCP.",
          ["Keep **Markdown** intact"],
        ]);

        const oneFinding = structured(yield* call("backlog_show", { id: "f2" }));
        expect(oneFinding.kind).toBe("finding");
        expect((oneFinding.finding as { detail: string }).detail).toBe(FINDING_DETAIL);

        expect(yield* failure("backlog_show", { id: "i99" })).toBe(
          "no item or finding i99 in mcp-spike; pass done to include closed ones",
        );
      }),
  );

  it.effect("infers CLI ask kinds from i3 and f2 and refuses a contradictory kind", () =>
    Effect.gen(function* () {
      const domain = "ask-cli";
      seed(domain);
      const run = (args: string[]) => cliRun(args, domain);
      yield* run(["item", "add", "Seed item"]);
      yield* run([
        "finding",
        "add",
        "Seed finding",
        "--kind",
        "issue",
        "--detail-md",
        FINDING_DETAIL,
      ]);
      yield* run(["item", "add", "Askable item"]);

      const problem = yield* cliResult(
        ["ask", "i3", "--kind", "finding", "--question", "Contradictory?"],
        domain,
      );
      expect(problem).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "refused: --kind finding contradicts i3 (item id)\n",
      });
      for (const [id, status] of [
        ["i3", "waiting-user"],
        ["f2", "open"],
      ] as const) {
        const question = `Ask about ${id}?`;
        const output = yield* run(["ask", id, "--question", question]);
        const backlog = structured(yield* call("backlog_show", { domain }));
        const record = (backlog[id === "i3" ? "items" : "findings"] as JsonObject[]).find(
          (entry) => entry.id === id,
        );
        expect(record).toMatchObject({ id, status });
        expect(output).toContain(`Question: ${question}\n`);
      }

      // The docs put both a Discuss request and the final answer in the label position.
      const record = structured(yield* call("backlog_show", { domain, id: "i3" }));
      const [askId] = (record.asks as Array<{ id: string }>).map(({ id }) => id);
      if (askId === undefined) throw new Error("i3 has no open ask");
      yield* run(["item", "answer", "i3", "Discuss: I'd like context", "--ask-id", askId]);
      const discussed = structured(yield* call("backlog_show", { domain, id: "i3" }));
      expect(discussed.item).toMatchObject({ status: "waiting-user", openAsks: [askId] });
      yield* run(["item", "answer", "i3", "Push", "--ask-id", askId]);
      const answered = structured(yield* call("backlog_show", { domain, id: "i3" }));
      expect(answered.item).toMatchObject({ status: "answered", openAsks: [] });
    }),
  );

  it.effect("sets touched repos and the final repeated due date when the CLI adds an item", () =>
    Effect.gen(function* () {
      const domain = "add-cli";
      seed(domain);
      const run = (args: string[]) => cliRun(args, domain);
      const added = JSON.parse(
        yield* run([
          "item",
          "add",
          "New item",
          "--touch",
          " repo-a ",
          "--touch",
          "repo-b",
          "--touch",
          "repo-a",
          "--due",
          "2026-12-10",
          "--due",
          "2026-12-15",
          "--json",
        ]),
      );
      expect(added).toMatchObject({
        id: "i1",
        title: "New item",
        touches: ["repo-a", "repo-b"],
        due: "2026-12-15",
      });
      const stored = structured(yield* call("backlog_show", { domain, id: "i1" }));
      expect(stored.item).toMatchObject({ touches: ["repo-a", "repo-b"], due: "2026-12-15" });

      const problem = yield* cliResult(["item", "add", "Invalid", "--due", "2026-02-30"], domain);
      expect(problem).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "refused: due must be a date as YYYY-MM-DD\n",
      });
      expect(yield* run(["item", "add", "Next valid item"])).toBe("added i2: Next valid item\n");
    }),
  );

  it.effect("sets and clears the focus, returning it as Markdown", () =>
    Effect.gen(function* () {
      expect(
        structured(yield* call("backlog_focus", { focusMarkdown: "Shipping the **MCP** repair" })),
      ).toEqual({ focus: "Shipping the **MCP** repair" });
      expect(structured(yield* call("backlog_show", {})).focus).toBe("Shipping the **MCP** repair");
      expect(structured(yield* call("backlog_focus", { clear: true }))).toEqual({ focus: null });
      expect(yield* failure("backlog_focus", {})).toBe(
        "pass exactly one of focusMarkdown or clear",
      );
      expect(yield* failure("backlog_focus", { focusMarkdown: "x", clear: true })).toBe(
        "pass exactly one of focusMarkdown or clear",
      );
    }),
  );

  it.effect("records an ask and its answer with stale-ask protection", () =>
    Effect.gen(function* () {
      const asked = structured(
        yield* call("item_ask", {
          id: "i3",
          questionMarkdown: "Which **transport**?",
          contextMarkdown: "The pilot is stdio today.",
          options: [
            { label: "stdio", detailMarkdown: "Simple, one process per client." },
            { label: "http" },
          ],
          recommendation: "stdio",
          whyMarkdown: "No daemon to run.",
        }),
      );
      expect(asked.status).toBe("waiting-user");
      const ask = asked.ask as { id: string };
      expect(ask).toMatchObject({
        questionMarkdown: "Which **transport**?",
        options: ["stdio", "http"],
        optionDetailsMarkdown: ["Simple, one process per client.", ""],
        rec: "stdio",
        recReasonMarkdown: "No daemon to run.",
      });
      expect(asked.prompt).toBe(
        [
          `Open ask ${ask.id} on i3:`,
          "Question: Which **transport**?",
          "Context: The pilot is stdio today.",
          "Options:",
          "- stdio: Simple, one process per client.",
          "- http",
          "Recommended: stdio, No daemon to run.",
        ].join("\n"),
      );

      const shown = structured(yield* call("backlog_show", {}));
      expect(shown.asks).toEqual([
        {
          record: "i3",
          id: ask.id,
          question: "Which **transport**?",
          context: "The pilot is stdio today.",
          options: [
            { label: "stdio", detail: "Simple, one process per client." },
            { label: "http", detail: null },
          ],
          recommendation: "stdio",
          why: "No daemon to run.",
          discuss: null,
        },
      ]);

      expect(
        yield* failure("item_ask", { id: "i3", questionMarkdown: "x", recommendation: "nope" }),
      ).toBe("--rec nope must be one of the --option values: (none)");
      expect(yield* failure("item_answer", { id: "i3" })).toBe(
        "pass exactly one of answer or answerMarkdown",
      );
      expect(yield* failure("item_answer", { id: "i3", answer: "a", answerMarkdown: "b" })).toBe(
        "pass exactly one of answer or answerMarkdown",
      );

      const stale = yield* failure("item_answer", {
        id: "i3",
        answer: "stdio",
        expectedAsk: JSON.stringify({ id: ask.id, question: "A different question" }),
      });
      expect(stale.length > 0).toBe(true);
      expect(
        (structured(yield* call("backlog_show", { id: "i3" })).item as { status: string }).status,
      ).toBe("waiting-user");

      const answered = structured(
        yield* call("item_answer", {
          id: "i3",
          answer: "stdio",
          noteMarkdown: "Keep it **simple**",
        }),
      );
      expect([answered.status, answered.ask]).toEqual(["answered", null]);
      expect((answered.decided as JsonObject[]).at(-1)).toMatchObject({
        source: "user",
        relayed: true,
      });
      expect(
        (answered.answered as Array<{ answer: string; noteMarkdown: string }>).map((entry) => [
          entry.answer,
          entry.noteMarkdown,
        ]),
      ).toEqual([["stdio", "Keep it **simple**"]]);

      structured(yield* call("item_ask", { id: "i3", questionMarkdown: "Free text?" }));
      const free = structured(
        yield* call("item_answer", { id: "i3", answerMarkdown: "Use `http`", via: "panel" }),
      );
      const history = free.answered as JsonObject[];
      expect([history.at(-1)?.answerMarkdown, history.at(-1)?.relayed]).toEqual([
        "Use `http`",
        undefined,
      ]);

      const detached = yield* connect({ HC_TERMINAL_ID: "" });
      structured(yield* call("item_ask", { id: "i3", questionMarkdown: "Ready?" }));
      const chat = structured(
        yield* callOn(detached, {
          name: "item_answer",
          arguments: { domain: DOMAIN, id: "i3", answer: "Yes", via: "chat" },
        }),
      );
      expect((chat.decided as JsonObject[]).at(-1)?.relayed).toBe(true);
    }),
  );

  it.effect("updates touches, blockers and untouches through item_update", () =>
    Effect.gen(function* () {
      const blocked = structured(
        yield* call("item_update", { id: "i4", blockedBy: ["i3"], untouch: [], touch: ["repo-a"] }),
      );
      expect(blocked.blockedBy).toEqual(["i3"]);
      const cleared = structured(
        yield* call("item_update", { id: "i4", unblock: ["i3"], untouch: ["repo-a"] }),
      );
      expect([cleared.blockedBy ?? [], cleared.touches]).toEqual([[], []]);
      expect(yield* failure("item_update", { id: "i4" })).toBe(
        "pass at least one item update field",
      );
      expect(yield* failure("item_update", { id: "i4", unblock: ["i3"] })).toBe(
        "i4 is not blocked by i3",
      );
    }),
  );

  it.effect("refuses a finding detail missing sections, then closes and promotes findings", () =>
    Effect.gen(function* () {
      const sections = "**What**, **Where**, **Why it matters**, **Suggested fix**";
      expect(
        yield* failure("finding_add", {
          kind: "issue",
          title: "bare",
          detailMarkdown: "no sections",
        }),
      ).toBe(`a finding's detail needs the sections ${sections}; missing ${sections}`);
      expect(
        yield* failure("finding_add", {
          kind: "issue",
          title: "partial",
          detailMarkdown: "**What** a\n**Where** b\n**Why it matters** c",
        }),
      ).toBe(`a finding's detail needs the sections ${sections}; missing **Suggested fix**`);

      const second = structured(
        yield* call("finding_add", {
          kind: "issue",
          title: "Second",
          detailMarkdown: FINDING_DETAIL,
        }),
      );
      const promoted = structured(
        yield* call("finding_promote", { id: "f2", title: "Build adapter" }),
      );
      expect(promoted).toMatchObject({
        item: { title: "Build adapter", status: "open" },
        finding: {
          id: "f2",
          status: "acted",
          outcome: `promoted to ${(promoted.item as { id: string }).id}`,
        },
      });
      const closed = structured(
        yield* call("finding_close", {
          id: second.id as string,
          outcomeMarkdown: "Not worth it.",
          dismissed: true,
        }),
      );
      expect([closed.status, closed.outcomeMarkdown]).toEqual(["dismissed", "Not worth it."]);
      expect(
        yield* failure("finding_close", { id: second.id as string, outcomeMarkdown: "again" }),
      ).toBe(`${second.id} is already dismissed`);
      expect(yield* failure("finding_promote", { id: "f99" })).toBe("no finding f99 in mcp-spike");

      const open = structured(yield* call("backlog_show", {}));
      expect(open.findings).toEqual([]);
      const all = structured(yield* call("backlog_show", { done: true }));
      expect((all.findings as Array<{ id: string }>).map(({ id }) => id)).toEqual([
        "f2",
        second.id as string,
      ]);
    }),
  );

  it.effect("lists retros through retro_list and refuses closing an unknown one", () =>
    Effect.gen(function* () {
      expect(structured(yield* call("retro_list", {}))).toEqual({ domain: DOMAIN, retros: [] });
      expect(structured(yield* call("retro_list", { done: true }))).toEqual({
        domain: DOMAIN,
        retros: [],
      });
      expect(yield* failure("retro_close", { id: "r1", outcomeMarkdown: "done" })).toBe(
        "no retro r1 in mcp-spike",
      );
    }),
  );

  it.effect("lists policies through policy_list and the policies flag", () =>
    Effect.gen(function* () {
      expect(structured(yield* call("policy_list", {}))).toEqual({ domain: DOMAIN, policies: [] });
      yield* cliRun(["backlog", "policy", "add", "--md", "Prefer **small** commits"]);
      const listed = structured(yield* call("policy_list", {}));
      expect(listed).toEqual({
        domain: DOMAIN,
        policies: [
          {
            id: "p1",
            at: (listed.policies as Array<{ at: string }>)[0]?.at,
            wiki: null,
            markdown: "Prefer **small** commits",
          },
        ],
      });
      const shown = structured(yield* call("backlog_show", { policies: true }));
      expect(
        (shown.policies as Array<{ markdown: string }>).map(({ markdown }) => markdown),
      ).toEqual(["Prefer **small** commits"]);
      expect(Object.hasOwn(structured(yield* call("backlog_show", {})), "policies")).toBe(false);
    }),
  );

  it.effect("returns the CLI's refusal when the domain cannot be resolved", () =>
    Effect.gen(function* () {
      const detached = yield* connect({ HC_TERMINAL_ID: "" });
      const refusal = yield* callOn(detached, { name: "backlog_show", arguments: {} });
      expect(refusal.isError).toBe(true);
      expect((refusal.content as Array<{ text: string }>)[0]?.text).toBe(
        "HC_TERMINAL_ID is unset: run this inside a Herdr terminal",
      );
      const writeRefusal = yield* callOn(detached, {
        name: "item_close",
        arguments: { id: "i3", outcomeMarkdown: "x" },
      });
      expect((writeRefusal.content as Array<{ text: string }>)[0]?.text).toBe(
        "a backlog change from outside a Herdr terminal names its domain: pass --domain",
      );
      const named = yield* callOn(detached, {
        name: "backlog_show",
        arguments: { domain: DOMAIN },
      });
      expect(named.isError ?? false).toBe(false);
    }),
  );

  it.effect(
    "refuses a malformed PR link and lists the link fields on item_add and item_update",
    () =>
      Effect.gen(function* () {
        const listed = yield* Effect.promise(() => connected().listTools());
        const fieldsOf = (name: string) =>
          Object.keys(
            listed.tools.find((tool) => tool.name === name)?.inputSchema.properties ?? {},
          );
        expect(fieldsOf("item_add").filter((key) => key === "pr")).toEqual(["pr"]);
        expect(fieldsOf("item_update").filter((key) => key.toLowerCase().endsWith("pr"))).toEqual([
          "pr",
          "removePr",
        ]);
        const refusal = yield* callOn(connected(), {
          name: "item_add",
          arguments: { title: "Linked", pr: ["not a ref"] },
        });
        expect([refusal.isError, (refusal.content as Array<{ text: string }>)[0]?.text]).toEqual([
          true,
          '--pr "not a ref" must look like host/owner/repo#number',
        ]);
      }),
  );

  it.effect("asks and answers on findings with the CLI's validation and stale-ask protection", () =>
    Effect.gen(function* () {
      const finding = structured(
        yield* call("finding_add", {
          kind: "issue",
          title: "Askable",
          detailMarkdown: FINDING_DETAIL,
        }),
      );
      const id = finding.id as string;
      expect(id.startsWith("f")).toBe(true);
      const asked = structured(
        yield* call("item_ask", {
          id,
          questionMarkdown: "Fix **now**?",
          options: [{ label: "yes" }],
        }),
      );
      expect(asked.status).toBe("open");
      const ask = asked.ask as { id: string };
      expect(asked.prompt).toBe(
        `Open ask ${ask.id} on ${id}:\nQuestion: Fix **now**?\nOptions:\n- yes`,
      );
      expect(yield* failure("item_answer", { id, answer: "yes" })).toBe(
        "a finding answer needs askId",
      );
      expect(
        yield* failure("item_answer", { id, answer: "yes", askId: ask.id, noteMarkdown: "n" }),
      ).toBe("a finding answer takes answer and askId only, not answerMarkdown or noteMarkdown");
      expect(
        (yield* failure("item_answer", {
          id,
          answer: "yes",
          askId: ask.id,
          expectedAsk: JSON.stringify({ id: ask.id, question: "Other" }),
        })).length > 0,
      ).toBe(true);
      expect(yield* failure("item_answer", { id, answer: "Drop\nnow", askId: ask.id })).toBe(
        "answer must be one line",
      );
      const answered = structured(
        yield* call("item_answer", { id, answer: "Drop", askId: ask.id }),
      );
      expect(
        (answered.answered as JsonObject[]).map(({ answer, relayed }) => [answer, relayed]),
      ).toEqual([["Drop", true]]);

      const second = structured(yield* call("item_ask", { id, questionMarkdown: "When?" }));
      const secondAsk = second.ask as { id: string };
      const panel = JSON.parse(
        yield* cliRun([
          "finding",
          "answer",
          id,
          "--ask-id",
          secondAsk.id,
          "--answer",
          "Now",
          "--via",
          "panel",
          "--json",
        ]),
      ) as JsonObject;
      expect(
        (panel.answered as JsonObject[]).map(({ answer, relayed }) => [answer, relayed]),
      ).toEqual([
        ["Drop", true],
        ["Now", undefined],
      ]);
    }),
  );

  it.effect("classifies CLI item answers by the target domain and honors both via overrides", () =>
    Effect.gen(function* () {
      const item = yield* cliAdd("Relay test");
      const id = item.id as string;
      const scenarios = [
        { terminal: undefined, flags: [], relayed: true },
        { terminal: "", flags: [], relayed: undefined },
        { terminal: "other-coordinator", flags: [], relayed: undefined },
        { terminal: undefined, flags: ["--via", "panel"], relayed: undefined },
        { terminal: "", flags: ["--via", "chat"], relayed: true },
      ];
      for (const { terminal, flags, relayed } of scenarios) {
        const asked = structured(yield* call("item_ask", { id, questionMarkdown: "Ready?" }));
        const ask = asked.ask as { id: string };
        const answered = JSON.parse(
          yield* cliRun(
            ["item", "answer", id, "Yes", "--ask-id", ask.id, "--json", ...flags],
            DOMAIN,
            terminal,
          ),
        ) as JsonObject;
        const decision = (answered.decided as JsonObject[]).at(-1);
        expect([answered.status, answered.ask, decision?.source, decision?.relayed]).toEqual([
          "answered",
          null,
          "user",
          relayed,
        ]);
      }
    }),
  );

  it.effect("shares the status-only rule and record-kind check with the CLI item update", () =>
    Effect.gen(function* () {
      const outside = yield* connect({ HC_TERMINAL_ID: "" });
      const outsideCall = (name: string, args: JsonObject) =>
        callOn(outside, { name, arguments: args });
      const outsideFailure = (name: string, args: JsonObject) =>
        Effect.map(
          outsideCall(name, args),
          (result) => (result.content as Array<{ text: string }>)[0]?.text ?? "",
        );
      const id = (yield* cliAdd("Status-only parity")).id as string;

      // A status alone from outside a terminal goes through both front ends.
      const viaMcp = structured(
        yield* outsideCall("item_update", { domain: DOMAIN, id, status: "parked" }),
      );
      expect(viaMcp.status).toBe("parked");
      const viaCli = JSON.parse(
        yield* cliRun(["item", "update", id, "--status", "building", "--json"], DOMAIN, ""),
      ) as JsonObject;
      expect(viaCli.status).toBe("building");

      // Anything beyond the status, or a status outside the allowed set, is refused alike.
      const refusals = [
        {
          mcp: { domain: DOMAIN, id, status: "building", touch: ["repo-a"] },
          cli: ["--status", "building", "--touch", "repo-a"],
          exitCode: 2,
        },
        { mcp: { domain: DOMAIN, id, status: "done" }, cli: ["--status", "done"], exitCode: 1 },
      ];
      for (const { mcp, cli: flags, exitCode } of refusals) {
        const refused = yield* cliResult(["item", "update", id, ...flags], DOMAIN, "");
        expect(refused.exitCode).toBe(exitCode);
        expect(refused.stderr).toContain(yield* outsideFailure("item_update", mcp));
      }

      // A finding id gets the CLI's kind refusal, from inside and outside a terminal.
      const findingId = structured(
        yield* call("finding_add", {
          kind: "issue",
          title: "Kind check",
          detailMarkdown: FINDING_DETAIL,
        }),
      ).id as string;
      const kindRefusal = yield* cliResult(
        ["item", "update", findingId, "--status", "building"],
        DOMAIN,
        "",
      );
      const kindMessage = `${findingId} is a finding; use coordinate finding edit ${findingId} --title "<title>"`;
      expect([kindRefusal.exitCode, kindRefusal.stderr]).toEqual([1, `refused: ${kindMessage}\n`]);
      expect(
        yield* outsideFailure("item_update", { domain: DOMAIN, id: findingId, status: "building" }),
      ).toBe(kindMessage);
      expect(yield* failure("item_update", { id: findingId, status: "building" })).toBe(
        kindMessage,
      );
    }),
  );

  // The real entry point over stdio, as Claude Code starts it: one smoke test.
  it("serves the tools over stdio from its entry point", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: sandbox.env,
      stderr: "inherit",
    });
    const stdio = new Client({ name: "coordinate-mcp-smoke", version: "0.2.0" });
    await stdio.connect(transport);
    try {
      const shown = structured(
        await stdio.callTool({ name: "retro_list", arguments: { domain: DOMAIN } }),
      );
      expect(shown).toEqual({ domain: DOMAIN, retros: [] });
    } finally {
      await stdio.close();
    }
  });
});
