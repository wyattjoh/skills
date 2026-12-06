---
description: Require positive and exact expectations in test files, and sanitized environments for git spawns
alwaysApply: true
---

# Git fixtures must sanitize the environment

Never spawn `git` from a test with the inherited environment. `git -C <dir>`
does not override `GIT_DIR`: when that variable is set, git resolves the
repository from the environment and treats `-C` as a plain chdir.

Spawn through the shared helper, which strips the repository-location
variables:

```ts
import { spawnGit } from "./git-env.ts";

const result = spawnGit(["-C", dir, "init", "-q", "-b", "main"]);
expect(result.exitCode).toBe(0);
```

lefthook runs `bun run verify` (and with it the test suite) from `pre-push`, and a hook invoked inside a linked
worktree has `GIT_DIR` set to `.git/worktrees/<name>`. A fixture that inherits
it writes to the developer's real repository: `git init` re-inits that gitdir
and, because it has no work tree, sets `core.bare=true` in the _shared_ config,
breaking every worktree, and fixture commits land on a real branch.

`git init` is the most dangerous call in a fixture, because it fails silently:
the fixture directory gets no `.git` at all, and the commits go elsewhere.

A regression guard lives in
`skills/workspaces/scripts/lib/git-env.test.ts`. It points `GIT_DIR` at a decoy
repository, runs a fixture through `spawnGit`, and asserts the decoy still has
exactly one commit and an empty tree.

Skills ship independently, so a skill outside `workspaces` duplicates the small
key list rather than importing across skill directories.

# Spawned helpers must receive an explicit environment

Bun's `spawn` and `spawnSync` ignore runtime changes to `process.env` when
`env` is omitted; children inherit the environment the test process started
with. Always pass `env` (at minimum `env: process.env`) when a test spawns a
helper CLI. In particular, explicitly pass sandbox paths such as
`XDG_STATE_HOME` so spawned helpers cannot write to real user state.

When the parent has a TTY, vitest's workers can inherit `FORCE_COLOR`, and a
spawned Bun CLI then wraps `console.error` output in ANSI codes. The root
`test-setup.ts` (vitest `setupFiles` in `vitest.config.ts`, run before each
test file in every `forks` worker) deletes it, so exact stderr assertions hold in
both interactive and piped runs. Keep that setup file.

# Temp dirs live in the run's private TMPDIR

The same setup file points `TMPDIR` at a private `skills-test-<pid>-*` dir per test
file and removes it when the file ends, or when the worker exits, including on SIGINT,
SIGTERM or SIGHUP. `test-global-setup.ts` (vitest `globalSetup`, once per run before any
worker starts) first removes earlier runs' dirs whose owning pid is gone (or, for a dir
with no pid in its name, older than a day), never one a live run owns. Coordinate's `tempDir`
registers its dirs for removal there, and the run fails when any other
`coordinate-*` dir remains, so a raw `mkdtempSync` fixture must remove its own
dir in `finally` or `afterAll`. Leaked fixtures once piled up by the tens of
thousands in the host's TMPDIR and kept fseventsd busy. The `plugins/coordinate/herdr`
suite stays on `bun:test` with its own `bunfig.toml` preloads and no such guard, so its fixtures must clean up
themselves.

A test that needs a directory outside Git must not assume TMPDIR is outside a
checkout: sandboxed runs put it inside the worktree, and Git then discovers the
enclosing repository. Use a directory below a `.git` file that names no
repository (coordinate's `outsideGitDir`, workspaces' `makePlainDir`), which
stops discovery. `GIT_CEILING_DIRECTORIES` cannot do it, because every git spawn
strips that variable.

# Caches outside the run's TMPDIR

