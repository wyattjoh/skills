import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Result } from "effect";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BuildError, fetchText, readText, run, SkillRoot } from "./build-skill.ts";
import { runCli } from "./lib/cli-testing.ts";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("devenv build boundaries", () => {
  it.effect("reads lazily and repeats without retaining file contents", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "devenv-effect-"));
      roots.push(root);
      const path = join(root, "source.md");
      const program = readText(path);
      writeFileSync(path, "first");
      expect(yield* program).toBe("first");
      writeFileSync(path, "second");
      expect(yield* program).toBe("second");
    }),
  );

  it.effect("reports missing source files through a typed failure", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "devenv-effect-"));
      roots.push(root);
      const path = join(root, "missing.md");
      const result = yield* Effect.result(readText(path));
      expect(Result.isFailure(result)).toBe(true);
      if (!Result.isFailure(result)) throw new Error("Expected missing-file failure");
      expect(result.failure instanceof BuildError).toBe(true);
      expect(result.failure.operation).toBe(`read ${path}`);
      expect((result.failure.cause as NodeJS.ErrnoException).code).toBe("ENOENT");
    }),
  );

  it.effect("reports HTTP errors before writing any cache artifacts", () =>
    Effect.gen(function* () {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("", { status: 429, statusText: "Too Many Requests" }),
      );
      const result = yield* Effect.result(fetchText("https://example.invalid/docs", "fixture.txt"));
      expect(Result.isFailure(result)).toBe(true);
      if (!Result.isFailure(result)) throw new Error("Expected HTTP failure");
      expect(result.failure.operation).toBe("build");
      expect(result.failure.cause).toBe(
        "GET https://example.invalid/docs -> 429 Too Many Requests",
      );
    }),
  );

  it.effect("keeps cancellation active after response headers arrive", () =>
    Effect.gen(function* () {
      const body = Promise.withResolvers<string>();
      const started = Promise.withResolvers<void>();
      let signal: AbortSignal | undefined;
      const fakeFetch = Object.assign(
        async (...[_input, init]: Parameters<typeof fetch>) => {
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
            text: () => {
              started.resolve();
              return body.promise;
            },
          } as unknown as Response;
        },
        { preconnect: fetch.preconnect },
      );
      vi.spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      const fiber = yield* Effect.forkChild(
        fetchText("https://example.invalid/docs", "fixture.txt"),
      );
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.live("propagates fiber cancellation to the upstream request", () =>
    Effect.gen(function* () {
      let signal: AbortSignal | undefined;
      const fakeFetch = Object.assign(
        async (...[_input, init]: Parameters<typeof fetch>) => {
          const activeSignal = init?.signal;
          if (activeSignal === undefined || activeSignal === null)
            throw new Error("Expected abort signal");
          signal = activeSignal;
          return new Promise<Response>((_resolve, reject) => {
            activeSignal.addEventListener(
              "abort",
              () => reject(new DOMException("Canceled", "AbortError")),
              { once: true },
            );
          });
        },
        { preconnect: fetch.preconnect },
      );
      vi.spyOn(globalThis, "fetch").mockImplementation(fakeFetch);
      const result = yield* Effect.result(
        fetchText("https://example.invalid/docs", "fixture.txt").pipe(Effect.timeout(100)),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(signal?.aborted).toBe(true);
    }),
  );
});

const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "devenv-effect-"));
  roots.push(root);
  return root;
};

/** A skill dir whose offline cache holds three upstream pages. */
const cachedSkill = () => {
  const skill = tempRoot();
  mkdirSync(join(skill, ".cache"));
  writeFileSync(
    join(skill, ".cache/llms-full.txt"),
    "# Index\n\nWelcome.\n\n# Getting Started\n\nInstall it.\n\n# Python\n\nlanguages.python.enable = true;\n",
  );
  writeFileSync(
    join(skill, ".cache/tree.json"),
    JSON.stringify({
      tree: ["index.md", "getting-started.md", "languages/python.md"]
        .map((path) => ({ path: `docs/src/content/docs/${path}` }))
        .concat({ path: "README.md" }),
    }),
  );
  return skill;
};

describe("build-skill CLI", () => {
  it.effect("builds from the offline cache, then --check reports it current and later stale", () =>
    Effect.gen(function* () {
      const skill = cachedSkill();
      const inSkill = <A, E, R>(program: Effect.Effect<A, E, R>) =>
        Effect.provideService(program, SkillRoot, skill);

      const built = yield* runCli(inSkill(run(["--offline"])));
      expect(built.exitCode).toBe(0);
      expect(built.stderr).toBe("");
      expect(built.stdout.split("\n").slice(0, 2)).toEqual([
        "",
        "3 reference files from 0 KB upstream",
      ]);
      expect(readFileSync(join(skill, "references/languages/python.md"), "utf8")).toBe(
        [
          "<!-- source: https://devenv.sh/languages/python/",
          "     upstream: docs/src/content/docs/languages/python.md",
          "     llms-full.txt lines 9-12 -->",
          "",
          "# Python",
          "",
          "languages.python.enable = true;",
          "",
        ].join("\n"),
      );

      expect(yield* runCli(inSkill(run(["--offline", "--check"])))).toEqual({
        exitCode: 0,
        stdout: "up to date: 3 reference files\n",
        stderr: "",
      });

      writeFileSync(join(skill, "references/guides/getting-started.md"), "edited\n");
      expect(yield* runCli(inSkill(run(["--offline", "--check"])))).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "stale (1):\n  references/guides/getting-started.md\n",
      });
    }),
  );

  it.effect("prints the first divergence and exits 1 when the sources disagree", () =>
    Effect.gen(function* () {
      const skill = cachedSkill();
      writeFileSync(join(skill, ".cache/llms-full.txt"), "# Index\n\nWelcome.\n\n# Python\n\nx\n");
      const result = yield* runCli(
        run(["--offline", "--check"]).pipe(Effect.provideService(SkillRoot, skill)),
      );
      expect(result).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: [
          "",
          "  ERROR  alignment failed: 2 parsed sections vs 3 upstream docs.",
          "  Upstream restructured, or a new heading quirk appeared.",
          "  First divergence:",
          '    #1  getting-started.md  <->  "Python"',
          "",
        ].join("\n"),
      });
    }),
  );

  it("the entry point reports a missing offline cache and exits 1", () => {
    // A copy of the script in a fresh skill dir, so its default SkillRoot has no cache to read.
    const root = tempRoot();
    const scripts = join(root, "skill", "scripts");
    mkdirSync(join(scripts, "lib"), { recursive: true });
    copyFileSync(join(import.meta.dirname, "build-skill.ts"), join(scripts, "build-skill.ts"));
    copyFileSync(join(import.meta.dirname, "lib/cli.ts"), join(scripts, "lib/cli.ts"));
    symlinkSync(resolve(import.meta.dirname, "../../../node_modules"), join(root, "node_modules"));

    const child = Bun.spawnSync(["bun", join(scripts, "build-skill.ts"), "--offline"], {
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(1);
    expect(child.stdout.toString()).toBe("");
    expect(child.stderr.toString()).toBe(
      `\n  ERROR  --offline but no cache at ${join(root, "skill", ".cache", "llms-full.txt")}\n\n`,
    );
  });
});
