import { describe, expect, it } from "@effect/vitest";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { processMachine, tempDir, withProc, failureIn } from "./fixture.ts";
import { FAKE_CORE, fakeProc } from "./proc.ts";
import {
  ownedBy,
  parsePs,
  parseRemoteScan,
  remoteRealPath,
  scanProcesses,
  type StopOptions,
  stopProcesses,
  teardownEnded,
} from "./processes.ts";

const STOP: StopOptions = { graceMs: 0, pollMs: 0, selfPid: "999999" };
const HOLD = "/Apps/Herdr Core.app/Contents/MacOS/herdr-core hold --socket /s.sock";
const WT = "/r/.claude/worktrees/x";
const fakeExecOn = (_machine: string, script: string) =>
  Effect.sync(() => {
    const result = Bun.spawnSync({
      cmd: ["/bin/sh", "-c", script],
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  });

describe("remoteRealPath", () => {
  it.effect("resolves through missing parents to the nearest existing ancestor", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const existing = join(root, "existing");
      mkdirSync(existing);
      symlinkSync(existing, join(root, "alias"));
      const missing = join(root, "alias", "missing-parent", "nested", "worktree");

      yield* Effect.gen(function* () {
        expect(yield* withProc(remoteRealPath("fake", missing, fakeExecOn))).toBe(
          `${join(existing, "missing-parent", "nested", "worktree")}\n`,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(root, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );
});

describe("parsePs", () => {
  it("reads pid, parent, start time and command line", () => {
    expect(parsePs("  812     1 Mon Nov  2 04:50:09 2026 node server.js --port 1\n")).toEqual([
      {
        pid: "812",
        ppid: "1",
        started: "Mon Nov 2 04:50:09 2026",
        args: "node server.js --port 1",
      },
    ]);
  });
});

describe("scanProcesses", () => {
  it.effect("uses /proc cwd links on Linux without requiring lsof", () =>
    Effect.gen(function* () {
      const fake = fakeProc(
        (argv) => {
          if (argv[0] === "sh")
            return {
              exitCode: 0,
              stdout: "/proc/20/cwd -> /tmp/worktree\n/proc/21/cwd -> /tmp/worktree/sub\n",
              stderr: "",
            };
          if (argv[0] === "ps")
            return {
              exitCode: 0,
              stdout:
                " 20 1 Mon Nov  2 04:50:09 2026 node dev\n 21 20 Mon Nov  2 04:50:10 2026 node child\n",
              stderr: "",
            };
          throw new Error(`unexpected command: ${argv.join(" ")}`);
        },
        { core: FAKE_CORE, platform: "linux" },
      );
      const table = yield* withProc(scanProcesses(), fake.layer);
      expect(table.held.map(({ pid, fd, path }) => [pid, fd, path])).toEqual([
        ["20", "cwd", "/tmp/worktree"],
        ["21", "cwd", "/tmp/worktree/sub"],
      ]);
      expect([...ownedBy(table, "/tmp/worktree")]).toEqual(["20", "21"]);
    }),
  );

  it.effect("normalizes deleted cwd links and reports an unreadable restricted /proc scan", () =>
    Effect.gen(function* () {
      const deletedPath = "/tmp/coordinate-deleted-cwd-that-does-not-exist";
      const readable = fakeProc(
        (argv) =>
          argv[0] === "sh"
            ? {
                exitCode: 0,
                stdout: `/proc/20/cwd -> ${deletedPath} (deleted)\n`,
                stderr: "",
              }
            : {
                exitCode: 0,
                stdout: " 20 1 Mon Nov  2 04:50:09 2026 node dev\n",
                stderr: "",
              },
        { core: FAKE_CORE, platform: "linux" },
      );
      const table = yield* withProc(scanProcesses(), readable.layer);
      expect(table.held.map(({ pid, path }) => [pid, path])).toEqual([["20", deletedPath]]);

      const restricted = fakeProc(() => ({ exitCode: 0, stdout: "", stderr: "" }), {
        core: FAKE_CORE,
        platform: "linux",
      });
      const error = yield* failureIn(scanProcesses(), restricted.layer);
      expect((error as { message: string }).message).toBe(
        "no process cwd links could be read; /proc may be restricted or unavailable",
      );
    }),
  );

  it.effect("reports the shell's error when the Linux /proc scan fails", () =>
    Effect.gen(function* () {
      const fake = fakeProc(
        (argv) =>
          argv[0] === "sh"
            ? { exitCode: 1, stdout: "", stderr: "sh: /proc: permission denied" }
            : { exitCode: 0, stdout: " 20 1 Mon Nov  2 04:50:09 2026 node dev\n", stderr: "" },
        { core: FAKE_CORE, platform: "linux" },
      );
      const error = yield* failureIn(scanProcesses(), fake.layer);
      expect(error).toMatchObject({
        command: "/proc cwd scan",
        kind: "command_failed",
        message: "sh: /proc: permission denied",
      });
      expect(fake.calls.map((call) => call.argv[0])).toEqual(["sh"]);
    }),
  );

  it.effect("runs lsof, never the /proc scan, on macOS", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        argv[0] === "lsof"
          ? { exitCode: 0, stdout: "p20\ncnode\nfcwd\nn/tmp/worktree\n", stderr: "" }
          : { exitCode: 0, stdout: " 20 1 Mon Nov  2 04:50:09 2026 node dev\n", stderr: "" },
      );
      const table = yield* withProc(scanProcesses(), fake.layer);
      expect(table.held).toEqual([
        { pid: "20", command: "node", fd: "cwd", path: "/tmp/worktree" },
      ]);
      expect(fake.calls.map((call) => call.argv[0])).toEqual(["lsof", "ps"]);
    }),
  );

  it.effect("reports lsof's error when the macOS scan fails", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({ exitCode: 2, stdout: "", stderr: "lsof: boom" }));
      const error = yield* failureIn(scanProcesses(), fake.layer);
      expect(error).toMatchObject({
        command: "lsof",
        kind: "command_failed",
        message: "lsof: boom",
      });
    }),
  );

  it.effect("fails rather than return an empty table when ps rows do not parse", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        argv[0] === "lsof"
          ? { exitCode: 0, stdout: "p5\ncherdr-core\nfcwd\nn/\n", stderr: "" }
          : { exitCode: 0, stdout: "5 1 lun. 23 nov. 04:50:09 2026 herdr-core hold\n", stderr: "" },
      );
      const error = yield* failureIn(scanProcesses(), fake.layer);
      expect(String((error as { kind?: string }).kind)).toBe("unreadable_output");
    }),
  );
});

