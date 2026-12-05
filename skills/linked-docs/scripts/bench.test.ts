import { afterEach, describe, expect, it, test, vi } from "@effect/vitest";
import { Effect } from "effect";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  meteredFetch,
  parseBenchArgs,
  runBench,
  runBenchCli,
  summarize,
  type BenchOptions,
} from "./bench.ts";
import { HttpFetch } from "./model-cache.ts";
import { runCli } from "./testing.ts";
import { EVALS, PROFILES, grade, type EvalCase, type EvidenceResult } from "./evals.ts";
import { DEFAULT_POLICY } from "./retrieve.ts";

const source = "https://docs.example.com/settings.md";
const expected: EvalCase["expected"] = {
  kind: "evidence",
  url: source,
  includes: ["binary", "arguments"],
};
const result = (text = "binary arguments", url = source, verified = true): EvidenceResult => ({
  status: "evidence",
  warnings: [],
  passages: [{ url, text, verified }],
});

test("the evaluated default is balanced while the historical baseline stays fixed", () => {
  expect(DEFAULT_POLICY).toEqual({ beam: 2, pages: 3, threshold: 0.6 });
  expect(PROFILES.balanced).toEqual(DEFAULT_POLICY);
  expect(PROFILES.baseline).toEqual({ beam: 3, pages: 6, threshold: 0.6 });
});

describe("gold labels", () => {
  test("requires a verified gold source and all strings in one excerpt", () => {
    expect(grade(result(), expected)).toEqual({
      pass: true,
      accepted: 1,
      matched: 1,
      reason: "gold source and span found",
    });
    expect(grade(result("binary only"), expected).pass).toBe(false);
    expect(grade(result("binary arguments", "https://wrong.example.com/doc"), expected).pass).toBe(
      false,
    );
    expect(grade(result("binary arguments", source, false), expected).pass).toBe(false);
    expect(
      grade(
        {
          status: "evidence",
          warnings: [],
          passages: [
            { url: source, text: "binary", verified: true },
            { url: source, text: "arguments", verified: true },
          ],
        },
        expected,
      ).pass,
    ).toBe(false);
  });
  test("abstention cannot hide accepted evidence or missing source coverage", () => {
    const negative: EvidenceResult = {
      status: "insufficient_evidence",
      warnings: [],
      passages: [{ url: source, text: "generic advice", verified: false }],
    };
    expect(grade(negative, { kind: "abstain" }).pass).toBe(true);
    expect(grade(result(), { kind: "abstain" }).pass).toBe(false);
    expect(grade({ ...negative, warnings: ["HTTP 404"] }, { kind: "abstain" }).pass).toBe(false);
  });
  test("suite includes both answerable and indexed-corpus negative cases", () => {
    expect(EVALS.map((item) => item.expected.kind)).toEqual([
      "evidence",
      "evidence",
      "evidence",
      "evidence",
      "abstain",
      "abstain",
    ]);
    expect(new Set(EVALS.map((item) => item.id)).size).toBe(6);
    expect(PROFILES.baseline).toEqual({ beam: 3, pages: 6, threshold: 0.6 });
  });
});

