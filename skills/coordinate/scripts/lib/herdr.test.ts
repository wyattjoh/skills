import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { withProc, failureIn } from "./fixture.ts";
import {
  coreName,
  coresOn,
  execOn,
  get,
  isAgent,
  machineList,
  machineNames,
  newSpace,
  parseGet,
  parseList,
  readFileOn,
  run,
} from "./herdr.ts";
import { fakeProc, ok } from "./proc.ts";

const testdata = (name: string) =>
  readFileSync(join(import.meta.dirname, "..", "testdata", name), "utf8");

describe("parseList", () => {
  it.effect("reads hc ls and tells agents from shells", () =>
    Effect.gen(function* () {
      const terminals = yield* parseList(testdata("hc-ls.json"));
      expect(
        terminals.map((terminal) => [terminal.address, terminal.live, isAgent(terminal)]),
      ).toEqual([
        ["t1", true, false],
        ["t2", true, true],
        ["t3", true, true],
        ["t4", false, true],
      ]);
      expect(terminals[1]?.name).toBe("fix-a");
    }),
  );
});

describe("machineNames", () => {
  it.effect("lists every machine but the temporary ones", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        ok(
          argv.join(" ") === "hc machine ls --json"
            ? JSON.stringify({
                machines: [
                  { name: "fake-remote", state: "connected", temporary: false },
                  { name: "nuc", state: "disconnected" },
                  { name: "peer-1", state: "unreachable", temporary: true },
                ],
              })
            : "{}",
        ),
      );
      expect(yield* withProc(machineNames(), fake.layer)).toEqual(["fake-remote", "nuc"]);
      expect(yield* withProc(machineList(), fake.layer)).toEqual([
        { name: "fake-remote", state: "connected" },
        { name: "nuc", state: "disconnected" },
      ]);
    }),
  );
});

describe("parseGet", () => {
  it.effect("reads labels, foreground cwd and status", () =>
    Effect.gen(function* () {
      const terminal = yield* parseGet(testdata("hc-get.json"));
      expect(terminal.labels["fleet.domain"]).toBe("app");
      expect(terminal.status).toBe("working");
      expect(terminal.app).toBe("pi");
      expect(terminal.cwd).toBe("/home/u/code/app/.claude/worktrees/fix-a");
      expect(terminal.argv).toEqual(["pi", "--session-id", "0b9c2a51-0000-4000-8000-000000000001"]);
    }),
  );
});

describe("get", () => {
  it.effect("returns undefined for not_found", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({
        exitCode: 3,
        stdout: '{"error":{"kind":"not_found","message":"no terminal"}}',
        stderr: "",
      }));
      expect(yield* withProc(get("t9"), fake.layer)).toBe(undefined);
    }),
  );

  it.effect("fails on other core errors with the kind", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({
        exitCode: 1,
        stdout: '{"error":{"kind":"unavailable","message":"core down"}}',
        stderr: "",
      }));
      const error = yield* failureIn(get("t9"), fake.layer);
      expect(error === "no failure" ? "" : error.kind).toBe("unavailable");
    }),
  );
});

describe("coreName", () => {
  it.effect("reads this core's Herdr machine name from hc server status", () =>
    Effect.gen(function* () {
      const status = {
        core: { id: "40feaceb425315c41846705a3a0c71fd", name: "finbar" },
        live: 16,
        version: "0.1.22",
      };
      const fake = fakeProc(() => ok(JSON.stringify(status)), { core: undefined });
      expect(yield* withProc(coreName(), fake.layer)).toBe("finbar");
      expect(fake.calls.map((call) => call.argv)).toEqual([["hc", "server", "status", "--json"]]);
    }),
  );
});

describe("coresOn", () => {
  it.effect("reads and parses the online core count from a remote machine", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok("32\n"));
      expect(yield* withProc(coresOn("fake-remote"), fake.layer)).toBe(32);
      expect(fake.calls[0]?.argv).toEqual([
        "hc",
        "exec",
        "--on",
        "fake-remote",
        "--timeout",
        "5",
        "getconf",
        "_NPROCESSORS_ONLN",
      ]);
    }),
  );

  it.effect("returns undefined for an unreadable core count", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok("not-a-number\n"));
      expect(yield* withProc(coresOn("nigelsheldon"), fake.layer)).toBe(undefined);
    }),
  );
});

