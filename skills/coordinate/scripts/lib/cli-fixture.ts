import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { ConfigProvider, Console, Effect, Layer } from "effect";
import { runCli } from "../coordinate.ts";
import { CliExit, envProvider, Stdin, StdoutLine } from "./cli-runtime.ts";
import { backendSandbox, type CliResult, stubSpecOf, type StubSpec } from "./fixture.ts";
import { HerdrDocs } from "./herdr-docs.ts";
import { fileDocTransport, serveDocFile } from "./herdr-docs-fake.ts";
import { FAKE_CORE, Platform, Proc, realProc, type RunOutput } from "./proc.ts";

/**
 * A Console that records what a command prints: `log` and `info` to stdout, `error` and `warn`
 * to stderr, each call one line formatted as `console.log` formats it.
 * @returns The console and the text written so far.
 */
export const capturedConsole = () => {
  let stdout = "";
  let stderr = "";
  const out = (...args: ReadonlyArray<unknown>) => {
    stdout += `${format(...args)}\n`;
  };
  const err = (...args: ReadonlyArray<unknown>) => {
    stderr += `${format(...args)}\n`;
  };
  const console: Console.Console = Object.assign(Object.create(globalThis.console), {
    log: out,
    info: out,
    error: err,
    warn: err,
  });
  return { console, output: () => ({ stdout, stderr }) };
};

const answer = (stdout: string, exitCode = 0, stderr = ""): RunOutput => ({
  exitCode,
  stdout,
  stderr,
});

const record = (path: string, argv: readonly string[]): void =>
  appendFileSync(path, `${argv.slice(1).join(" ")}\n`);

// The `hc` stub `cliEnv` writes, answered in-process: `get`, `ls`, `run`, `file`, `server`,
// `machine` and `connect` (served from the fake cores file) as the script answers them.
const hcAnswer = (spec: StubSpec, argv: readonly string[], stdin: string | undefined) =>
  Effect.promise(async (): Promise<RunOutput> => {
    record(join(spec.bin, "calls.log"), argv);
    const args = argv.slice(1);
    switch (args[0]) {
      case "get": {
        const known = spec.terminals[args[1] ?? ""];
        if (known !== undefined) return answer(JSON.stringify(known));
        return spec.getError === undefined
          ? answer(JSON.stringify({ address: "t1", state: "live", labels: spec.labels }))
          : answer(
              "",
              1,
              JSON.stringify({
                error: { kind: spec.getError, message: "herdr-core is not answering" },
              }),
            );
      }
      case "ls": {
        const joined = args.join(" ");
        for (const [filter, listing] of Object.entries(spec.lists))
          if (
            filter.startsWith("=")
              ? joined === filter.slice(1)
              : ` ${joined} `.includes(` ${filter} `)
          )
            return answer(JSON.stringify({ terminals: listing }));
        return answer('{"terminals":[]}');
      }
      case "run":
        return answer('{"address":"t-watch"}');
      case "file":
        return args[1] === "read"
          ? answer("", 1, '{"error":{"kind":"not_found","message":"no such file"}}')
          : answer("{}");
      case "connect":
        return answer(await serveDocFile(spec.docs, stdin ?? ""));
      case "server":
        return answer(JSON.stringify({ core: { id: "0", name: FAKE_CORE } }));
      case "machine":
        return answer(JSON.stringify({ machines: [{ name: "fake-remote", state: "connected" }] }));
      default:
        return answer("{}");
    }
  });

// The `herdr-app` stub: `do space.new` makes sp9, `ls` lists no spaces, anything else is `{}`.
const appAnswer = (spec: StubSpec, argv: readonly string[]): RunOutput => {
  record(join(spec.bin, "app-calls.log"), argv);
  if (argv[1] === "do" && argv[2] === "space.new")
    return answer('{"space":"sp9","tab":"tab9","terminal":"t6"}');
  if (argv[1] === "ls" && argv.length === 2) return answer('{"spaces":[]}');
  return answer("{}");
};

/**
 * A `Proc` that answers as `cliEnv`'s stubs do, without starting them: `hc` and `herdr-app` (each
 * call appended to the same logs), `lsof` (one process outside the state dir), `ps` (an empty
 * process table for the start-time read) and `kill` (recorded in kill-calls.log, signals nothing).
 * Every other program, git included, runs for real with `env` by default. `Platform` is pinned to
 * darwin, so the process scan asks the `lsof` answer on any host.
 * @param env An environment `cliEnv` returned.
 * @returns The layer.
 */