const request = (type = "choice"): RequestInit => ({
  method: "POST",
  body: JSON.stringify({ questions: { result: { type } } }),
});
const endpoint = "https://api.typesafe.ai/v1/systemone";
describe("HTTP metering", () => {
  test("measures real requests and token usage, excluding public-document calls", async () => {
    const fake = vi.fn(async () =>
      Response.json({ usage: { input_tokens: 123, output_tokens: 7 } }),
    );
    const budget = { used: 0, limit: 2 };
    const meter = meteredFetch(budget, fake);
    await meter.fetcher(source, {});
    await meter.fetcher(endpoint, request());
    await meter.fetcher(endpoint, request("noul"));
    await meter.drain();
    expect(budget.used).toBe(2);
    expect(meter.metrics).toEqual({
      calls: 2,
      choiceCalls: 1,
      verifyCalls: 1,
      inputTokens: 246,
      outputTokens: 14,
      usageResponses: 2,
      requestBytes:
        Buffer.byteLength(String(request().body)) + Buffer.byteLength(String(request("noul").body)),
      documentRequests: 1,
    });
  });
  test("parallel attempts cannot exceed the total HTTP cap", async () => {
    const fake = vi.fn(async () => Response.json({ usage: { input_tokens: 1, output_tokens: 1 } }));
    const meter = meteredFetch({ used: 0, limit: 1 }, fake);
    const outcomes = await Promise.allSettled([
      meter.fetcher(endpoint, request()),
      meter.fetcher(endpoint, request()),
    ]);
    await meter.drain();
    expect(outcomes.map((item) => item.status)).toEqual(["fulfilled", "rejected"]);
    expect(fake).toHaveBeenCalledTimes(1);
    expect(meter.metrics.calls).toBe(1);
  });
  test("parallel requests obey independent profile quotas as well as the shared cap", async () => {
    const fake = vi.fn(async () => Response.json({ usage: { input_tokens: 1, output_tokens: 1 } }));
    const budget = { used: 0, limit: 10 };
    const profile = { used: 0, limit: 1 };
    const meter = meteredFetch(budget, fake, profile);
    const outcomes = await Promise.allSettled([
      meter.fetcher(endpoint, request()),
      meter.fetcher(endpoint, request()),
    ]);
    expect(outcomes.map((item) => item.status)).toEqual(["fulfilled", "rejected"]);
    expect(profile.used).toBe(1);
    expect(budget.used).toBe(1);
    const next = { used: 0, limit: 1 };
    await meteredFetch(budget, fake, next).fetcher(endpoint, request());
    expect(next.used).toBe(1);
    expect(budget.used).toBe(2);
    expect(fake).toHaveBeenCalledTimes(2);
  });
  test("HTTP failures consume attempts but unavailable usage stays identifiable", async () => {
    const fake = vi.fn(async () => new Response("denied", { status: 401 }));
    const meter = meteredFetch({ used: 0, limit: 2 }, fake);
    expect((await meter.fetcher(endpoint, request())).status).toBe(401);
    expect(meter.metrics.calls).toBe(1);
    expect(meter.metrics.usageResponses).toBe(0);
  });
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const testCase: EvalCase = {
  id: "test",
  index: "https://docs.example.com/llms.txt",
  question: "Binary arguments?",
  rationale: "Fixture",
  expected,
};
const options = async (): Promise<BenchOptions> => {
  const cache = await mkdtemp(join(tmpdir(), "linked-docs-bench-"));
  dirs.push(cache);
  return {
    cases: [testCase],
    profiles: Object.entries(PROFILES).map(([name, policy]) => ({ name, policy })),
    repeat: 1,
    maxCalls: 30,
    maxCallsPerProfile: 64,
    caseTimeoutMs: 5000,
    suiteTimeoutMs: 10000,
    cache,
    model: "test",
    apiKey: "test-key",
  };
};
const fakeFetch = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
  if (url !== endpoint)
    return new Response(
      url.endsWith("llms.txt")
        ? "# Docs\n- [Settings](./settings.md)"
        : "Opening\n\n# Settings\nbinary arguments\n",
    );
  const body = JSON.parse(String(init.body));
  const question = body.questions.result;
  const keys = Object.keys(question.criteria ?? {});
  const answer =
    question.type === "choice"
      ? {
          type: "choice",
          probabilities: Object.fromEntries(keys.map((id) => [id, 1 / keys.length])),
        }
      : { type: "noul", noul: 0.9 };
  return Response.json({
    answers: { result: answer },
    usage: { input_tokens: 10, output_tokens: 2 },
  });
});

const failingFetch = async (url: string, init: RequestInit) =>
  url === endpoint ? new Response("denied", { status: 401 }) : fakeFetch(url, init);

