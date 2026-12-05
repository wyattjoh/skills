import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateIconsEffect, parseCli, parseImageResponse, run } from "./generate.ts";
import { runCli } from "./lib/cli-testing.ts";

const GENERATE = join(import.meta.dirname, "generate.ts");
const ENV = { OPENROUTER_API_KEY: "test-key", OPENROUTER_MODEL: "test/image-model" };

const temporaryDirectory = Effect.promise(() => createTemporaryDirectory());

/** A fake OpenRouter that answers every request with one PNG whose single byte counts the requests. */
function imageFetch(requestBodies: unknown[]) {
  return async (_input: string | URL | Request, init: RequestInit | undefined) => {
    requestBodies.push(JSON.parse(String(init?.body)));
    return Response.json({
      data: [
        {
          b64_json: Buffer.from([requestBodies.length]).toString("base64"),
          media_type: "image/png",
        },
      ],
    });
  };
}

const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "icon-gen-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function failedFetchImplementation(): Promise<Response> {
  return Response.json({ error: { message: "Insufficient credits" } }, { status: 402 });
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("parseCli", () => {
  it("parses required options and the default count", () => {
    expect(parseCli(["--prompt", "A compass", "--output-dir", "icons"])).toEqual({
      prompt: "A compass",
      outputDirectory: "icons",
      count: 1,
      help: false,
    });
  });

  it("accepts a variant count", () => {
    expect(parseCli(["--prompt", "A compass", "--output-dir", "icons", "--count", "3"])).toEqual({
      prompt: "A compass",
      outputDirectory: "icons",
      count: 3,
      help: false,
    });
  });

  it("rejects an unsupported variant count", () => {
    expect(() => parseCli(["--count", "0"])).toThrow(
      "--count must be an integer from 1 through 10",
    );
  });
});

describe("parseImageResponse", () => {
  it("decodes OpenRouter base64 image data", () => {
    const bytes = new Uint8Array([137, 80, 78, 71]);

    expect(
      parseImageResponse({
        data: [{ b64_json: Buffer.from(bytes).toString("base64"), media_type: "image/png" }],
      }),
    ).toEqual({ bytes, extension: "png" });
  });

  it("rejects responses without image data", () => {
    expect(() => parseImageResponse({ data: [] })).toThrow(
      "OpenRouter returned no generated image data",
    );
  });
});

describe("generateIcons", () => {
  it.effect("aborts a pending response body without writing an image", () =>
    Effect.gen(function* () {
      const outputDirectory = yield* temporaryDirectory;
      const body = Promise.withResolvers<unknown>();
      const started = Promise.withResolvers<void>();
      let signal: AbortSignal | undefined;
      const fetchImplementation = async (
        _input: string | URL | Request,
        init: RequestInit | undefined,
      ): Promise<Response> => {
        const active = init?.signal;
        if (active === undefined || active === null) throw new Error("Expected abort signal");
        signal = active;
        active.addEventListener(
          "abort",
          () => body.reject(new DOMException("Canceled", "AbortError")),
          { once: true },
        );
        return {
          ok: true,
          json: () => {
            started.resolve();
            return body.promise;
          },
        } as unknown as Response;
      };
      const fiber = yield* Effect.forkChild(
        generateIconsEffect({
          apiKey: "fixture-key",
          model: "fixture/image-model",
          prompt: "Fixture",
          outputDirectory,
          count: 1,
          fetchImplementation,
        }),
      );
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
      expect(
        yield* Effect.promise(() => Bun.file(join(outputDirectory, "icon.png")).exists()),
      ).toBe(false);
    }),
  );

  it.effect("requests one image per variant and writes each response", () =>
    Effect.gen(function* () {
      const outputDirectory = yield* temporaryDirectory;
      const requestBodies: unknown[] = [];
      const paths = yield* generateIconsEffect({
        apiKey: "test-key",
        model: "test/image-model",
        prompt: "A compass",
        outputDirectory,
        count: 3,
        fetchImplementation: imageFetch(requestBodies),
      });

      expect(paths).toEqual([
        join(outputDirectory, "icon-1.png"),
        join(outputDirectory, "icon-2.png"),
        join(outputDirectory, "icon-3.png"),
      ]);
      const request = {
        model: "test/image-model",
        prompt: "A compass",
        n: 1,
        resolution: "1K",
        aspect_ratio: "1:1",
      };
      expect(requestBodies).toEqual([request, request, request]);
      const bytes = yield* Effect.promise(() =>
        Promise.all(paths.map(async (path) => Array.from(await Bun.file(path).bytes()))),
      );
      expect(bytes).toEqual([[1], [2], [3]]);
    }),
  );

  it.effect("exposes failed image requests through the Effect error channel", () =>
    Effect.gen(function* () {
      const outputDirectory = yield* temporaryDirectory;
      const exit = yield* Effect.exit(
        generateIconsEffect({
          apiKey: "test-key",
          model: "test/image-model",
          prompt: "A compass",
          outputDirectory,
          count: 1,
          fetchImplementation: failedFetchImplementation,
        }),
      );
      expect(Exit.isFailure(exit) && exit.cause.reasons.map((reason) => String(reason))).toEqual([
        "Fail(IconGenerationError: OpenRouter image generation failed (402): Insufficient credits)",
      ]);
    }),
  );
});

