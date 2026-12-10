import { afterAll, describe, expect, it } from "@effect/vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { tempDir } from "./fixture.ts";
import { Refused } from "./fleet.ts";
import { cleanGitEnv } from "./git-env.ts";
import { Proc, realProc } from "./proc.ts";
import {
  localSetupHost,
  parseSetup,
  remoteSetupHost,
  runWorktreeSetup,
  SETUP_FILE,
  type SetupHost,
} from "./worktree-setup.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});

const worktree = (declaration: unknown): string => {
  const made = tempDir("coordinate-setup-");
  dirs.push(made);
  if (declaration !== undefined) {
    mkdirSync(join(made, ".claude"));
    writeFileSync(
      join(made, SETUP_FILE),
      typeof declaration === "string" ? declaration : JSON.stringify(declaration),
    );
  }
  return made;
};

// Herdr's reads go through the same fake hc as its exec.
const provided = <A, E>(effect: Effect.Effect<A, E, Proc>) =>
  effect.pipe(Effect.provideService(Proc, fakeHerdr));

// The main checkout holds the same declaration unless a test passes another trust.
const same = (dir: string) => ({ checkout: dir, accept: false });

const run = (host: SetupHost, dir: string, where = "", timeoutMs?: number, trust = same(dir)) =>
  provided(runWorktreeSetup(host, dir, where, trust, timeoutMs));

const refusal = (host: SetupHost, dir: string, where = "", timeoutMs?: number, trust = same(dir)) =>
  provided(
    runWorktreeSetup(host, dir, where, trust, timeoutMs).pipe(
      Effect.flip,
      Effect.map((error) => [error instanceof Refused, error.message]),
    ),
  );

const log = (dir: string): string => readFileSync(join(dir, ".scratch", "setup.log"), "utf8");

// Answers `hc exec --on <machine> --json --timeout <s> -- sh -lc <wrapper> sh <cwd> <argv...>` the
// way Herdr does, running the wrapper here (without a login shell) in the remote core's environment
// and base64-encoding its output, and `hc file read --on <machine> <path> --json` from this
// filesystem. The local hc process's own environment never reaches the remote program.
const fakeHerdrWith = (coreEnv: Record<string, string>): Proc["Service"] => ({
  run: (argv) =>
    Effect.sync(() => {
      if (argv[0] === "hc" && argv[1] === "file" && argv[2] === "read") {
        const path = argv[5] ?? "";
        if (!existsSync(path))
          return {
            exitCode: 1,
            stdout: "",
            stderr: JSON.stringify({ error: { kind: "not_found", message: "no such file" } }),
          };
        const text = readFileSync(path, "utf8");
        const lines = text.split("\n").length;
        return { exitCode: 0, stdout: JSON.stringify({ text, last: lines, lines }), stderr: "" };
      }
      if (argv[0] !== "hc" || argv[1] !== "exec") throw new Error(`unexpected ${argv.join(" ")}`);
      const [, wrapper, ...rest] = argv.slice(argv.indexOf("--") + 2);
      const done = Bun.spawnSync(["sh", "-c", wrapper ?? "", ...rest], {
        env: coreEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          code: done.exitCode,
          stdout: done.stdout.toString("base64"),
          stderr: done.stderr.toString("base64"),
          timed_out: false,
        }),
        stderr: "",
      };
    }),
});

const fakeHerdr = fakeHerdrWith(cleanGitEnv(process.env));

describe("raw-byte host reads", () => {
  it.effect("reports a failed base64 read as unreadable", () =>
    Effect.gen(function* () {
      const host = localSetupHost({
        run: () => Effect.succeed({ exitCode: 1, stdout: "present:", stderr: "read failed" }),
      } as Proc["Service"]);
      const result = yield* host
        .readBytes("/tmp/settings.json")
        .pipe(Effect.provideService(Proc, fakeHerdr));
      expect(result).toEqual({ kind: "unreadable" });
    }),
  );
});