describe("comparison runner", () => {
  it.effect(
    "compares the real retriever, retaining fixed corpus hashes and complete evidence",
    () =>
      Effect.gen(function* () {
        fakeFetch.mockClear();
        const report = yield* runBench(yield* Effect.promise(options), fakeFetch);
        expect(report.complete).toBe(true);
        expect(report.rows.map((row) => row.grade?.pass)).toEqual([true, true, true]);
        expect(report.totalCalls).toBe(3);
        expect(report.rows.map((row) => row.metrics.logicalCalls)).toEqual([3, 3, 3]);
        expect(report.rows.map((row) => row.metrics.modelCacheHits)).toEqual([0, 3, 3]);
        expect(report.rows.map((row) => row.metrics.logicalInputTokens)).toEqual([30, 30, 30]);
        expect(report.rows.map((row) => row.metrics.inputTokens)).toEqual([30, 0, 0]);
        expect(report.rows.map((row) => row.metrics.documentRequests)).toEqual([2, 0, 0]);
        expect(report.documents).toHaveLength(2);
        expect(report.documents.every((doc) => /^[a-f0-9]{64}$/.test(doc.sha256))).toBe(true);
        expect(report.rows[0].evidence.some((span) => span.text.includes("binary arguments"))).toBe(
          true,
        );
        expect(summarize(report.rows).map((summary) => summary.positiveHits)).toEqual([1, 1, 1]);
      }),
  );
  it.effect("exhausted spend limits still allow identical cached evaluations to complete", () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(options);
      config.maxCalls = 3;
      const report = yield* runBench(config, fakeFetch);
      expect(report.complete).toBe(true);
      expect(report.totalCalls).toBe(3);
      expect(report.completed).toBe(3);
      expect(report.rows.map((row) => row.grade?.pass)).toEqual([true, true, true]);
    }),
  );
  it.effect("mid-case cap stops at actual dispatched requests and retains an error row", () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(options);
      config.maxCalls = 2;
      const report = yield* runBench(config, fakeFetch);
      expect(report.complete).toBe(true);
      expect(report.totalCalls).toBe(2);
      expect(report.rows).toHaveLength(3);
      expect(report.rows.map((row) => row.status)).toEqual(["error", "error", "error"]);
      expect(report.rows[0].metrics.calls).toBe(2);
      expect(report.rows[0].status).toBe("error");
      expect(report.rows[0].grade).toBeUndefined();
      expect(report.rows[0].error).toContain("budget exhausted");
    }),
  );
  it.effect("profile spend quotas persist across cases and repeats", () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(options);
      config.profiles = config.profiles.slice(0, 1);
      config.maxCallsPerProfile = 3;
      config.repeat = 2;
      config.cases = [testCase, { ...testCase, id: "another", question: "A different question?" }];
      const report = yield* runBench(config, fakeFetch);
      expect(report.profileCalls).toEqual({ baseline: 3 });
      expect(report.totalCalls).toBe(3);
      expect(
        report.rows.filter((row) => row.case === "test").map((row) => row.grade?.pass),
      ).toEqual([true, true]);
      expect(
        report.rows
          .filter((row) => row.case === "another")
          .map((row) => row.error?.includes("per-profile")),
      ).toEqual([true, true]);
    }),
  );
  it.effect("a new runner reuses persisted model answers with no additional HTTP calls", () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(options);
      yield* runBench(config, fakeFetch);
      const replay = yield* runBench(config, fakeFetch);
      expect(replay.complete).toBe(true);
      expect(replay.totalCalls).toBe(0);
      expect(replay.rows.map((row) => row.metrics.modelCacheHits)).toEqual([3, 3, 3]);
      expect(replay.rows.map((row) => row.grade?.pass)).toEqual([true, true, true]);
    }),
  );
  it.effect("expired suite deadlines return an explicit empty partial report", () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(options);
      config.suiteTimeoutMs = 0;
      const report = yield* runBench(config, fakeFetch);
      expect(report.complete).toBe(false);
      expect(report.rows).toEqual([]);
      expect(report.totalCalls).toBe(0);
      expect(report.stopReason).toBe("suite deadline exceeded");
    }),
  );
  it.effect("service failures cannot pass the abstention control", () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(options);
      config.cases = [{ ...testCase, expected: { kind: "abstain" } }];
      config.profiles = config.profiles.slice(0, 1);
      const report = yield* runBench(config, failingFetch);
      expect(report.rows[0].status).toBe("error");
      expect(report.rows[0].grade).toBeUndefined();
      expect(report.summaries[0].correctAbstentions).toBe(0);
      expect(report.summaries[0].errors).toBe(1);
    }),
  );
  it.effect("repetitions rotate profile order rather than always measuring baseline cold", () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(options);
      config.repeat = 2;
      const report = yield* runBench(config, fakeFetch);
      expect(report.rows.map((row) => row.profile)).toEqual([
        "baseline",
        "balanced",
        "narrow",
        "balanced",
        "narrow",
        "baseline",
      ]);
    }),
  );
});