describe("parseRemoteScan", () => {
  it.effect("parses Linux cwd links and preserves names for existence checks", () =>
    Effect.gen(function* () {
      const table = parseRemoteScan(
        yield* Effect.promise(() =>
          Bun.file(new URL("../testdata/remote-scan-linux.txt", import.meta.url)).text(),
        ),
      );
      expect(table.held.map(({ pid, path }) => [pid, path])).toEqual([
        ["100", "/"],
        ["101", "/tmp/worktree"],
        ["102", "/tmp/name (deleted)"],
      ]);
    }),
  );

  it.effect("parses Darwin lsof cwd records", () =>
    Effect.gen(function* () {
      const table = parseRemoteScan(
        yield* Effect.promise(() =>
          Bun.file(new URL("../testdata/remote-scan-darwin.txt", import.meta.url)).text(),
        ),
      );
      expect(table.held.map(({ pid, command, fd, path }) => [pid, command, fd, path])).toEqual([
        ["100", "sh", "cwd", "/"],
        ["101", "node", "cwd", "/private/tmp/worktree"],
      ]);
    }),
  );
});

describe("ownedBy", () => {
  it.effect(
    "takes orphans rooted in the folder with their descendants, and nothing a terminal or app holds",
    () =>
      Effect.gen(function* () {
        const machine = processMachine([
          { pid: 5, ppid: 1, args: `herdr-core hold`, cwd: "/" },
          { pid: 20, ppid: 1, args: "sh -c pnpm dev", cwd: WT },
          { pid: 21, ppid: 20, args: "node wrangler dev", cwd: `${WT}/apps/server` },
          { pid: 22, ppid: 21, args: "chrome --headless", cwd: "/" },
          { pid: 30, ppid: 5, args: "sh preview", cwd: WT },
          { pid: 31, ppid: 30, args: "node preview", cwd: WT },
          { pid: 40, ppid: 1, args: "Ghostty", cwd: "/" },
          { pid: 41, ppid: 40, args: "zsh", cwd: WT },
          { pid: 50, ppid: 1, args: "node other", cwd: "/r/.claude/worktrees/xy" },
        ]);
        const fake = fakeProc((argv) =>
          argv[0] === "ps"
            ? {
                ...machine.answer(argv),
                stdout: machine.answer(argv).stdout.replace("herdr-core hold", HOLD),
              }
            : machine.answer(argv),
        );
        const table = yield* withProc(scanProcesses(), fake.layer);
        expect([...table.core]).toEqual(["5"]);
        expect([...ownedBy(table, WT)].toSorted()).toEqual(["20", "21", "22"]);
      }),
  );
});

