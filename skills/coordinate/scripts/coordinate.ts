#!/usr/bin/env bun
import {
  Cause,
  ConfigProvider,
  Console,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Stdio,
  Terminal,
} from "effect";
import { CliConfig, CliError, Command, GlobalFlag } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";
import { COORDINATE_VERSION } from "./lib/version.ts";
import { ListenSpawnService, realListenSpawn } from "./lib/pr-listen.ts";
import { Proc } from "./lib/proc.ts";
import { HerdrDocs } from "./lib/herdr-docs.ts";
import { CliExit, envProvider, OpenWatchScreen, ProcessExit } from "./lib/cli-runtime.ts";
import { normalizeArgs, reportedFailure, stdoutWatchScreen } from "./cli/common.ts";
import {
  answerDialogCommand,
  delegateCommand,
  endCommand,
  fetchCommand,
  handoffAckCommand,
  notifyCommand,
  placementCommand,
  resumeCommand,
  sendCommand,
  spawnCommand,
  startCommand,
  statusCommand,
  stopCommand,
  takeoverCommand,
  verifyCommand,
} from "./cli/session.ts";
import { backlogCommand } from "./cli/backlog.ts";
import { harnessPolicyCommand } from "./cli/harness-policy.ts";
import { askCheckCommand, askCommand, hookCommand, itemCommand } from "./cli/item.ts";
import { findingCommand } from "./cli/finding.ts";
import { retroCommand } from "./cli/retro.ts";
import { wikiCommand } from "./cli/wiki.ts";
import { attentionCommand, panelCommand, queueCommand, watchCommand } from "./cli/watch.ts";
import { sweepCommand } from "./cli/sweep.ts";
import { prCommand, stateCommand } from "./cli/state-pr.ts";

const program = Command.make("coordinate")
  .pipe(
    Command.withDescription(
      "Coordinate one domain's delegates in Herdr. Exit 0 done, 1 refused (act on the message), 2 could not check.",
    ),
  )
  .pipe(
    Command.withSubcommands([
      startCommand,
      takeoverCommand,
      handoffAckCommand,
      stopCommand,
      delegateCommand,
      placementCommand,
      spawnCommand,
      sendCommand,
      answerDialogCommand,
      notifyCommand,
      endCommand,
      resumeCommand,
      verifyCommand,
      fetchCommand,
      statusCommand,
      backlogCommand,
      harnessPolicyCommand,
      askCommand,
      askCheckCommand,
      hookCommand,
      itemCommand,
      findingCommand,
      retroCommand,
      prCommand,
      wikiCommand,
      watchCommand,
      queueCommand,
      attentionCommand,
      panelCommand,
      sweepCommand,
      stateCommand,
    ]),
  );

const cliLayer = (args: readonly string[]) =>
  Layer.mergeAll(
    FileSystem.layerNoop({}),
    Path.layer,
    Stdio.layerTest({ args: Effect.succeed([...args]) }),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(process.stdout.columns ?? 80),
        rows: Effect.succeed(process.stdout.rows ?? 24),
        size: Effect.die("terminal size is unavailable"),
        readInput: Effect.die("terminal input is unavailable"),
        readLine: Effect.die("terminal input is unavailable"),
        display: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("CLI child processes are unavailable")),
    ),
    CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
  );

/**
 * Run the CLI with an explicit argv, without setting the process exit code.
 * @param args Arguments after the program name.
 * @returns The CLI effect, including its structured help events.
 */
export const runCoordinateCli = (args: readonly string[]) =>
  Command.run(program, { version: COORDINATE_VERSION }).pipe(
    Effect.provide(cliLayer(normalizeArgs(args))),
  );

/**
 * Run the CLI with an explicit argv to its exit code: success is exit 0, every other ending a
 * `CliExit` (a usage error 1, help 0, an unexpected failure 2 with its message on stderr). The
 * entry point runs this; tests run it in-process with fake layers.
 * @param args Arguments after the program name.
 * @returns The CLI effect.
 */
export const runCli = (args: readonly string[]) =>
  runCoordinateCli(args).pipe(
    Effect.catchCause((cause) => {
      const failure = reportedFailure(cause);
      if (failure instanceof CliExit) return Effect.fail(failure);
      if (failure instanceof CliError.ShowHelp)
        return failure.errors.length > 0 ? Effect.fail(new CliExit({ code: 1 })) : Effect.void;
      return Effect.andThen(
        Console.error(
          `could not check: ${failure instanceof Error ? `${failure.constructor.name}: ${failure.message}` : Cause.pretty(cause)}`,
        ),
        Effect.fail(new CliExit({ code: 2 })),
      );
    }),
  );

/**
 * The real services the CLI runs on: subprocesses and Herdr documents through `hc`.
 */
export const coordinateLayer = HerdrDocs.layer.pipe(
  Layer.provideMerge(Proc.layer),
  Layer.provideMerge(Layer.succeed(ListenSpawnService, realListenSpawn)),
);

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    runCli(process.argv.slice(2)).pipe(
      Effect.provide(coordinateLayer),
      Effect.provideService(ProcessExit, (code) => process.exit(code)),
      Effect.provideService(OpenWatchScreen, stdoutWatchScreen),
      Effect.provideService(ConfigProvider.ConfigProvider, envProvider(process.env)),
    ),
  );
  if (Exit.isFailure(exit)) {
    const failure = reportedFailure(exit.cause);
    process.exit(failure instanceof CliExit ? failure.code : 2);
  }
}