describe("CLI safety", () => {
  test("defaults to a no-spend plan and can select the bounded smoke case", () => {
    expect(parseBenchArgs([]).run).toBe(false);
    const args = parseBenchArgs(["--run", "--case", "lsp-binary", "--max-calls", "100"]);
    expect(args.cases.map((item) => item.id)).toEqual(["lsp-binary"]);
    expect(args.maxCalls).toBe(100);
    expect(parseBenchArgs(["--max-calls-per-profile", "300"]).maxCallsPerProfile).toBe(300);
  });
  test("rejects ambiguous IDs, invalid budgets, and report paths outside scratch", () => {
    expect(() => parseBenchArgs(["--profiles", "missing"])).toThrow("Choose distinct IDs");
    expect(() => parseBenchArgs(["--case", "lsp-binary,lsp-binary"])).toThrow(
      "Choose distinct IDs",
    );
    expect(() => parseBenchArgs(["--max-calls", "0"])).toThrow("Expected an integer");
    expect(() => parseBenchArgs(["--repeat", "6"])).toThrow("Expected an integer");
    expect(() => parseBenchArgs(["--max-calls-per-profile", "0"])).toThrow("Expected an integer");
    expect(() => parseBenchArgs(["--output", "bench.json"])).toThrow(".scratch/");
  });
});

const bench = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  runCli(runBenchCli(args).pipe(Effect.provideService(HttpFetch, fakeFetch)), env);

describe("bench CLI", () => {
  it.effect("prints the eval plan without credentials or requests", () =>
    Effect.gen(function* () {
      fakeFetch.mockClear();
      const outcome = yield* bench(["--case", "lsp-binary", "--profiles", "balanced"]);
      expect(outcome.exitCode).toBe(0);
      expect(outcome.stderr).toBe("");
      expect(JSON.parse(outcome.stdout)).toMatchObject({
        profiles: [{ name: "balanced", policy: PROFILES.balanced }],
        repeat: 1,
        planned: 1,
        maxCalls: 200,
        maxCallsPerProfile: 64,
      });
      expect(fakeFetch).toHaveBeenCalledTimes(0);
    }),
  );

  it.effect("refuses a live run without a key", () =>
    Effect.gen(function* () {
      const outcome = yield* bench(["--run"]);
      expect(outcome).toEqual({
        stdout: "",
        stderr: "TYPESAFE_API_KEY is required; run this benchmark through varlock\n",
        exitCode: 1,
      });
    }),
  );

  it.effect("reports invalid arguments on stderr", () =>
    Effect.gen(function* () {
      const outcome = yield* bench(["--repeat", "6"]);
      expect(outcome.exitCode).toBe(1);
      expect(outcome.stdout).toBe("");
      expect(outcome.stderr.startsWith("Expected an integer")).toBe(true);
    }),
  );

  it.effect(
    "runs the matrix, prints progress, writes the report and exits 2 on a failed grade",
    () =>
      Effect.gen(function* () {
        const cache = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "linked-docs-bench-")));
        dirs.push(cache);
        // Reports must live under the working directory's .scratch/, so run from a temp dir: a
        // .scratch/ left in the checkout trips coordinate's wiki test, which watches the run dir.
        const workDir = yield* Effect.promise(() =>
          mkdtemp(join(tmpdir(), "linked-docs-bench-cwd-")),
        );
        dirs.push(workDir);
        const previousDir = process.cwd();
        yield* Effect.addFinalizer(() => Effect.sync(() => process.chdir(previousDir)));
        process.chdir(workDir);
        const output = join(".scratch", "linked-docs-bench-test.json");
        const outcome = yield* bench(
          [
            "--run",
            "--case",
            "lsp-binary",
            "--profiles",
            "balanced",
            "--cache",
            cache,
            "--output",
            output,
          ],
          { TYPESAFE_API_KEY: "test-key" },
        );
        expect(outcome.exitCode).toBe(2);
        expect(outcome.stderr).toBe("");
        const [progress, ...summary] = outcome.stdout.split("\n");
        expect(progress).toMatch(/^lsp-binary\tbalanced\tFAIL\t/);
        expect(JSON.parse(summary.join("\n"))).toMatchObject({
          complete: true,
          report: join(process.cwd(), output),
        });
        const report = JSON.parse(yield* Effect.promise(() => readFile(output, "utf8")));
        expect(report.rows.map((row: { case: string }) => row.case)).toEqual(["lsp-binary"]);
      }),
  );
});

test("smoke: the real entry point reads the environment and exits 1 without a key", () => {
  const env = { ...process.env };
  delete env.TYPESAFE_API_KEY;
  const outcome = Bun.spawnSync(
    [process.execPath, fileURLToPath(new URL("./bench.ts", import.meta.url)), "--run"],
    { env, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
  );
  expect(outcome.exitCode).toBe(1);
  expect(outcome.stdout.toString()).toBe("");
  expect(outcome.stderr.toString()).toBe(
    "TYPESAFE_API_KEY is required; run this benchmark through varlock\n",
  );
});
