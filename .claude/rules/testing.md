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

lefthook runs `bun test` from `pre-push`, and a hook invoked inside a linked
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

When the parent has a TTY, `bun test --parallel` sets `FORCE_COLOR=1` in its
workers, and a spawned Bun CLI then wraps `console.error` output in ANSI codes.
The root `test-setup.ts` preload (wired in `bunfig.toml`) deletes it, so exact
stderr assertions hold in both interactive and piped runs. Keep that preload.

# Temp dirs live in the run's private TMPDIR

The same preload points `TMPDIR` at a private `skills-test-*` dir and removes it
when the run (or, under `--parallel`, each file) ends. Coordinate's `tempDir`
registers its dirs for removal there, and the run fails when any other
`coordinate-*` dir remains, so a raw `mkdtempSync` fixture must remove its own
dir in `finally` or `afterAll`. Leaked fixtures once piled up by the tens of
thousands in the host's TMPDIR and kept fseventsd busy. The `plugins/coordinate/herdr`
suite has its own preloads and no such guard, so its fixtures must clean up
themselves.

# Positive test expectations

Do not use Bun's negation modifier in expectation chains.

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
