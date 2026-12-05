import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Effect, Layer } from "effect";
import type { PullRequest } from "./forge.ts";
import { commitFile, g, initRepo, tempDir, failureIn } from "./fixture.ts";
import { cleanGitEnv } from "./git-env.ts";
import { Platform, Proc, realProc, ok, type RunOptions, type RunOutput } from "./proc.ts";
import {
  collectRemoteSweep,
  readRemoteSweep,
  type RemoteSweepRequest,
  type RemoteSweepWire,
} from "./remote-sweep.ts";

const request = (checkout: string): RemoteSweepRequest => ({
  checkout,
  extraBases: [],
  prs: [],
  creationBases: {},
});
// The process-table fakes answer lsof, so the scan reads as on macOS on any host.
const onDarwin = Layer.succeed(Platform, "darwin");
const lsof = "p10\ncherdr-core\nfcwd\nn/core\np11\ncssh\nfcwd\nn/core\n";
const ps =
  "10 1 Mon Jun 22 10:00:00 2026 /bin/herdr-core --hc-launchd\n11 10 Mon Jun 22 10:00:01 2026 ssh machine\n";
const processOutput = (argv: readonly string[]): RunOutput =>
  argv[0] === "lsof" ? ok(lsof) : ok(ps);
const envelope = (value: unknown, changes: Record<string, unknown> = {}) =>
  JSON.stringify({
    code: 0,
    stdout: Buffer.from(JSON.stringify(value)).toString("base64"),
    stderr: "",
    timed_out: false,
    ...changes,
  });
const snapshot = (): RemoteSweepWire => ({
  table: { held: [], ps: [], core: ["10", "11"] },
  tableError: undefined,
  checkouts: [],
});
const metadata = (repo: string) => {
  const dir = join(repo, ".git");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(dir, path)).isFile())
    .toSorted()
    .map((path) => [
      path,
      Bun.hash(readFileSync(join(dir, path))),
      statSync(join(dir, path)).mtimeMs,
    ]);
};

