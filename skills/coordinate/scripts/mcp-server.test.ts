import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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

const cliAdd = async (
  title: string,
  configPath: string,
  hcPath: string,
  root: string,
): Promise<JsonObject> => {
  const child = Bun.spawn(
    [process.execPath, CLI_PATH, "item", "add", "--domain", DOMAIN, "--json", title],
    {
      cwd: process.cwd(),
      env: childEnvironment({
        COORDINATE_CONFIG: configPath,
        COORDINATE_HC: hcPath,
        HC_TERMINAL_ID: "mcp-spike-coordinator",
        HOME: join(root, "home"),
        XDG_STATE_HOME: join(root, "xdg-state"),
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`coordinate CLI item add exited ${exitCode}: ${stderr}`);
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("coordinate CLI item add did not return a JSON object");
  return parsed as JsonObject;
};

describe("coordinate MCP stdio server", () => {
  let root = "";
  let configPath = "";
  let hcPath = "";
  let client: Client | undefined;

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
    useStateBackend(loaded);
    await Effect.runPromise(createDocument(loaded, DOMAIN));

    hcPath = join(root, "hc");
    writeFileSync(
      hcPath,
      [
        "#!/usr/bin/env bun",
        "const args = process.argv.slice(2);",
        'if (args[0] === "get") {',
        '  console.log(JSON.stringify({ address: args[1], labels: { "fleet.role": "coordinator", "fleet.domain": "mcp-spike" } }));',
        "} else {",
        "  console.log(JSON.stringify({ terminals: [] }));",
        "}",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(hcPath, 0o755);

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
      }),
      stderr: "inherit",
    });
    client = new Client({ name: "coordinate-mcp-test", version: "0.1.0" });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });

  it("serves typed tools through the official SDK client and shares the CLI's state operations", async () => {
    const connected = client;
    expect(connected).toBeDefined();
    if (!connected) throw new Error("MCP client was not connected");

    const listed = await connected.listTools();
    expect(listed.tools.map(({ name }) => name).toSorted()).toEqual([
      "backlog_show",
      "finding_add",
      "item_add",
      "item_close",
      "item_update",
      "status",
    ]);
    expect(listed.tools.find(({ name }) => name === "finding_add")?.inputSchema).toMatchObject({
      properties: {
        detailMarkdown: { type: "string" },
        domain: { type: "string" },
        kind: { enum: ["issue", "opportunity"] },
        title: { type: "string" },
      },
    });

    const empty = structured(
      await connected.callTool({ name: "backlog_show", arguments: { domain: DOMAIN } }),
    );
    expect(empty.domain).toBe(DOMAIN);
    expect(empty.items).toEqual([]);

    const status = structured(
      await connected.callTool({ name: "status", arguments: { domain: DOMAIN } }),
    );
    expect(status).toEqual({ domain: DOMAIN, delegates: [], ended: [] });

    const addedItem = structured(
      await connected.callTool({
        name: "item_add",
        arguments: { domain: DOMAIN, title: "Check MCP flow" },
      }),
    );
    expect(addedItem.id).toBe("i1");
    expect(addedItem.title).toBe("Check MCP flow");

    const updatedItem = structured(
      await connected.callTool({
        name: "item_update",
        arguments: {
          domain: DOMAIN,
          id: "i1",
          status: "building",
          decisions: ["Keep **Markdown** intact"],
          touch: ["skills/coordinate"],
        },
      }),
    );
    expect(updatedItem.status).toBe("building");
    expect(updatedItem.decided).toHaveLength(1);
    expect((updatedItem.decided as Array<{ markdown: string }>)[0]?.markdown).toBe(
      "Keep **Markdown** intact",
    );

    const finding = structured(
      await connected.callTool({
        name: "finding_add",
        arguments: {
          domain: DOMAIN,
          kind: "opportunity",
          title: "Add MCP adapter",
          detailMarkdown:
            "**What**: optional adapter\n**Where**: skills/coordinate\n**Why it matters**: typed calls\n**Suggested fix**: keep the CLI",
          from: "i1",
        },
      }),
    );
    expect(finding.id).toBe("f2");
    expect(finding.from).toBe("i1");

    const closedItem = structured(
      await connected.callTool({
        name: "item_close",
        arguments: {
          domain: DOMAIN,
          id: "i1",
          outcomeMarkdown: "Verified through MCP.",
        },
      }),
    );
    expect(closedItem.status).toBe("done");

    const [mcpAdded, cliAdded] = await Promise.all([
      connected.callTool({
        name: "item_add",
        arguments: { domain: DOMAIN, title: "Concurrent MCP write" },
      }),
      cliAdd("Concurrent CLI write", configPath, hcPath, root),
    ]);
    expect([cliAdded.id, structured(mcpAdded).id].toSorted()).toEqual(["i3", "i4"]);

    const finalBacklog = structured(
      await connected.callTool({ name: "backlog_show", arguments: { domain: DOMAIN } }),
    );
    expect((finalBacklog.items as Array<{ status: string }>)[0]?.status).toBe("done");
    expect(finalBacklog.items).toHaveLength(3);
    expect(finalBacklog.findings).toHaveLength(1);
  });
});