describe("parseSetup", () => {
  it.each([
    [
      '{"worktreeSetup":["bun install","lefthook install"]}',
      { commands: ["bun install", "lefthook install"] },
    ],
    ['{"other":true}', { commands: [] }],
    ["not json", { problem: "is not JSON" }],
    [
      '{"worktreeSetup":"bun install"}',
      { problem: 'needs "worktreeSetup" as a list of command strings' },
    ],
    ['{"worktreeSetup":["bun install"," "]}', { problem: 'has a blank "worktreeSetup" command' }],
  ])("reads %s", (text, expected) => {
    expect(parseSetup(text)).toEqual(expected);
  });
});

describe("runWorktreeSetup on this machine", () => {
  const here = localSetupHost(realProc(process.env));

  it.effect("runs nothing and makes no log without a declaration", () =>
    Effect.gen(function* () {
      const dir = worktree(undefined);
      expect(yield* run(here, dir)).toEqual([]);
      expect(existsSync(join(dir, ".scratch"))).toBe(false);
    }),
  );

  it.effect("runs each command in order in the worktree and logs its output", () =>
    Effect.gen(function* () {
      const dir = worktree({ worktreeSetup: ["echo one > first.txt", "cat first.txt; echo two"] });
      expect(yield* run(here, dir)).toEqual([
        `ran 2 worktree setup commands from ${SETUP_FILE}, log ${dir}/.scratch/setup.log`,
      ]);
      expect(log(dir)).toBe(
        "$ echo one > first.txt\n[exit 0]\n\n$ cat first.txt; echo two\none\ntwo\n[exit 0]\n\n",
      );
    }),
  );

  it.effect(
    "refuses at the first failing command, naming it and the log, and runs no later one",
    () =>
      Effect.gen(function* () {
        const dir = worktree({
          worktreeSetup: ["echo ok", "echo broken >&2; exit 7", "touch later"],
        });
        expect(yield* refusal(here, dir)).toEqual([
          true,
          `worktree setup command 2 of 3 (echo broken >&2; exit 7) exited 7; output in ${dir}/.scratch/setup.log; the worktree ${dir} stays and no harness was started`,
        ]);
        expect(log(dir)).toBe(
          "$ echo ok\nok\n[exit 0]\n\n$ echo broken >&2; exit 7\nbroken\n[exit 7]\n\n",
        );
        expect(existsSync(join(dir, "later"))).toBe(false);
      }),
  );

  it.effect("refuses a command that runs past its timeout", () =>
    Effect.gen(function* () {
      const dir = worktree({ worktreeSetup: ["sleep 5"] });
      expect(yield* refusal(here, dir, "", 200)).toEqual([
        true,
        `worktree setup command 1 of 1 (sleep 5) sh timed out after 0.2s; output in ${dir}/.scratch/setup.log; the worktree ${dir} stays and no harness was started`,
      ]);
    }),
  );

  it.effect("refuses a malformed declaration", () =>
    Effect.gen(function* () {
      const dir = worktree('{"worktreeSetup":[1]}');
      expect(yield* refusal(here, dir)).toEqual([
        true,
        `${dir}/${SETUP_FILE} needs "worktreeSetup" as a list of command strings; the worktree ${dir} stays and no harness was started`,
      ]);
    }),
  );
});