describe("stopProcesses", () => {
  it.effect("sends SIGTERM, then SIGKILL to what ignores it, and prints each pid", () =>
    Effect.gen(function* () {
      const machine = processMachine(
        [
          { pid: 20, ppid: 1, args: "node dev", cwd: WT },
          { pid: 21, ppid: 1, args: "bun stubborn.ts", cwd: WT },
        ],
        { TERM: [21] },
      );
      const fake = fakeProc(machine.answer);
      const rows = parsePs(machine.answer(["ps"]).stdout);
      const result = yield* withProc(stopProcesses(rows, STOP), fake.layer);
      expect(result.lines).toEqual(["stopped 20 node dev", "stopped 21 bun stubborn.ts (SIGKILL)"]);
      expect(machine.kills).toEqual([
        ["kill", "-TERM", "20", "21"],
        ["kill", "-KILL", "21"],
      ]);
      expect(result.survivors).toEqual([]);
    }),
  );

  it.effect("reports a process that survives SIGKILL", () =>
    Effect.gen(function* () {
      const machine = processMachine([{ pid: 20, ppid: 1, args: "node dev", cwd: WT }], {
        TERM: [20],
        KILL: [20],
      });
      const fake = fakeProc(machine.answer);
      const result = yield* withProc(
        stopProcesses(parsePs(machine.answer(["ps"]).stdout), STOP),
        fake.layer,
      );
      expect(result.lines).toEqual(["could not stop 20 node dev: still running after SIGKILL"]);
      expect(result.survivors.map((row) => row.pid)).toEqual(["20"]);
    }),
  );

  it.effect("leaves a pid reused by a later process, and this command's own ancestry", () =>
    Effect.gen(function* () {
      const machine = processMachine([
        { pid: 20, ppid: 1, args: "node dev", cwd: WT },
        { pid: 30, ppid: 1, args: "zsh", cwd: WT },
        { pid: 31, ppid: 30, args: "bun coordinate.ts sweep remove", cwd: WT },
      ]);
      const fake = fakeProc(machine.answer);
      const reused = {
        pid: "20",
        ppid: "1",
        started: "Sun Nov 22 01:00:00 2026",
        args: "node dev",
      };
      const rows = parsePs(machine.answer(["ps"]).stdout).filter((row) => row.pid !== "20");
      const result = yield* withProc(
        stopProcesses([reused, ...rows], { ...STOP, selfPid: "31" }),
        fake.layer,
      );
      expect(result.lines).toEqual([
        "left 30 zsh: it runs this command",
        "left 31 bun coordinate.ts sweep remove: it runs this command",
      ]);
      expect(machine.kills).toEqual([]);
    }),
  );

  it.effect("signals nothing when given nothing", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => {
        throw new Error("no process may be read or signalled");
      });
      expect(yield* withProc(stopProcesses([], STOP), fake.layer)).toEqual({
        lines: [],
        survivors: [],
      });
    }),
  );
});

const core = (machine: ReturnType<typeof processMachine>) =>
  fakeProc((argv) => {
    const out = machine.answer(argv);
    return argv[0] === "lsof"
      ? { ...out, stdout: out.stdout.replace("c/Apps/Herdr", "cherdr-core") }
      : out;
  });

describe("teardownEnded", () => {
  const start = [
    { pid: 5, ppid: 1, args: HOLD, cwd: "/" },
    { pid: 10, ppid: 5, args: "claude --session-id s-1", cwd: WT },
    { pid: 11, ppid: 10, args: "node chrome-devtools-mcp", cwd: "/" },
    { pid: 20, ppid: 1, args: "pnpm dev", cwd: WT },
    { pid: 60, ppid: 5, args: "sh preview", cwd: WT },
  ];

  it.effect("stops the terminal's tree and the worktree's orphans, never another terminal's", () =>
    Effect.gen(function* () {
      const machine = processMachine(start);
      const fake = core(machine);
      const before = yield* withProc(scanProcesses(), fake.layer);
      const lines = yield* withProc(
        teardownEnded({ name: "fix-a", rootPid: 10, worktree: WT }, before, STOP),
        fake.layer,
      );
      expect(lines).toEqual([
        "processes of fix-a:",
        "  stopped 10 claude --session-id s-1",
        "  stopped 11 node chrome-devtools-mcp",
        "  stopped 20 pnpm dev",
      ]);
      expect([...machine.alive].toSorted()).toEqual([5, 60]);
    }),
  );

  it.effect("leaves the tree alone when its root is not a local Herdr terminal process", () =>
    Effect.gen(function* () {
      const machine = processMachine(start);
      const fake = core(machine);
      const before = yield* withProc(scanProcesses(), fake.layer);
      const lines = yield* withProc(
        teardownEnded({ name: "fix-a", rootPid: 20, worktree: undefined }, before, STOP),
        fake.layer,
      );
      expect(lines).toEqual([
        "no processes of fix-a were left running",
        "  pid 20 is not a local Herdr terminal process, so its tree was left alone",
      ]);
      expect(machine.kills).toEqual([]);
    }),
  );
});
