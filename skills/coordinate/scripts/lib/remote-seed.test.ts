import { it, describe, expect } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { envProvider } from "./cli-runtime.ts";
import { commitFile, g, initRepo, tempDir } from "./fixture.ts";
import { Proc, realProc } from "./proc.ts";
import { RemoteSeedError, RemoteSeedLimits, seedRemoteCommits } from "./remote-seed.ts";

// Execute the generated remote shell locally, never call hc or a remote machine.
const harness = (mode: "normal" | "corrupt" | "format" | "chunk-result" = "normal") => {
  const real = realProc(process.env);
  const calls: string[] = [];
  const layer = Layer.succeed(
    Proc,
    Proc.of({
      run: (argv, options) => {
        if (argv[0] !== "hc") return real.run(argv, options);
        const script = argv.at(-1)!;
        calls.push(script);
        if (mode === "format" && script.includes("--show-object-format"))
          return Effect.succeed({ exitCode: 0, stdout: "sha1\nextra\n", stderr: "" });
        if (mode === "chunk-result" && script.includes("base64 -d"))
          return Effect.succeed({ exitCode: 0, stdout: "unexpected\n", stderr: "" });
        const stdin =
          mode === "corrupt" && script.includes("base64 -d") && options?.stdin
            ? `${options.stdin[0] === "A" ? "B" : "A"}${options.stdin.slice(1)}`
            : options?.stdin;
        return real.run(argv.slice(argv.indexOf("--") + 1), { ...options, stdin });
      },
    }),
  );
  return { layer, calls };
};