describe("collectRemoteSweep", () => {
  it.effect(
    "reads every checkout, uses supplied creation bases and PRs, scans once, and changes no Git metadata",
    () =>
      Effect.gen(function* () {
        const repos = [initRepo(), initRepo()];
        const folder = tempDir();
        yield* Effect.gen(function* () {
          const paths = repos.map((repo, i) => {
            const path = join(folder, `worker-${i}`);
            g(repo, "worktree", "add", "-q", "-b", "task", path);
            return path;
          });
          const base = g(repos[0]!, "rev-parse", "main");
          commitFile(paths[0]!, "work.txt", "done\n");
          // Remove the reflog so the supplied creation base is necessary.
          rmSync(join(repos[0]!, ".git", "logs", "refs", "heads", "task"));
          const tip = g(paths[0]!, "rev-parse", "HEAD");
          const pr: PullRequest = {
            number: 1,
            url: "https://example.test/pr/1",
            state: "merged",
            headRef: undefined,
            headSha: tip,
            base: "main",
            checks: "none",
            review: "none",
          };
          writeFileSync(join(paths[1]!, "dirty.txt"), "keep\n");
          const before = repos.map(metadata);
          const calls: string[][] = [];
          const layer = Layer.succeed(
            Proc,
            Proc.of({
              run: (argv, options) => {
                calls.push([...argv]);
                expect(options?.env?.GIT_OPTIONAL_LOCKS).toBe("0");
                expect(options?.env?.GIT_DIR).toBeUndefined();
                expect(options?.env?.GIT_INDEX_FILE).toBeUndefined();
                expect(
                  Object.keys(options?.env ?? {}).filter((key) => key.startsWith("GIT_CONFIG_")),
                ).toEqual([]);
                return argv[0] === "git"
                  ? realProc(process.env).run(argv, options)
                  : Effect.succeed(processOutput(argv));
              },
            }),
          );
          const first = { ...request(repos[0]!), prs: [pr], creationBases: { [paths[0]!]: base } };
          const polluted = {
            GIT_DIR: join(folder, "wrong-git-dir"),
            GIT_INDEX_FILE: join(folder, "wrong-index"),
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "core.bare",
            GIT_CONFIG_VALUE_0: "true",
            GIT_OPTIONAL_LOCKS: "1",
          };
          const saved = Object.fromEntries(
            Object.keys(polluted).map((key) => [key, process.env[key]]),
          );
          const result = yield* Effect.acquireUseRelease(
            Effect.sync(() => Object.assign(process.env, polluted)),
            () =>
              collectRemoteSweep([first, request(repos[1]!)]).pipe(
                Effect.provide(Layer.merge(layer, onDarwin)),
              ),
            () =>
              Effect.sync(() => {
                for (const [key, value] of Object.entries(saved)) {
                  if (value === undefined) delete process.env[key];
                  else process.env[key] = value;
                }
              }),
          );
          expect(calls.filter((argv) => argv[0] === "lsof").length).toBe(1);
          expect(calls.filter((argv) => argv[0] === "ps").length).toBe(1);
          expect(result.table?.core).toEqual(["10", "11"]);
          expect(result.tableError).toBeUndefined();
          expect(result.checkouts.map((checkout) => checkout.error)).toEqual([
            undefined,
            undefined,
          ]);
          expect(result.checkouts.map((checkout) => checkout.bases)).toEqual([["main"], ["main"]]);
          expect(result.checkouts[0]?.facts).toEqual([
            [
              paths[0],
              {
                processPath: paths[0],
                exists: true,
                dirty: [],
                unsaved: 1,
                state: {
                  tip,
                  hasCommits: true,
                  prs: [pr],
                  prState: "merged",
                  prLabel: "#1 merged",
                  landed: "pr-merged",
                },
              },
            ],
          ]);
          expect(result.checkouts[1]?.facts[0]?.[1].dirty).toEqual(["?? dirty.txt"]);
          expect(repos.map(metadata)).toEqual(before);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              for (const repo of repos) rmSync(repo, { recursive: true, force: true });
              rmSync(folder, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect("keeps failed Git reads unknown and records process scan failures", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      const folder = tempDir();
      yield* Effect.gen(function* () {
        const path = join(folder, "work");
        g(repo, "worktree", "add", "-q", "-b", "task", path);
        const layer = Layer.succeed(
          Proc,
          Proc.of({
            run: (argv, options) =>
              argv[0] === "lsof" || argv.includes("status") || argv.includes("rev-list")
                ? Effect.succeed({ exitCode: 2, stdout: "", stderr: "cannot read" })
                : realProc(process.env).run(argv, options),
          }),
        );
        const result = yield* collectRemoteSweep([request(repo)]).pipe(
          Effect.provide(Layer.merge(layer, onDarwin)),
        );
        expect(result.table).toBeUndefined();
        expect(result.tableError).toBe("cannot read");
        expect(result.checkouts[0]?.facts[0]?.[1].dirty).toBeUndefined();
        expect(result.checkouts[0]?.facts[0]?.[1].unsaved).toBeUndefined();
        expect(result.checkouts[0]?.facts[0]?.[1].exists).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(repo, { recursive: true, force: true });
            rmSync(folder, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect("records checkout failures independently and skips prunable worktrees", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      const folder = tempDir();
      yield* Effect.gen(function* () {
        const path = join(folder, "gone");
        g(repo, "worktree", "add", "-q", "-b", "task", path);
        rmSync(path, { recursive: true });
        const layer = Layer.succeed(
          Proc,
          Proc.of({
            run: (argv, options) =>
              argv[0] === "git"
                ? realProc(process.env).run(argv, options)
                : Effect.succeed(processOutput(argv)),
          }),
        );
        const result = yield* collectRemoteSweep([
          request(join(folder, "missing")),
          request(repo),
        ]).pipe(Effect.provide(Layer.merge(layer, onDarwin)));
        expect(typeof result.checkouts[0]?.error).toBe("string");
        expect(result.checkouts[0]?.facts).toEqual([]);
        expect(result.checkouts[1]?.error).toBeUndefined();
        expect(result.checkouts[1]?.worktrees[1]?.prunable).toBe(true);
        expect(result.checkouts[1]?.facts).toEqual([]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(repo, { recursive: true, force: true });
            rmSync(folder, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );
});

describe("readRemoteSweep", () => {
  it.effect("streams a self-contained worker through one hc exec and restores the core set", () =>
    Effect.gen(function* () {
      const calls: Array<{ argv: string[]; options: Partial<RunOptions> | undefined }> = [];
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            calls.push({ argv: [...argv], options });
            return Effect.succeed(ok(envelope(snapshot())));
          },
        }),
      );
      const result = yield* readRemoteSweep("machine", []).pipe(Effect.provide(layer));
      expect([...result.table!.core]).toEqual(["10", "11"]);
      expect(calls.length).toBe(1);
      expect(calls[0]?.argv).toEqual([
        "hc",
        "exec",
        "--on",
        "machine",
        "--json",
        "-i",
        "--timeout",
        "60",
        "--",
        "sh",
        "-lc",
        calls[0]!.argv[11],
      ]);
      expect(calls[0]?.argv.at(-1)).toContain("BUN_RUNTIME_TRANSPILER_CACHE_PATH=0");
      expect(calls[0]?.argv.at(-1)).toContain("exec bun run -");
      expect(calls[0]?.options?.timeoutMs).toBe(70_000);
      expect((calls[0]?.options?.stdin ?? "").length).toBeGreaterThan(1000);
    }),
  );

  it.effect(
    "actually executes the in-memory bundle over stdin with no files created beside the checkout",
    () =>
      Effect.gen(function* () {
        const repo = initRepo();
        const folder = tempDir();
        yield* Effect.gen(function* () {
          const path = join(folder, "worker ' quoted");
          g(repo, "worktree", "add", "-q", "-b", "task", path);
          const before = metadata(repo);
          const tip = g(path, "rev-parse", "HEAD");
          const treeSha = g(path, "rev-parse", "HEAD^{tree}");
          const pr: PullRequest = {
            number: 42,
            url: "https://example.test/pr/42",
            state: "open",
            headRef: "feature",
            headSha: "f".repeat(40),
            base: "main",
            checks: "none",
            review: "none",
            history: [{ sha: tip, treeSha }],
          };
          let count = 0;
          const layer = Layer.succeed(
            Proc,
            Proc.of({
              run: (argv, options) => {
                count += 1;
                return Effect.gen(function* () {
                  const out = yield* realProc(process.env).run(argv.slice(argv.indexOf("--") + 1), {
                    ...options,
                    cwd: folder,
                    env: { ...cleanGitEnv(process.env), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
                  });
                  return ok(
                    envelope(null, {
                      code: out.exitCode,
                      stdout: Buffer.from(out.stdout).toString("base64"),
                      stderr: Buffer.from(out.stderr).toString("base64"),
                    }),
                  );
                });
              },
            }),
          );
          const result = yield* readRemoteSweep("pretend-remote", [
            { ...request(repo), prs: [pr] },
          ]).pipe(Effect.provide(layer));
          expect(count).toBe(1);
          expect(result.checkouts[0]?.facts[0]?.[0]).toBe(path);
          expect(result.checkouts[0]?.facts[0]?.[1].dirty).toEqual([]);
          expect(result.checkouts[0]?.facts[0]?.[1].unsaved).toBe(0);
          expect(result.checkouts[0]?.facts[0]?.[1].state?.mirroredPr?.number).toBe(42);
          expect(result.checkouts[0]?.facts[0]?.[1].state?.prs[0]?.history).toEqual([
            { sha: tip, treeSha },
          ]);
          expect(readdirSync(folder)).toEqual(["worker ' quoted"]);
          expect(metadata(repo)).toEqual(before);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(repo, { recursive: true, force: true });
              rmSync(folder, { recursive: true, force: true });
            }),
          ),
        );
      }),
    80_000,
  );

  it.effect("fails closed on missing linked-worktree facts", () =>
    Effect.gen(function* () {
      const wire: RemoteSweepWire = {
        ...snapshot(),
        checkouts: [
          {
            checkout: "/repo",
            bases: ["main"],
            error: undefined,
            facts: [],
            worktrees: [
              { path: "/repo", branch: "main", head: "base", prunable: false },
              { path: "/linked", branch: "task", head: "tip", prunable: false },
            ],
          },
        ],
      };
      const layer = Layer.succeed(Proc, Proc.of({ run: () => Effect.succeed(ok(envelope(wire))) }));
      const error = yield* failureIn(readRemoteSweep("machine", [request("/repo")]), layer);
      expect(typeof error === "object" ? error.message : error).toContain(
        "incomplete worktree facts",
      );
    }),
  );

  it.effect("keeps a missing process table unknown even when the worker omitted its error", () =>
    Effect.gen(function* () {
      const layer = Layer.succeed(
        Proc,
        Proc.of({ run: () => Effect.succeed(ok(envelope({ checkouts: [] }))) }),
      );
      const result = yield* readRemoteSweep("machine", []).pipe(Effect.provide(layer));
      expect(result.table).toBeUndefined();
      expect(result.tableError).toBe("process table missing");
    }),
  );

  it.effect.each([
    ["transport", { exitCode: 1, stdout: "", stderr: "offline" }, "command_failed"],
    ["invalid envelope", ok("not-json"), "io"],
    ["timeout", ok(envelope(snapshot(), { timed_out: true })), "timeout"],
    ["no exit code", ok(envelope(snapshot(), { code: null })), "timeout"],
    [
      "worker failure",
      ok(envelope(snapshot(), { code: 1, stderr: Buffer.from("broken").toString("base64") })),
      "command_failed",
    ],
    ["invalid snapshot", ok(envelope({ checkouts: "broken" })), "unreadable_output"],
    [
      "wrong checkouts",
      ok(envelope({ ...snapshot(), checkouts: [{ checkout: "/unexpected" }] })),
      "unreadable_output",
    ],
  ] as const)("fails conservatively on %s", ([_name, output, kind]) =>
    Effect.gen(function* () {
      const layer = Layer.succeed(Proc, Proc.of({ run: () => Effect.succeed(output) }));
      const error = yield* failureIn(readRemoteSweep("machine", []), layer);
      expect(typeof error === "object" ? error.kind : error).toBe(kind);
    }),
  );
});
