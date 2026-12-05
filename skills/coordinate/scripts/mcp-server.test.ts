import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Effect } from "effect";
import { createDocument } from "./lib/backlog-doc.ts";
import { loadConfig } from "./lib/config.ts";
import { useStateBackend } from "./lib/state.ts";
import { coordinateLayer } from "./coordinate.ts";

const DOMAIN = "mcp-spike";
const CLI_PATH = fileURLToPath(new URL("./coordinate.ts", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("./mcp-server.ts", import.meta.url));

type JsonObject = Record<string, unknown>;

const structured = (result: Awaited<ReturnType<Client["callTool"]>>): JsonObject => {
  expect(result.isError ?? false).toBe(false);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as JsonObject;
};

const childEnvironment = (overrides: Record<string, string>): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...overrides };
};

const cliResult = async (
  args: string[],
  configPath: string,
  hcPath: string,
  root: string,
  domain = DOMAIN,
  terminal = "mcp-spike-coordinator",
) => {
  const child = Bun.spawn([process.execPath, CLI_PATH, ...args, "--domain", domain], {
    cwd: process.cwd(),
    env: childEnvironment({
      COORDINATE_CONFIG: configPath,
      COORDINATE_HC: hcPath,
      HC_TERMINAL_ID: terminal,
      HOME: join(root, "home"),
      XDG_STATE_HOME: join(root, "xdg-state"),
    }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

const cliRun = async (...params: Parameters<typeof cliResult>): Promise<string> => {
  const { exitCode, stdout, stderr } = await cliResult(...params);
  if (exitCode !== 0)
    throw new Error(`coordinate CLI ${params[0].join(" ")} exited ${exitCode}: ${stderr}`);
  return stdout;
};

const cliAdd = async (
  title: string,
  configPath: string,
  hcPath: string,
  root: string,
): Promise<JsonObject> => {
  const parsed: unknown = JSON.parse(
    await cliRun(["item", "add", "--json", title], configPath, hcPath, root),
  );
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("coordinate CLI item add did not return a JSON object");
  return parsed as JsonObject;
};

describe("coordinate MCP stdio server", () => {
  let root = "";
  let configPath = "";
  let hcPath = "";
  let client: Client | undefined;

  // Every spawned server gets an explicit environment with sandboxed state and home directories.
  const connect = async (overrides: Record<string, string>): Promise<Client> => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      cwd: process.cwd(),
      env: childEnvironment({
        COORDINATE_CONFIG: configPath,
        COORDINATE_HC: hcPath,
        HC_TERMINAL_ID: "mcp-spike-coordinator",
        HOME: join(root, "home"),
        XDG_STATE_HOME: join(root, "xdg-state"),
        ...overrides,
      }),
      stderr: "inherit",
    });
    const connecting = new Client({ name: "coordinate-mcp-test", version: "0.2.0" });
    await connecting.connect(transport);
    return connecting;
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "coordinate-mcp-"));
    configPath = join(root, "config.json");
    const config = {
      state_dir: join(root, "state"),
      backlog_dir: join(root, "backlogs"),
    };
    mkdirSync(root, { recursive: true });
    writeFileSync(configPath, JSON.stringify(config));

    const configEffect = loadConfig(configPath);
    const loaded = await Effect.runPromise(configEffect);
    await Effect.runPromise(useStateBackend(loaded).pipe(Effect.provide(coordinateLayer)));
    await Effect.runPromise(createDocument(loaded, DOMAIN));

    hcPath = join(root, "hc");
    writeFileSync(
      hcPath,
      [
        "#!/usr/bin/env bun",
        "const args = process.argv.slice(2);",
        'if (args[0] === "get") {',
        '  const domain = args[1] === "other-coordinator" ? "other" : "mcp-spike";',
        '  console.log(JSON.stringify({ address: args[1], labels: { "fleet.role": "coordinator", "fleet.domain": domain } }));',
        "} else {",
        "  console.log(JSON.stringify({ terminals: [] }));",
        "}",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(hcPath, 0o755);

    client = await connect({});
  });

  afterAll(async () => {
    await client?.close();
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });

  const connected = (): Client => {
    if (!client) throw new Error("MCP client was not connected");
    return client;
  };

  const call = (name: string, args: JsonObject) => connected().callTool({ name, arguments: args });

  const failure = async (name: string, args: JsonObject): Promise<string> => {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    return (result.content as Array<{ text: string }>)[0]?.text ?? "";
  };

  const FINDING_DETAIL =
    "**What**: optional adapter\n**Where**: skills/coordinate\n**Why it matters**: typed calls\n**Suggested fix**: keep the CLI";

  it("lists every tool with a described, optional domain and described fields", async () => {
    const listed = await connected().listTools();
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
  });

  it("serves the original flow with the domain defaulted from the terminal label", async () => {
    const empty = structured(await call("backlog_show", {}));
    expect(empty).toEqual({ domain: DOMAIN, focus: null, items: [], findings: [], asks: [] });

    expect(structured(await call("status", {}))).toEqual({
      domain: DOMAIN,
      delegates: [],
      endedCount: 0,
    });
    expect(structured(await call("status", { ended: true }))).toEqual({
      domain: DOMAIN,
      delegates: [],
      ended: [],
    });

    const addedItem = structured(await call("item_add", { title: "Check MCP flow" }));
    expect(addedItem.id).toBe("i1");
    expect(addedItem.title).toBe("Check MCP flow");

    const updatedItem = structured(
      await call("item_update", {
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
      await call("finding_add", {
        kind: "opportunity",
        title: "Add MCP adapter",
        detailMarkdown: FINDING_DETAIL,
        from: "i1",
      }),
    );
    expect(finding.id).toBe("f2");
    expect(finding.from).toBe("i1");

    const closedItem = structured(
      await call("item_close", { id: "i1", outcomeMarkdown: "Verified through MCP." }),
    );
    expect(closedItem.status).toBe("done");

    const [mcpAdded, cliAdded] = await Promise.all([
      call("item_add", { domain: DOMAIN, title: "Concurrent MCP write" }),
      cliAdd("Concurrent CLI write", configPath, hcPath, root),
    ]);
    expect([cliAdded.id, structured(mcpAdded).id].toSorted()).toEqual(["i3", "i4"]);
  });

  it("shapes backlog_show: open records by default, done adds closed ones, id reads one", async () => {
    const open = structured(await call("backlog_show", {}));
    expect(Object.keys(open).toSorted()).toEqual(["asks", "domain", "findings", "focus", "items"]);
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

    const withDone = structured(await call("backlog_show", { done: true }));
    expect((withDone.items as Array<{ id: string }>).map(({ id }) => id)).toEqual([
      "i1",
      "i3",
      "i4",
    ]);

    const one = structured(await call("backlog_show", { id: "i1", done: true }));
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

    const oneFinding = structured(await call("backlog_show", { id: "f2" }));
    expect(oneFinding.kind).toBe("finding");
    expect((oneFinding.finding as { detail: string }).detail).toBe(FINDING_DETAIL);

    expect(await failure("backlog_show", { id: "i99" })).toBe(
      "no item or finding i99 in mcp-spike; pass done to include closed ones",
    );
  });

  it("infers CLI ask kinds from i3 and f2 and refuses a contradictory kind", async () => {
    const domain = "ask-cli";
    await Effect.runPromise(
      createDocument(await Effect.runPromise(loadConfig(configPath)), domain),
    );
    const run = (args: string[]) => cliRun(args, configPath, hcPath, root, domain);
    await run(["item", "add", "Seed item"]);
    await run(["finding", "add", "Seed finding", "--kind", "issue", "--detail-md", FINDING_DETAIL]);
    await run(["item", "add", "Askable item"]);

    const problem = await cliResult(
      ["ask", "i3", "--kind", "finding", "--question", "Contradictory?"],
      configPath,
      hcPath,
      root,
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
      const output = await run(["ask", id, "--question", question]);
      const backlog = structured(await call("backlog_show", { domain }));
      const record = (backlog[id === "i3" ? "items" : "findings"] as JsonObject[]).find(
        (entry) => entry.id === id,
      );
      expect(record).toMatchObject({ id, status });
      expect(output).toContain(`Question: ${question}\n`);
    }

    // The docs put both a Discuss request and the final answer in the label position.
    const record = structured(await call("backlog_show", { domain, id: "i3" }));
    const [askId] = (record.asks as Array<{ id: string }>).map(({ id }) => id);
    if (askId === undefined) throw new Error("i3 has no open ask");
    await run(["item", "answer", "i3", "Discuss: I'd like context", "--ask-id", askId]);
    const discussed = structured(await call("backlog_show", { domain, id: "i3" }));
    expect(discussed.item).toMatchObject({ status: "waiting-user", openAsks: [askId] });
    await run(["item", "answer", "i3", "Push", "--ask-id", askId]);
    const answered = structured(await call("backlog_show", { domain, id: "i3" }));
    expect(answered.item).toMatchObject({ status: "answered", openAsks: [] });
  });

  it("sets touched repos and the final repeated due date when the CLI adds an item", async () => {
    const domain = "add-cli";
    await Effect.runPromise(
      createDocument(await Effect.runPromise(loadConfig(configPath)), domain),
    );
    const run = (args: string[]) => cliRun(args, configPath, hcPath, root, domain);
    const added = JSON.parse(
      await run([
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
    const stored = structured(await call("backlog_show", { domain, id: "i1" }));
    expect(stored.item).toMatchObject({ touches: ["repo-a", "repo-b"], due: "2026-12-15" });

    const problem = await cliResult(
      ["item", "add", "Invalid", "--due", "2026-02-30"],
      configPath,
      hcPath,
      root,
      domain,
    );
    expect(problem).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "refused: due must be a date as YYYY-MM-DD\n",
    });
    expect(await run(["item", "add", "Next valid item"])).toBe("added i2: Next valid item\n");
  });

  it("sets and clears the focus, returning it as Markdown", async () => {
    expect(
      structured(await call("backlog_focus", { focusMarkdown: "Shipping the **MCP** repair" })),
    ).toEqual({ focus: "Shipping the **MCP** repair" });
    expect(structured(await call("backlog_show", {})).focus).toBe("Shipping the **MCP** repair");
    expect(structured(await call("backlog_focus", { clear: true }))).toEqual({ focus: null });
    expect(await failure("backlog_focus", {})).toBe("pass exactly one of focusMarkdown or clear");
    expect(await failure("backlog_focus", { focusMarkdown: "x", clear: true })).toBe(
      "pass exactly one of focusMarkdown or clear",
    );
  });

  it("records an ask and its answer with stale-ask protection", async () => {
    const asked = structured(
      await call("item_ask", {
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

    const shown = structured(await call("backlog_show", {}));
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
      await failure("item_ask", { id: "i3", questionMarkdown: "x", recommendation: "nope" }),
    ).toBe("--rec nope must be one of the --option values: (none)");
    expect(await failure("item_answer", { id: "i3" })).toBe(
      "pass exactly one of answer or answerMarkdown",
    );
    expect(await failure("item_answer", { id: "i3", answer: "a", answerMarkdown: "b" })).toBe(
      "pass exactly one of answer or answerMarkdown",
    );

    const stale = await failure("item_answer", {
      id: "i3",
      answer: "stdio",
      expectedAsk: JSON.stringify({ id: ask.id, question: "A different question" }),
    });
    expect(stale.length > 0).toBe(true);
    expect(
      (structured(await call("backlog_show", { id: "i3" })).item as { status: string }).status,
    ).toBe("waiting-user");

    const answered = structured(
      await call("item_answer", { id: "i3", answer: "stdio", noteMarkdown: "Keep it **simple**" }),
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

    structured(await call("item_ask", { id: "i3", questionMarkdown: "Free text?" }));
    const free = structured(
      await call("item_answer", { id: "i3", answerMarkdown: "Use `http`", via: "panel" }),
    );
    const history = free.answered as JsonObject[];
    expect([history.at(-1)?.answerMarkdown, history.at(-1)?.relayed]).toEqual([
      "Use `http`",
      undefined,
    ]);

    const detached = await connect({ HC_TERMINAL_ID: "" });
    try {
      structured(await call("item_ask", { id: "i3", questionMarkdown: "Ready?" }));
      const chat = structured(
        await detached.callTool({
          name: "item_answer",
          arguments: { domain: DOMAIN, id: "i3", answer: "Yes", via: "chat" },
        }),
      );
      expect((chat.decided as JsonObject[]).at(-1)?.relayed).toBe(true);
    } finally {
      await detached.close();
    }
  });

  it("updates touches, blockers and untouches through item_update", async () => {
    const blocked = structured(
      await call("item_update", { id: "i4", blockedBy: ["i3"], untouch: [], touch: ["repo-a"] }),
    );
    expect(blocked.blockedBy).toEqual(["i3"]);
    const cleared = structured(
      await call("item_update", { id: "i4", unblock: ["i3"], untouch: ["repo-a"] }),
    );
    expect([cleared.blockedBy ?? [], cleared.touches]).toEqual([[], []]);
    expect(await failure("item_update", { id: "i4" })).toBe("pass at least one item update field");
    expect(await failure("item_update", { id: "i4", unblock: ["i3"] })).toBe(
      "i4 is not blocked by i3",
    );
  });

  it("refuses a finding detail missing sections, then closes and promotes findings", async () => {
    const sections = "**What**, **Where**, **Why it matters**, **Suggested fix**";
    expect(
      await failure("finding_add", { kind: "issue", title: "bare", detailMarkdown: "no sections" }),
    ).toBe(`a finding's detail needs the sections ${sections}; missing ${sections}`);
    expect(
      await failure("finding_add", {
        kind: "issue",
        title: "partial",
        detailMarkdown: "**What** a\n**Where** b\n**Why it matters** c",
      }),
    ).toBe(`a finding's detail needs the sections ${sections}; missing **Suggested fix**`);

    const second = structured(
      await call("finding_add", { kind: "issue", title: "Second", detailMarkdown: FINDING_DETAIL }),
    );
    const promoted = structured(
      await call("finding_promote", { id: "f2", title: "Build adapter" }),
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
      await call("finding_close", {
        id: second.id as string,
        outcomeMarkdown: "Not worth it.",
        dismissed: true,
      }),
    );
    expect([closed.status, closed.outcomeMarkdown]).toEqual(["dismissed", "Not worth it."]);
    expect(
      await failure("finding_close", { id: second.id as string, outcomeMarkdown: "again" }),
    ).toBe(`${second.id} is already dismissed`);
    expect(await failure("finding_promote", { id: "f99" })).toBe("no finding f99 in mcp-spike");

    const open = structured(await call("backlog_show", {}));
    expect(open.findings).toEqual([]);
    const all = structured(await call("backlog_show", { done: true }));
    expect((all.findings as Array<{ id: string }>).map(({ id }) => id)).toEqual([
      "f2",
      second.id as string,
    ]);
  });

  it("lists retros through retro_list and refuses closing an unknown one", async () => {
    expect(structured(await call("retro_list", {}))).toEqual({ domain: DOMAIN, retros: [] });
    expect(structured(await call("retro_list", { done: true }))).toEqual({
      domain: DOMAIN,
      retros: [],
    });
    expect(await failure("retro_close", { id: "r1", outcomeMarkdown: "done" })).toBe(
      "no retro r1 in mcp-spike",
    );
  });

  it("lists policies through policy_list and the policies flag", async () => {
    expect(structured(await call("policy_list", {}))).toEqual({ domain: DOMAIN, policies: [] });
    await cliRun(
      ["backlog", "policy", "add", "--md", "Prefer **small** commits"],
      configPath,
      hcPath,
      root,
    );
    const listed = structured(await call("policy_list", {}));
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
    const shown = structured(await call("backlog_show", { policies: true }));
    expect((shown.policies as Array<{ markdown: string }>).map(({ markdown }) => markdown)).toEqual(
      ["Prefer **small** commits"],
    );
    expect(Object.hasOwn(structured(await call("backlog_show", {})), "policies")).toBe(false);
  });

  it("returns the CLI's refusal when the domain cannot be resolved", async () => {
    const detached = await connect({ HC_TERMINAL_ID: "" });
    try {
      const refusal = await detached.callTool({ name: "backlog_show", arguments: {} });
      expect(refusal.isError).toBe(true);
      expect((refusal.content as Array<{ text: string }>)[0]?.text).toBe(
        "HC_TERMINAL_ID is unset: run this inside a Herdr terminal",
      );
      const writeRefusal = await detached.callTool({
        name: "item_close",
        arguments: { id: "i3", outcomeMarkdown: "x" },
      });
      expect((writeRefusal.content as Array<{ text: string }>)[0]?.text).toBe(
        "a backlog change from outside a Herdr terminal names its domain: pass --domain",
      );
      const named = await detached.callTool({
        name: "backlog_show",
        arguments: { domain: DOMAIN },
      });
      expect(named.isError ?? false).toBe(false);
    } finally {
      await detached.close();
    }
  });

  it("asks and answers on findings with the CLI's validation and stale-ask protection", async () => {
    const finding = structured(
      await call("finding_add", {
        kind: "issue",
        title: "Askable",
        detailMarkdown: FINDING_DETAIL,
      }),
    );
    const id = finding.id as string;
    expect(id.startsWith("f")).toBe(true);
    const asked = structured(
      await call("item_ask", { id, questionMarkdown: "Fix **now**?", options: [{ label: "yes" }] }),
    );
    expect(asked.status).toBe("open");
    const ask = asked.ask as { id: string };
    expect(asked.prompt).toBe(
      `Open ask ${ask.id} on ${id}:\nQuestion: Fix **now**?\nOptions:\n- yes`,
    );
    expect(await failure("item_answer", { id, answer: "yes" })).toBe(
      "a finding answer needs askId",
    );
    expect(
      await failure("item_answer", { id, answer: "yes", askId: ask.id, noteMarkdown: "n" }),
    ).toBe("a finding answer takes answer and askId only, not answerMarkdown or noteMarkdown");
    expect(
      (
        await failure("item_answer", {
          id,
          answer: "yes",
          askId: ask.id,
          expectedAsk: JSON.stringify({ id: ask.id, question: "Other" }),
        })
      ).length > 0,
    ).toBe(true);
    expect(await failure("item_answer", { id, answer: "Drop\nnow", askId: ask.id })).toBe(
      "answer must be one line",
    );
    const answered = structured(await call("item_answer", { id, answer: "Drop", askId: ask.id }));
    expect(
      (answered.answered as JsonObject[]).map(({ answer, relayed }) => [answer, relayed]),
    ).toEqual([["Drop", true]]);

    const second = structured(await call("item_ask", { id, questionMarkdown: "When?" }));
    const secondAsk = second.ask as { id: string };
    const panel = JSON.parse(
      await cliRun(
        [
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
        ],
        configPath,
        hcPath,
        root,
      ),
    ) as JsonObject;
    expect(
      (panel.answered as JsonObject[]).map(({ answer, relayed }) => [answer, relayed]),
    ).toEqual([
      ["Drop", true],
      ["Now", undefined],
    ]);
  });

  it("classifies CLI item answers by the target domain and honors both via overrides", async () => {
    const item = await cliAdd("Relay test", configPath, hcPath, root);
    const id = item.id as string;
    const scenarios = [
      { terminal: undefined, flags: [], relayed: true },
      { terminal: "", flags: [], relayed: undefined },
      { terminal: "other-coordinator", flags: [], relayed: undefined },
      { terminal: undefined, flags: ["--via", "panel"], relayed: undefined },
      { terminal: "", flags: ["--via", "chat"], relayed: true },
    ];
    for (const { terminal, flags, relayed } of scenarios) {
      const asked = structured(await call("item_ask", { id, questionMarkdown: "Ready?" }));
      const ask = asked.ask as { id: string };
      const answered = JSON.parse(
        await cliRun(
          ["item", "answer", id, "Yes", "--ask-id", ask.id, "--json", ...flags],
          configPath,
          hcPath,
          root,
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
  });
});
