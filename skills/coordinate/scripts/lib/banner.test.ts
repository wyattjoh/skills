import { afterAll, expect, it } from "@effect/vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { createDocument } from "./backlog-doc.ts";
import { cli } from "./cli-fixture.ts";
import { resolveConfig } from "./config.ts";
import { cliEnv, cliState, eachBackend, tempDir, withProc } from "./fixture.ts";

const made: string[] = [];
const children: Bun.Subprocess[] = [];
afterAll(() => {
  for (const child of children) child.kill();
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };
const BANNER = "watcher for app is down; arm it (coordinate watch --arm)\n";
const self = { address: "t1", state: "live", name: "coord" };
const delegate = { address: "t2", state: "live", name: "fix-a", status: "working", turn: 1 };

const domain = () =>
  Effect.gen(function* () {
    const state = tempDir();
    made.push(state);
    cliState(state);
    const config = yield* resolveConfig({ state_dir: state, backlog_dir: join(state, "md") }, "/c");
    yield* withProc(createDocument(config, "app"));
    return state;
  });

const run = (env: Record<string, string>, args: string[]) =>
  Effect.map(cli(args, env), ({ exit, stdout, stderr }) => ({ exit, stdout, stderr }));

const members = (listing: unknown[]) => ({
  "fleet.role=coordinator": [self],
  "fleet.domain=app": listing,
});

const SHOW = ["backlog", "show", "--json", "--domain", "app"];

eachBackend("watcher-down banner", () => {
  it.effect(
    "goes to stderr from a coordinator with a live delegate, leaving --json stdout as it was",
    () =>
      Effect.gen(function* () {
        const state = yield* domain();
        const quiet = yield* run(cliEnv(state, COORDINATOR, undefined, {}, members([self])), SHOW);
        const shown = yield* run(
          cliEnv(state, COORDINATOR, undefined, {}, members([self, delegate])),
          SHOW,
        );
        expect(shown).toEqual({ exit: 0, stdout: quiet.stdout, stderr: BANNER });
        expect(JSON.parse(shown.stdout).domain).toBe("app");
      }),
  );

  it.effect("keeps a refusal's exit code and message", () =>
    Effect.gen(function* () {
      const state = yield* domain();
      const env = cliEnv(state, COORDINATOR, undefined, {}, members([self, delegate]));
      expect(yield* run(env, ["item", "add", ""])).toEqual({
        exit: 1,
        stdout: "",
        stderr: `${BANNER}refused: title is empty\n`,
      });
    }),
  );

  it.effect("is absent with no live delegate", () =>
    Effect.gen(function* () {
      const state = yield* domain();
      expect(
        (yield* run(cliEnv(state, COORDINATOR, undefined, {}, members([self])), SHOW)).stderr,
      ).toBe("");
    }),
  );

  it.effect("is absent while a watcher holds the domain's pid file", () =>
    Effect.gen(function* () {
      const state = yield* domain();
      const watcher = Bun.spawn(
        ["bun", "-e", "setTimeout(() => {}, 60_000)", "coordinate", "watch"],
        {
          env: process.env,
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      children.push(watcher);
      mkdirSync(join(state, "watch"), { recursive: true });
      writeFileSync(join(state, "watch", "app.pid"), `${watcher.pid}\n`);
      const env = cliEnv(state, COORDINATOR, undefined, {}, members([self, delegate]));
      expect((yield* run(env, SHOW)).stderr).toBe("");
      const calls = yield* Effect.promise(() => Bun.file(join(state, "bin", "calls.log")).text());
      expect(calls.split("\n").filter((line) => line.startsWith("ls "))).toEqual([
        "ls --json --label coordinate.watch-domain=app",
      ]);
    }),
  );

  it.effect("shows while the watcher holding the pid file marked itself stale", () =>
    Effect.gen(function* () {
      const state = yield* domain();
      const watcher = Bun.spawn(
        ["bun", "-e", "setTimeout(() => {}, 60_000)", "coordinate", "watch"],
        {
          env: process.env,
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      children.push(watcher);
      mkdirSync(join(state, "watch"), { recursive: true });
      writeFileSync(join(state, "watch", "app.pid"), `${watcher.pid}\n`);
      writeFileSync(join(state, "watch", "app.stale"), `${watcher.pid}\n`);
      const env = cliEnv(state, COORDINATOR, undefined, {}, members([self, delegate]));
      expect((yield* run(env, SHOW)).stderr).toBe(BANNER);
    }),
  );

  it.effect("is absent from a delegate terminal, item answer and watch", () =>
    Effect.gen(function* () {
      const state = yield* domain();
      const listing = members([self, delegate]);
      expect(
        (yield* run(cliEnv(state, { "fleet.domain": "app" }, undefined, {}, listing), SHOW)).stderr,
      ).toBe("");
      const env = cliEnv(state, COORDINATOR, undefined, {}, listing);
      yield* run(env, ["item", "add", "Pick a provider"]);
      yield* run(env, ["item", "update", "i1", "--ask", "Which provider?"]);
      expect((yield* run(env, ["item", "answer", "i1", "okta"])).stderr).toBe("");
      expect((yield* run(env, ["watch", "--max-minutes", "0"])).stderr).toBe("");
    }),
  );

  it.effect("is the first line of coordinate status, and not repeated on stderr", () =>
    Effect.gen(function* () {
      const state = yield* domain();
      const env = cliEnv(
        state,
        COORDINATOR,
        undefined,
        { t2: { ...delegate, status: { state: "working" }, labels: { "fleet.domain": "app" } } },
        members([self, delegate]),
      );
      const status = yield* run(env, ["status"]);
      expect([status.exit, status.stdout.split("\n")[0], status.stderr]).toEqual([
        0,
        BANNER.trim(),
        "",
      ]);
    }),
  );
});