describe("runWorktreeSetup trust", () => {
  const here = localSetupHost(realProc(process.env));
  const declared = { worktreeSetup: ["touch ran"] };

  it.effect("refuses a declaration that differs from the main checkout's, naming the flag", () =>
    Effect.gen(function* () {
      const dir = worktree(declared);
      const main = worktree({ worktreeSetup: ["true"] });
      expect(yield* refusal(here, dir, "", undefined, { checkout: main, accept: false })).toEqual([
        true,
        `${dir}/${SETUP_FILE} differs from the main checkout's ${main}/${SETUP_FILE}, so its setup commands were not run; review the file, then pass --trust-setup to run them. The worktree ${dir} stays and no harness was started`,
      ]);
      expect(existsSync(join(dir, "ran"))).toBe(false);
    }),
  );

  it.effect("refuses a declaration the main checkout lacks", () =>
    Effect.gen(function* () {
      const dir = worktree(declared);
      const main = worktree(undefined);
      const [refused] = yield* refusal(here, dir, "", undefined, { checkout: main, accept: false });
      expect(refused).toBe(true);
      expect(existsSync(join(dir, "ran"))).toBe(false);
    }),
  );

  it.effect("runs a differing declaration when the caller accepted it", () =>
    Effect.gen(function* () {
      const dir = worktree(declared);
      const main = worktree({ worktreeSetup: ["true"] });
      expect(yield* run(here, dir, "", undefined, { checkout: main, accept: true })).toEqual([
        `ran 1 worktree setup command from ${SETUP_FILE}, log ${dir}/.scratch/setup.log`,
      ]);
      expect(existsSync(join(dir, "ran"))).toBe(true);
    }),
  );

  it.effect("runs an identical declaration without the opt-in", () =>
    Effect.gen(function* () {
      const dir = worktree(declared);
      const main = worktree(declared);
      yield* run(here, dir, "", undefined, { checkout: main, accept: false });
      expect(existsSync(join(dir, "ran"))).toBe(true);
    }),
  );
});

describe("runWorktreeSetup on another machine", () => {
  const fakeRemote = remoteSetupHost("fake-remote", fakeHerdr);

  it.effect("runs the commands there through hc exec and logs there", () =>
    Effect.gen(function* () {
      const dir = worktree({ worktreeSetup: ["pwd"] });
      expect(yield* run(fakeRemote, dir, " on fake-remote")).toEqual([
        `ran 1 worktree setup command from ${SETUP_FILE} on fake-remote, log ${dir}/.scratch/setup.log`,
      ]);
      expect(log(dir)).toBe(`$ pwd\n${dir}\n[exit 0]\n\n`);
    }),
  );

  it.effect("refuses a failing command there, naming the machine", () =>
    Effect.gen(function* () {
      const dir = worktree({ worktreeSetup: ["false"] });
      expect(yield* refusal(fakeRemote, dir, " on fake-remote")).toEqual([
        true,
        `worktree setup command 1 of 1 (false) exited 1; output in ${dir}/.scratch/setup.log on fake-remote; the worktree ${dir} stays and no harness was started`,
      ]);
    }),
  );

  it.effect("finds tools on the login PATH there, not only the core's PATH", () =>
    Effect.gen(function* () {
      // A remote core started without the user's tool PATH (only /usr/bin:/bin), whose login
      // shell's profile (zsh ~/.zprofile, say) adds the folder that holds bun.
      const dir = worktree({ worktreeSetup: ["bun install --frozen-lockfile"] });
      const tools = join(dir, "login-bin");
      mkdirSync(tools);
      writeFileSync(join(tools, "bun"), '#!/bin/sh\necho "stub bun $*"\n');
      chmodSync(join(tools, "bun"), 0o755);
      const loginShell = join(dir, "zsh");
      writeFileSync(
        loginShell,
        `#!/bin/sh\n[ "$1" = -lc ] && [ "$2" = env ] || exit 64\nprintf 'PATH=%s\\n' '${tools}:/usr/bin:/bin'\n`,
      );
      chmodSync(loginShell, 0o755);
      const remote = remoteSetupHost(
        "fake-remote",
        fakeHerdrWith({ HOME: dir, PATH: "/usr/bin:/bin", SHELL: loginShell }),
      );
      expect(yield* run(remote, dir, " on fake-remote")).toEqual([
        `ran 1 worktree setup command from ${SETUP_FILE} on fake-remote, log ${dir}/.scratch/setup.log`,
      ]);
      expect(log(dir)).toBe(
        "$ bun install --frozen-lockfile\nstub bun install --frozen-lockfile\n[exit 0]\n\n",
      );
    }),
  );

  it.effect("runs nothing without a declaration there", () =>
    Effect.gen(function* () {
      expect(yield* run(fakeRemote, worktree(undefined), " on fake-remote")).toEqual([]);
    }),
  );
});
