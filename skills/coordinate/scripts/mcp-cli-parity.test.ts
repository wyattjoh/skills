import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, ConfigProvider } from "effect";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { cli, stubDocs, stubProc } from "./lib/cli-fixture.ts";
import { envProvider } from "./lib/cli-runtime.ts";
import { cliEnv, removeAfterAll, tempDir } from "./lib/fixture.ts";
import { createCoordinateMcpServer, type McpRuntime } from "./mcp-server.ts";

// Each MCP tool and the CLI leaf command it adapts. The CLI stays canonical: a tool without a
// leaf here, or a leaf that no longer parses, fails this test.
const CLI_LEAF_OF_TOOL: Record<string, string[]> = {
  backlog_focus: ["backlog", "focus"],
  backlog_show: ["backlog", "show"],
  finding_add: ["finding", "add"],
  finding_close: ["finding", "close"],
  finding_promote: ["finding", "promote"],
  item_add: ["item", "add"],
  item_answer: ["item", "answer"],
  item_ask: ["ask"],
  item_close: ["item", "close"],
  item_update: ["item", "update"],
  policy_list: ["backlog", "policy", "ls"],
  retro_close: ["retro", "close"],
  retro_list: ["retro", "list"],
  status: ["status"],
};

const made = removeAfterAll();

describe("MCP tools and CLI leaves", () => {
  it.effect("every MCP tool maps to a CLI leaf whose help renders", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-mcp-parity-");
      made.push(state);
      const env = cliEnv(state, {}, undefined, {});
      const runtime: McpRuntime = (effect) =>
        effect.pipe(
          Effect.provide(Layer.merge(stubProc(env), stubDocs(env))),
          Effect.provideService(ConfigProvider.ConfigProvider, envProvider(env)),
        );
      const listed = yield* Effect.promise(async () => {
        const server = createCoordinateMcpServer(runtime);
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        const client = new Client({ name: "coordinate-mcp-parity-test", version: "0.0.0" });
        await client.connect(clientTransport);
        const tools = await client.listTools();
        await client.close();
        return tools.tools.map(({ name }) => name).toSorted();
      });
      expect(listed).toEqual(Object.keys(CLI_LEAF_OF_TOOL).toSorted());
      const helps = yield* Effect.forEach(Object.values(CLI_LEAF_OF_TOOL), (leaf) =>
        Effect.map(cli([...leaf, "--help"], env), ({ exit, stdout }) => ({
          leaf: leaf.join(" "),
          exit,
          first: stdout.split("\n")[0],
        })),
      );
      expect(helps.map(({ exit, first }) => [exit, first])).toEqual(
        helps.map(() => [0, "DESCRIPTION"]),
      );
    }),
  );
});