export const stubProc = (env: Record<string, string>): Layer.Layer<Proc> => {
  const spec = stubSpecOf(env);
  const real = realProc(env);
  return Layer.merge(
    Layer.succeed(
      Proc,
      Proc.of({
        run: (argv, options) => {
          if (argv[0] === "hc") return hcAnswer(spec, argv, options?.stdin);
          if (argv[0] === "herdr-app") return Effect.sync(() => appAnswer(spec, argv));
          if (argv[0] === "lsof") return Effect.succeed(answer("p1\ncinit\nn/\n"));
          if (argv[0] === "ps" && argv.some((arg) => arg.includes("lstart")))
            return Effect.succeed(answer(""));
          if (argv[0] === "kill")
            return Effect.sync(() => {
              record(join(spec.bin, "kill-calls.log"), argv);
              return answer("");
            });
          return real.run(argv, options);
        },
      }),
    ),
    Layer.succeed(Platform, "darwin"),
  );
};

/**
 * `stubProc` with some calls answered first: `override` returns the output for a call it handles,
 * or undefined to leave the call to the stubs.
 * @param env An environment `cliEnv` returned.
 * @param override Answers ahead of the stubs.
 * @returns The layer.
 */
export const stubProcWith = (
  env: Record<string, string>,
  override: (argv: readonly string[]) => RunOutput | undefined,
): Layer.Layer<Proc> =>
  Layer.merge(
    Layer.effect(
      Proc,
      Effect.gen(function* () {
        const stubs = yield* Proc;
        return Proc.of({
          run: (argv, options) => {
            const answered = override(argv);
            return answered === undefined ? stubs.run(argv, options) : Effect.succeed(answered);
          },
        });
      }),
    ).pipe(Layer.provide(stubProc(env))),
    Layer.succeed(Platform, "darwin"),
  );

/**
 * `HerdrDocs` over `cliEnv`'s fake cores file, in this process: the same documents the fixture's
 * `readState` and `writeState` see. Subscriptions are refused, so readers poll.
 * @param env An environment `cliEnv` returned.
 * @returns The layer.
 */
export const stubDocs = (env: Record<string, string>): Layer.Layer<HerdrDocs> =>
  Layer.succeed(
    HerdrDocs,
    HerdrDocs.of({
      transport: fileDocTransport(stubSpecOf(env).docs),
      subscribe: () => ({ ready: Promise.resolve(false), close: () => undefined }),
    }),
  );

/**
 * Run one coordinate command in this process, as the spawned CLI would with `env`: Config reads
 * `env`, output is captured, `hc` and `herdr-app` answer as `cliEnv`'s stubs, documents come from
 * its fake cores, and the exit code comes back instead of ending the process.
 * @param args Arguments after the program name.
 * @param env An environment `cliEnv` returned.
 * @param options `stdin`: what the command reads from stdin; `proc`: a `Proc` in place of the stubs.
 * @returns The run, as `CliResult`.
 */
export const cli = (
  args: string[],
  env: Record<string, string>,
  options: { stdin?: string; proc?: Layer.Layer<Proc> } = {},
): Effect.Effect<CliResult> =>
  Effect.gen(function* () {
    const captured = capturedConsole();
    const exit = yield* runCli(args).pipe(
      Effect.as(0),
      Effect.catchTag("CliExit", (failure: CliExit) => Effect.succeed(failure.code)),
      Effect.provide(Layer.merge(options.proc ?? stubProc(env), stubDocs(env))),
      Effect.provideService(Console.Console, captured.console),
      Effect.provideService(Stdin, Effect.succeed(options.stdin ?? "")),
      Effect.provideService(StdoutLine, (line) => Promise.resolve(captured.console.log(line))),
      Effect.provideService(ConfigProvider.ConfigProvider, envProvider(env)),
    );
    return { args, exit, ...captured.output() };
  });

/**
 * `backendSandbox` with its commands run in this process through `cli`: `run` and
 * `startOtherDomain` return the run as an Effect instead of spawning the CLI.
 * @param made The calling test file's `removeAfterAll` list, which gets each state dir.
 * @returns A sandbox factory taking what `backendSandbox`'s does.
 */
export const inProcessSandbox = (made: string[]) => {
  const sandbox = backendSandbox(made);
  return (...setup: Parameters<typeof sandbox>) => {
    const box = sandbox(...setup);
    const run = (args: string[], commandEnv: Record<string, string> = box.env) =>
      cli(args, commandEnv);
    const startOtherDomain = (domain: "web" | "ops") =>
      run(["start", domain], { ...box.env, HC_TERMINAL_ID: `t-${domain}` });
    return { ...box, run, startOtherDomain };
  };
};