describe("generate CLI", () => {
  it.effect("prints the generated paths", () =>
    Effect.gen(function* () {
      const outputDirectory = yield* temporaryDirectory;
      const requestBodies: unknown[] = [];
      const result = yield* runCli(
        run(
          ["--prompt", "A compass", "--output-dir", outputDirectory, "--count", "2"],
          imageFetch(requestBodies),
        ),
        ENV,
      );
      expect(result).toEqual({
        exitCode: 0,
        stdout: `${join(outputDirectory, "icon-1.png")}\n${join(outputDirectory, "icon-2.png")}\n`,
        stderr: "",
      });
      expect(requestBodies.length).toBe(2);
    }),
  );

  it.effect("surfaces OpenRouter API errors and exits 1", () =>
    Effect.gen(function* () {
      const outputDirectory = yield* temporaryDirectory;
      const args = ["--prompt", "A compass", "--output-dir", outputDirectory];
      expect(yield* runCli(run(args, failedFetchImplementation), ENV)).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "Error: OpenRouter image generation failed (402): Insufficient credits\n",
      });
    }),
  );

  it.effect.each([
    [["--output-dir", "icons"], ENV, "--prompt is required"],
    [["--prompt", "A compass"], ENV, "--output-dir is required"],
    [["--count", "11"], ENV, "--count must be an integer from 1 through 10"],
    [
      ["--prompt", "A compass", "--output-dir", "icons"],
      { OPENROUTER_API_KEY: "", OPENROUTER_MODEL: "test/image-model" },
      "OPENROUTER_API_KEY is required; run this script through varlock",
    ],
    [
      ["--prompt", "A compass", "--output-dir", "icons"],
      { OPENROUTER_API_KEY: "test-key" },
      "OPENROUTER_MODEL is required; run this script through varlock",
    ],
  ] as const)("rejects %s before any request", ([args, env, message]) =>
    Effect.gen(function* () {
      const requestBodies: unknown[] = [];
      expect(yield* runCli(run([...args], imageFetch(requestBodies)), env)).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: `Error: ${message}\n`,
      });
      expect(requestBodies).toEqual([]);
    }),
  );

  it("the entry point prints help", () => {
    const child = Bun.spawnSync(["bun", GENERATE, "--help"], {
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(0);
    expect(child.stderr.toString()).toBe("");
    expect(child.stdout.toString().split("\n").slice(0, 3)).toEqual([
      "Generate app icons with OpenRouter",
      "",
      "Usage:",
    ]);
  });
});
