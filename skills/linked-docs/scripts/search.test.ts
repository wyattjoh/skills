import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpFetch } from "./model-cache.ts";
import { runSearchCli } from "./search.ts";
import { runCli } from "./testing.ts";

const MISSING_KEY =
  "TYPESAFE_API_KEY is required; run this script through varlock with the skill's .env.schema. Use --inspect-index to test parsing without a key.\n";

/**
 * A TypeSafe endpoint and docs site in one: `noul` scores each excerpt, and `calls` counts model
 * requests.
 */
const fakeSite = (noul: (excerpt: string) => number) => {
  const site = {
    calls: 0,
    fetch: async (url: string, init: RequestInit) => {
      if (url !== "https://api.typesafe.ai/v1/systemone")
        return new Response(
          url.endsWith("llms.txt")
            ? "# Docs\n- [Settings](settings.md)"
            : "Opening\n\n# Settings\nbinary path arguments",
        );
      site.calls++;
      const body = JSON.parse(String(init.body));
      const question = body.questions.result;
      const keys = Object.keys(question.criteria ?? {});
      const answer =
        question.type === "choice"
          ? {
              type: "choice",
              probabilities: Object.fromEntries(keys.map((key) => [key, 1 / keys.length])),
            }
          : { type: "noul", noul: noul(body.state.excerpt) };
      return Response.json({
        answers: { result: answer },
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    },
  };
  return site;
};

const search = (
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fakeSite(() => 0).fetch,
) => runCli(runSearchCli(args).pipe(Effect.provideService(HttpFetch, fetcher)), env);

const withCache = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "linked-docs-cli-"))),
    use,
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );

describe("search CLI", () => {
  it.effect("help is usable without credentials", () =>
    Effect.gen(function* () {
      const result = yield* search(["--help"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("--inspect-index");
      expect(result.stdout).toContain("varlock run --path <skill-dir>/ --inject vars");
      expect(result.stderr).toBe("");
    }),
  );

  it.effect("missing credentials fail before document fetching", () =>
    Effect.gen(function* () {
      const site = fakeSite(() => 0);
      let fetched = 0;
      const result = yield* search(
        ["https://docs.example.com/llms.txt", "Question"],
        { TYPESAFE_API_KEY: "" },
        (url, init) => {
          fetched++;
          return site.fetch(url, init);
        },
      );
      expect(result).toEqual({ stdout: "", stderr: MISSING_KEY, exitCode: 1 });
      expect(fetched).toBe(0);
    }),
  );

  it.effect("invalid options have actionable help", () =>
    Effect.gen(function* () {
      const result = yield* search(["--unknown"]);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.startsWith("Invalid arguments.\nUsage: bun scripts/search.ts")).toBe(
        true,
      );
    }),
  );

  it.effect("inspects the index without a key or model calls", () =>
    Effect.gen(function* () {
      const site = fakeSite(() => 0);
      const result = yield* withCache((dir) =>
        search(
          ["https://docs.example.com/llms.txt", "--inspect-index", "--cache", dir],
          {},
          site.fetch,
        ),
      );
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        index: "https://docs.example.com/llms.txt",
        pages: 1,
        rootHeadings: ["Docs"],
      });
      expect(site.calls).toBe(0);
    }),
  );

  it.effect("normal searches reuse Jev responses across separate runs", () =>
    withCache((dir) =>
      Effect.gen(function* () {
        const site = fakeSite((excerpt) => (excerpt.includes("binary") ? 0.95 : 0.01));
        const args = [
          "https://docs.example.com/llms.txt",
          "Binary path and arguments?",
          "--cache",
          dir,
        ];
        const env = { TYPESAFE_API_KEY: "test-key" };
        const cold = yield* search(args, env, site.fetch);
        expect(cold.exitCode).toBe(0);
        expect(cold.stderr).toBe("");
        const first = JSON.parse(cold.stdout);
        expect(first.metrics.calls).toBe(3);
        expect(first.passages[0].verified).toBe(true);
        const warm = yield* search(args, env, site.fetch);
        expect(warm.exitCode).toBe(0);
        const replay = JSON.parse(warm.stdout);
        expect(replay.metrics.calls).toBe(0);
        expect(replay.metrics.logicalCalls).toBe(3);
        expect(replay.metrics.modelCacheHits).toBe(3);
        expect(replay.metrics.inputTokens).toBe(0);
        expect(replay.passages).toEqual(first.passages);
        expect(site.calls).toBe(3);
      }),
    ),
  );

  it.effect("exits 2 when no excerpt clears the evidence threshold", () =>
    withCache((dir) =>
      Effect.gen(function* () {
        const result = yield* search(
          ["https://docs.example.com/llms.txt", "Unrelated question?", "--cache", dir],
          { TYPESAFE_API_KEY: "test-key" },
          fakeSite(() => 0.01).fetch,
        );
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout).status).toBe("insufficient_evidence");
      }),
    ),
  );
});

it("varlock schema pins app authentication and declares a value-free sensitive key", () => {
  const schema = readFileSync(new URL("../.env.schema", import.meta.url), "utf8");
  const decorators = schema.split("\n").filter((line) => line.startsWith("# @"));
  const declarations = schema.split("\n").filter((line) => /^[A-Z][A-Z_]*=/.test(line));
  expect(decorators).toEqual([
    "# @plugin(@varlock/1password-plugin@1.2.0)",
    "# @initOp(allowAppAuth=true)",
    "# @defaultSensitive=false @defaultRequired=true",
    "# @type=string @sensitive",
  ]);
  expect(declarations).toEqual(["TYPESAFE_API_KEY="]);
});

it("smoke: the real entry point reads the environment and exits 1 without a key", () => {
  const env = { ...process.env };
  delete env.TYPESAFE_API_KEY;
  const result = Bun.spawnSync(
    [
      process.execPath,
      fileURLToPath(new URL("./search.ts", import.meta.url)),
      "https://docs.example.com/llms.txt",
      "Question",
    ],
    { env, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
  );
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(MISSING_KEY);
});
