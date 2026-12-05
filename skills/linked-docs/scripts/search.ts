#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { Config, Console, Effect } from "effect";
import { CliExit, exitCodeOf } from "./cli.ts";
import { docUrl, parseIndex } from "./documents.ts";
import { DEFAULT_POLICY, RetrievalError, retrieve } from "./retrieve.ts";
import { HttpFetch, createCachedServices } from "./model-cache.ts";

const HELP = `Usage: bun scripts/search.ts <https://site/docs/llms.txt> "question" [options]
       bun scripts/search.ts <https://site/docs/llms.txt> --inspect-index

Jev search requires TYPESAFE_API_KEY validated and injected by varlock.
Run through varlock run --path <skill-dir>/ --inject vars -- bun <script> ...
Only selected public pages are fetched.
--cache <dir>       Public docs and persistent Jev answers (default: .scratch/linked-docs-cache)
--refresh           Bypass the 24-hour document cache
--model <id>        TypeSafe model (default: jev-1.13.0)
--beam <1-8>        Open routing branches (default: 2)
--pages <1-12>      Maximum selected pages (default: 3)
--threshold <0-1>   Independent evidence threshold (default: 0.6)
--inspect-index     Parse live index and print counts without model calls
--help              Show this help

JSON output contains exact excerpts, URLs, offsets, routing trace, and usage.
Exit codes: 0 evidence (or inspection), 1 failure, 2 insufficient evidence.
Identical Jev inputs reuse cached answers; usage separates logical and fresh calls.
Limits: 64 logical model evaluations, 20s/request, 180s/run, 2MB/document, 16 checks.
`;

// Unset and empty both count as missing, as the CLI has always treated them.
const apiKeyConfig = Config.String("TYPESAFE_API_KEY").pipe(Config.withDefault(""));

const main = Effect.fn("main")(function* (argv: ReadonlyArray<string>) {
  const args = yield* Effect.try({
    try: () =>
      parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          help: { type: "boolean" },
          "inspect-index": { type: "boolean" },
          cache: { type: "string" },
          refresh: { type: "boolean" },
          model: { type: "string" },
          beam: { type: "string" },
          pages: { type: "string" },
          threshold: { type: "string" },
        },
      }),
    catch: () => new RetrievalError({ message: `Invalid arguments.\n${HELP}` }),
  });
  if (args.values.help) {
    yield* Console.log(HELP);
    return 0;
  }
  const [indexUrl, question] = args.positionals;
  const inspect = args.values["inspect-index"] ?? false;
  if (!indexUrl || !docUrl(indexUrl, indexUrl) || args.positionals.length !== (inspect ? 1 : 2)) {
    return yield* Effect.fail(new RetrievalError({ message: HELP }));
  }
  const apiKey = yield* apiKeyConfig;
  if (!inspect && !apiKey) {
    return yield* Effect.fail(
      new RetrievalError({
        message:
          "TYPESAFE_API_KEY is required; run this script through varlock with the skill's .env.schema. Use --inspect-index to test parsing without a key.",
      }),
    );
  }
  const { services, metrics, modelCache } = createCachedServices(
    {
      indexUrl,
      cache: resolve(args.values.cache ?? ".scratch/linked-docs-cache"),
      refresh: args.values.refresh ?? false,
      apiKey: apiKey || undefined,
      model: args.values.model ?? "jev-1.13.0",
      maxCalls: 64,
    },
    yield* HttpFetch,
  );
  if (inspect) {
    const document = yield* services.document(indexUrl);
    const parsed = parseIndex(document.text, document.url);
    if (!parsed.pages)
      return yield* Effect.fail(
        new RetrievalError({ message: "Index has no same-origin Markdown links" }),
      );
    yield* Console.log(
      JSON.stringify(
        {
          index: document.url,
          pages: parsed.pages,
          excluded: parsed.excluded,
          rootHeadings: parsed.root.children.map((node) => node.title).slice(0, 20),
          metrics,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const result = yield* retrieve(indexUrl, question, services, {
    beam: Number(args.values.beam ?? DEFAULT_POLICY.beam),
    pages: Number(args.values.pages ?? DEFAULT_POLICY.pages),
    threshold: Number(args.values.threshold ?? DEFAULT_POLICY.threshold),
  }).pipe(Effect.ensuring(Effect.promise(() => modelCache.drain())));
  const usage = {
    ...metrics,
    calls: modelCache.metrics.requests - modelCache.metrics.hits,
    logicalCalls: modelCache.metrics.requests,
    modelCacheHits: modelCache.metrics.hits,
    inputTokens: metrics.inputTokens - modelCache.metrics.inputTokens,
    logicalInputTokens: metrics.inputTokens,
  };
  yield* Console.log(JSON.stringify({ ...result, metrics: usage }, null, 2));
  return result.status === "insufficient_evidence" ? 2 : 0;
});

/**
 * Runs the search CLI with `argv` (the arguments after the script). Env comes from Config,
 * output goes to Console, and a non-zero exit is a {@link CliExit}: 1 for a failure, 2 for
 * insufficient evidence.
 */
export const runSearchCli = (argv: ReadonlyArray<string>) =>
  main(argv).pipe(
    Effect.timeoutOrElse({
      duration: "180 seconds",
      orElse: () =>
        Effect.fail(
          new RetrievalError({
            message: "Search exceeded 180-second deadline; narrow the question or reduce --pages",
          }),
        ),
    }),
    Effect.catch((error) => Console.error(error.message).pipe(Effect.as(1))),
    Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.fail(new CliExit({ code })))),
  );

if (import.meta.main) {
  process.exitCode = await Effect.runPromise(exitCodeOf(runSearchCli(Bun.argv.slice(2))));
}