describe("remote seed transport", () => {
  it.effect(
    "transfers selected unreachable history without changing existing refs or worktrees",
    () =>
      Effect.gen(function* () {
        const source = initRepo();
        const target = initRepo();
        const base = g(source, "rev-parse", "HEAD");
        commitFile(source, "binary", randomBytes(1_500_000).toString("base64"));
        const tip = g(source, "rev-parse", "HEAD");
        g(source, "reset", "--hard", base);
        writeFileSync(join(source, "dirty"), "untouched");
        const beforeSource = g(source, "show-ref");
        const beforeTarget = g(target, "show-ref");
        const h = harness();
        yield* seedRemoteCommits("test-machine", target, source, [tip, base]).pipe(
          Effect.provide(h.layer),
        );
        const refs = g(
          target,
          "for-each-ref",
          "--format=%(refname) %(objectname)",
          "refs/coordinate/seeds",
        ).split("\n");
        expect(refs.map((line) => line.split(" ")[1]).toSorted()).toEqual([tip, base].toSorted());
        expect(g(target, "cat-file", "-t", tip)).toBe("commit");
        expect(g(target, "merge-base", "--is-ancestor", base, tip)).toBe("");
        expect(g(source, "show-ref")).toBe(beforeSource);
        expect(g(target, "show-ref", "--heads")).toBe(beforeTarget);
        expect(readFileSync(join(source, "dirty"), "utf8")).toBe("untouched");
        expect(h.calls.filter((script) => script.includes("base64 -d")).length > 1).toBe(true);
      }),
  );

  for (const mode of ["corrupt", "format", "chunk-result"] as const) {
    it.effect(`fails closed on ${mode}`, () =>
      Effect.gen(function* () {
        const source = initRepo();
        const target = initRepo();
        const oid = g(source, "rev-parse", "HEAD");
        const before = g(target, "show-ref");
        const h = harness(mode);
        const result = yield* Effect.flip(
          seedRemoteCommits("test-machine", target, source, [oid]).pipe(Effect.provide(h.layer)),
        );
        expect(result).toBeInstanceOf(RemoteSeedError);
        expect(g(target, "show-ref")).toBe(before);
        expect(g(target, "for-each-ref", "refs/coordinate/seeds")).toBe("");
        for (const script of h.calls) {
          const dir = script.match(/\/tmp\/coordinate-seed-[0-9a-f]{32}/)?.[0];
          if (dir !== undefined) expect(existsSync(dir)).toBe(false);
        }
        expect(h.calls.some((script) => script.includes("git bundle unbundle"))).toBe(
          mode === "corrupt",
        );
      }),
    );
  }
  it.effect("rejects a different target object format", () =>
    Effect.gen(function* () {
      const source = initRepo();
      const target = initRepo();
      const oid = g(source, "rev-parse", "HEAD");
      const real = realProc(process.env);
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) =>
            argv[0] === "hc"
              ? Effect.succeed({ exitCode: 0, stdout: "sha256\n", stderr: "" })
              : real.run(argv, options),
        }),
      );
      const error = yield* Effect.flip(
        seedRemoteCommits("test-machine", target, source, [oid]).pipe(Effect.provide(layer)),
      );
      expect(error.message).toBe("target object format mismatch or malformed result");
    }),
  );
  it.effect("retries without another transfer and rejects conflicting retained refs", () =>
    Effect.gen(function* () {
      const source = initRepo();
      const target = initRepo();
      const oid = g(source, "rev-parse", "HEAD");
      const h = harness();
      yield* seedRemoteCommits("test-machine", target, source, [oid]).pipe(Effect.provide(h.layer));
      const calls = h.calls.length;
      yield* seedRemoteCommits("test-machine", target, source, [oid]).pipe(Effect.provide(h.layer));
      expect(h.calls.slice(calls).some((s) => s.includes("base64 -d"))).toBe(false);
      expect(g(target, "for-each-ref", "--format=%(refname)", "refs/coordinate/seeds")).toBe(
        `refs/coordinate/seeds/${oid}`,
      );
      commitFile(target, "other", "different");
      const other = g(target, "rev-parse", "HEAD");
      g(target, "update-ref", `refs/coordinate/seeds/${oid}`, other);
      const error = yield* Effect.flip(
        seedRemoteCommits("test-machine", target, source, [oid]).pipe(Effect.provide(h.layer)),
      );
      expect(error).toBeInstanceOf(RemoteSeedError);
      expect(g(target, "rev-parse", `refs/coordinate/seeds/${oid}`)).toBe(other);
    }),
  );
  it.effect("accepts identical ref races but never overwrites a conflicting race", () =>
    Effect.gen(function* () {
      const source = initRepo();
      const target = initRepo();
      commitFile(source, "new", "new");
      const oid = g(source, "rev-parse", "HEAD");
      const other = g(target, "rev-parse", "HEAD");
      g(target, "fetch", "--no-write-fetch-head", source, oid);
      const real = realProc(process.env);
      let raceValue = oid;
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            if (argv[0] !== "hc") return real.run(argv, options);
            if (argv.at(-1)?.includes("git bundle unbundle"))
              g(target, "update-ref", `refs/coordinate/seeds/${oid}`, raceValue);
            return real.run(argv.slice(argv.indexOf("--") + 1), options);
          },
        }),
      );
      yield* seedRemoteCommits("test-machine", target, source, [oid]).pipe(Effect.provide(layer));
      expect(g(target, "rev-parse", `refs/coordinate/seeds/${oid}`)).toBe(oid);
      g(target, "update-ref", "-d", `refs/coordinate/seeds/${oid}`, oid);
      raceValue = other;
      const error = yield* Effect.flip(
        seedRemoteCommits("test-machine", target, source, [oid]).pipe(Effect.provide(layer)),
      );
      expect(error).toBeInstanceOf(RemoteSeedError);
      expect(g(target, "rev-parse", `refs/coordinate/seeds/${oid}`)).toBe(other);
    }),
  );
  it.effect("uses configured execution context and keeps login startup away from chunk stdin", () =>
    Effect.gen(function* () {
      const source = initRepo();
      const target = initRepo();
      const oid = g(source, "rev-parse", "HEAD");
      const dir = tempDir();
      const shell = join(dir, "login-shell");
      writeFileSync(
        shell,
        '#!/bin/sh\nread data || :\nprintf "startup noise\\n"\nprintf "PATH=%s\\n" "$PATH"\n',
      );
      chmodSync(shell, 0o700);
      const real = realProc(process.env);
      const seen: Array<Record<string, string> | undefined> = [];
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            seen.push(options?.env);
            return real.run(argv[0] === "hc" ? argv.slice(argv.indexOf("--") + 1) : argv, options);
          },
        }),
      );
      const configured = {
        ...process.env,
        SHELL: shell,
        COORDINATE_HC: "/configured/hc",
        HC_SOCKET: "/configured/socket",
        GIT_DIR: "/bad/repo",
      };
      yield* seedRemoteCommits("test-machine", target, source, [oid]).pipe(
        Effect.provide(layer),
        Effect.provideService(ConfigProvider.ConfigProvider, envProvider(configured)),
      );
      expect(
        seen.every(
          (env) =>
            env?.COORDINATE_HC === "/configured/hc" &&
            env.HC_SOCKET === "/configured/socket" &&
            env.GIT_DIR === undefined,
        ),
      ).toBe(true);
      expect(g(target, "rev-parse", `refs/coordinate/seeds/${oid}`)).toBe(oid);
    }),
  );
  it.effect("bounds bundle output before transfer", () =>
    Effect.gen(function* () {
      const source = initRepo();
      const target = initRepo();
      commitFile(source, "large", randomBytes(300_000).toString("base64"));
      const oid = g(source, "rev-parse", "HEAD");
      const h = harness();
      const error = yield* Effect.flip(
        seedRemoteCommits("test-machine", target, source, [oid]).pipe(
          Effect.provide(h.layer),
          Effect.provideService(RemoteSeedLimits, { bytes: 8192, durationMs: 30_000 }),
        ),
      );
      expect(error).toBeInstanceOf(RemoteSeedError);
      expect(h.calls.some((s) => s.includes("base64 -d"))).toBe(false);
      expect(g(target, "for-each-ref", "refs/coordinate/seeds")).toBe("");
    }),
  );
  it.live("bounds the whole operation when the transport stalls", () =>
    Effect.gen(function* () {
      const source = initRepo();
      const target = initRepo();
      const oid = g(source, "rev-parse", "HEAD");
      const real = realProc(process.env);
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => (argv[0] === "hc" ? Effect.never : real.run(argv, options)),
        }),
      );
      const error = yield* Effect.flip(
        seedRemoteCommits("test-machine", target, source, [oid]).pipe(
          Effect.provide(layer),
          Effect.provideService(RemoteSeedLimits, { bytes: 8192, durationMs: 500 }),
        ),
      );
      expect(error.message).toBe("seed operation timed out");
      expect(g(target, "for-each-ref", "refs/coordinate/seeds")).toBe("");
    }),
  );
  it.effect("rejects invalid IDs and subprocess failures", () =>
    Effect.gen(function* () {
      const source = initRepo();
      const target = initRepo();
      const h = harness();
      const invalid = yield* Effect.flip(
        seedRemoteCommits("test-machine", target, source, ["HEAD"]).pipe(Effect.provide(h.layer)),
      );
      expect(invalid.message).toBe("invalid seed inputs");
      const missing = yield* Effect.flip(
        seedRemoteCommits("test-machine", target, source, ["a".repeat(40)]).pipe(
          Effect.provide(h.layer),
        ),
      );
      expect(missing.message.startsWith("git failed")).toBe(true);
      expect(h.calls).toEqual([]);
    }),
  );
});