describe("execOn", () => {
  const tempDirPrefix = "coordinate-exec-on-";
  const runWrappedScript = (shell: "zsh" | "unset") =>
    Effect.gen(function* () {
      const temp = mkdtempSync(join(tmpdir(), tempDirPrefix));
      const loginPath = `${join(temp, "login-bin")}:${process.env.PATH ?? ""}`;
      const loginShell = join(temp, shell === "unset" ? "sh" : "zsh");
      writeFileSync(
        loginShell,
        '#!/bin/sh\n[ "$1" = "-lc" ] && [ "$2" = "env" ] || exit 64\nprintf "PATH=%s\\n" "$LOGIN_PATH"\n',
        { mode: 0o700 },
      );

      yield* Effect.gen(function* () {
        const script = [
          "set -- one two",
          "printf 'arg=<%s>\\n' $*",
          "printf 'glob=<%s>\\n' \"${GLOB_DIR}\"/[0-9]*/cwd",
          "printf 'path=<%s>\\n' \"$PATH\"",
        ].join("\n");
        const fake = fakeProc(() => ok(""));
        yield* withProc(execOn("fake-remote", script), fake.layer);
        const argv = fake.calls[0]?.argv ?? [];
        expect(argv.slice(7, 9)).toEqual(["sh", "-lc"]);
        expect(argv[10]).toBe("sh");
        expect(argv[11]).toBe(script);

        const command = argv[9] ?? "";
        expect(command).toContain('read_path "$SHELL"');
        expect(command).toContain('exec /bin/sh -c "$1"');

        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: shell === "unset" ? temp : `${temp}:${process.env.PATH ?? ""}`,
          LOGIN_PATH: loginPath,
          GLOB_DIR: temp,
        };
        if (shell === "unset") delete env.SHELL;
        else env.SHELL = loginShell;

        const result = Bun.spawnSync(["/bin/sh", "-c", command, "sh", script], { env });
        expect(result.exitCode).toBe(0);
        expect(result.stderr.toString()).toBe("");
        expect(result.stdout.toString()).toBe(
          `arg=<one>\narg=<two>\nglob=<${temp}/[0-9]*/cwd>\npath=<${loginPath}>\n`,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(temp, { recursive: true, force: true });
          }),
        ),
      );
    });

  it.effect("gets PATH from a zsh-style SHELL and runs the script with /bin/sh", () =>
    Effect.gen(function* () {
      yield* runWrappedScript("zsh");
    }),
  );

  it.effect("gets PATH from sh when SHELL is unset and runs the script with /bin/sh", () =>
    Effect.gen(function* () {
      yield* runWrappedScript("unset");
    }),
  );
});

describe("run", () => {
  it.effect("passes name, cwd, lineage and labels before the argv", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok('{"address":"t7"}'));
      const address = yield* withProc(
        run({
          name: "fix-a",
          cwd: "/w",
          labels: { "fleet.domain": "app" },
          machine: undefined,
          parent: "t1",
          outliveParent: true,
          notifyParent: false,
          argv: ["pi", "go"],
        }),
        fake.layer,
      );
      expect(address).toBe("t7");
      expect(fake.calls[0]?.argv).toEqual([
        "hc",
        "run",
        "--bg",
        "--json",
        "--name",
        "fix-a",
        "--cwd",
        "/w",
        "--parent",
        "t1",
        "--outlive-parent",
        "--no-notify",
        "--label",
        "fleet.domain=app",
        "--",
        "pi",
        "go",
      ]);
    }),
  );

  describe("on another machine", () => {
    let originalTerminal: string | undefined;
    beforeEach(() => {
      originalTerminal = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t1";
    });
    afterEach(() => {
      if (originalTerminal === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = originalTerminal;
    });

    const lineageFor = (parent: string | undefined) =>
      Effect.gen(function* () {
        const fake = fakeProc(() => ok('{"address":"fake-remote/t9"}'));
        yield* withProc(
          run({
            name: "fix-a",
            cwd: "/w",
            labels: {},
            machine: "fake-remote",
            parent,
            outliveParent: true,
            notifyParent: false,
            argv: ["pi"],
          }),
          fake.layer,
        );
        const argv = fake.calls[0]?.argv ?? [];
        return argv.slice(argv.indexOf("fake-remote") + 1, argv.indexOf("--"));
      });

    it.effect("takes the calling terminal as parent by leaving --parent out", () =>
      Effect.gen(function* () {
        expect(yield* lineageFor("t1")).toEqual(["--outlive-parent", "--no-notify"]);
      }),
    );

    it.effect("starts with no parent when the parent is another terminal than the caller", () =>
      Effect.gen(function* () {
        expect(yield* lineageFor("t3")).toEqual(["--no-parent"]);
      }),
    );

    it.effect("starts with no parent when none is given", () =>
      Effect.gen(function* () {
        expect(yield* lineageFor(undefined)).toEqual(["--no-parent"]);
      }),
    );
  });
});

describe("newSpace", () => {
  it.effect("creates the space in the background and returns its ids", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok(testdata("herdr-app-space-new.json")));
      expect(yield* withProc(newSpace("app [fix a]", "/w"), fake.layer)).toEqual({
        space: "sp1",
        tab: "tb1",
        terminal: "t5",
      });
      expect(fake.calls[0]?.argv).toEqual([
        "herdr-app",
        "do",
        "space.new",
        '{"name":"app [fix a]","folder":"/w","focus":false}',
      ]);
    }),
  );
});

describe("readFileOn", () => {
  it.effect("pages past Herdr's 8 MB read cap so no line is cut", () =>
    Effect.gen(function* () {
      const pages: Record<string, string> = {
        "1": JSON.stringify({ first: 1, last: 2, lines: 3, text: "a\nb\n" }),
        "3": JSON.stringify({ first: 3, last: 3, lines: 3, text: "c\n" }),
      };
      const fake = fakeProc((argv) => {
        const at = argv.indexOf("--offset");
        return ok(pages[at === -1 ? "1" : (argv[at + 1] ?? "")] ?? "");
      });
      expect(yield* withProc(readFileOn("fake-remote", "/w/OUTBOX.jsonl"), fake.layer)).toBe(
        "a\nb\nc\n",
      );
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ["hc", "file", "read", "--on", "fake-remote", "/w/OUTBOX.jsonl", "--json"],
        ["hc", "file", "read", "--on", "fake-remote", "/w/OUTBOX.jsonl", "--json", "--offset", "3"],
      ]);
    }),
  );

  it.effect("reads an empty file in one call", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok(JSON.stringify({ first: 1, last: 0, lines: 0, text: "" })));
      expect(yield* withProc(readFileOn("fake-remote", "/w/OUTBOX.jsonl"), fake.layer)).toBe("");
      expect(fake.calls.length).toBe(1);
    }),
  );
});