`bun run test` and the setup file set `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`, so test
processes and the CLIs they spawn write no Bun transpiler cache under
`XDG_CACHE_HOME`; the cache made no measurable difference to suite time. A bare
`bun --bun vitest run` still caches for its workers, since they compile before the
setup file runs.
Caches that belong to the tools on `PATH` are left alone on purpose: `mise` shims
update the user's mise cache and state when a test spawns `bun`, and the
`plugins/coordinate/herdr` checks use Herdr's own data and cache homes. Those are
the tools' normal state, not fixtures.

# CLIs are tested in-process through their run Effect

Each skill CLI exposes a run Effect called with argv (coordinate's
`runCoordinateCli`, workspaces' `runWorkspaceCli`). Env reads go through Effect
`Config`, output through `Console`, and an exit code is a typed `CliExit { code }`
failure. Only the entry point maps the Exit to an exit code and calls
`process.exit` or sets `process.exitCode`. A script copied alone to machines
without `node_modules` (coordinate's `outbox.ts`) cannot import `effect`; it
exposes a plain seam instead, taking argv and injected output and returning the
exit code.

A test drives that Effect with argv in and exact stdout, stderr and exit code out,
providing only layers: a `ConfigProvider` built from an env map, a captured
`Console`, and the skill's I/O services (coordinate's fake `Proc`, `GitExec`).
Pure lib functions stay plain unit tests.

```ts
// skills/workspaces/scripts/workspace.test.ts
const runCli = (argv: string[]) =>
  Effect.gen(function* () {
    const captured = captureConsole();
    const code = yield* runWorkspaceCli(argv).pipe(
      Effect.provideService(Console.Console, captured.console),
      Effect.as(0),
      Effect.catchTag("CliExit", (exit) => Effect.succeed(exit.code)),
    );
    return { code, stdout: captured.stdout.join("\n"), stderr: captured.stderr.join("\n") };
  });

expect(yield * runCli(["member-dir", "--member", "nope", "--workspace", root])).toEqual({
  code: 1,
  stdout: "",
  stderr: 'workspaces: unknown member "nope" (declared: app)',
});
```

Keep about one real-process smoke test per top-level command group, spawning
`bun <cli>.ts` with the existing stubs and an explicit `env`; every other CLI test
runs in-process. Coordinate's smoke tests run on both backends; elsewhere in
coordinate, `eachBackend` wraps only blocks whose outcome depends on storage
(reads, writes, renames, migration, parity), and other blocks run once on `files`.

Effect tests use `it.effect`, `it.live` and `layer` from `@effect/vitest`; a
test file calls `Effect.runPromise` or `Effect.runSync` nowhere. Each skill keeps
its own copies of the small helpers (captured Console, env ConfigProvider,
`CliExit`), as it does the git-env key list, since skills ship independently.

# Positive test expectations

Do not use vitest's `.not` modifier in expectation chains.

State the expected result directly. Prefer exact strings, objects, arrays,
numeric exit codes, collection sizes, and mock call counts.

```ts
expect(result.exitCode).toBe(1);
expect(renderedItems).toEqual(["first", "second"]);
expect(onSave).toHaveBeenCalledTimes(0);
```

When the behavior under test is that a call completes without throwing, invoke
the function directly. The test runner will fail the test if the call throws.

```ts
createWatchSet(paths, onChange, debounceMs).close();
```

This keeps failures focused on the concrete behavior that changed and avoids
weak assertions that allow many unintended values to pass.

## Filesystem watcher tests

Do not create a native filesystem watcher and immediately write a file in a
unit test. Native watcher registration has no readiness handshake, so the first
event can be missed under parallel load.

Inject a controlled watcher through the fourth `createWatchSet` argument and
emit events synchronously before waiting for the debounced callback.

```ts
const controlled = createControlledWatcher();
const set = createWatchSet(paths, onChange, debounceMs, controlled.watchPath);

controlled.emit(paths[0]);
```

Keep real filesystem coverage for synchronous behavior such as skipping paths
that do not exist. This preserves integration coverage without depending on OS
event delivery timing.
