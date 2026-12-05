import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { inProcessSandbox } from "./lib/cli-fixture.ts";
import type { StateBackend } from "./lib/config.ts";
import { asFileAddresses, removeAfterAll } from "./lib/fixture.ts";

const sandbox = inProcessSandbox(removeAfterAll());

/**
 * One output with its state dir and per-run ids replaced, and herdr-doc addresses written as the
 * files they stand for, so both backends' outputs compare equal when they behave the same.
 */
const normalize = (text: string, state: string): string =>
  asFileAddresses(text, state)
    .replaceAll(state, "<state>")
    .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<time>");

const scenario = (backend: StateBackend) =>
  Effect.gen(function* () {
    const { state, run, outside, startOtherDomain } = sandbox(
      backend,
      `coordinate-backend-${backend}-`,
    );
    const results = yield* Effect.all([
      run(["start", "app"]),
      run(["item", "add", "fix parser", "--domain", "app"]),
      run([
        "item",
        "update",
        "i1",
        "--status",
        "waiting-user",
        "--ask",
        "Which store?",
        "--option",
        "a :: first",
        "--option",
        "b :: second",
        "--rec",
        "a",
        "--why",
        "simplest",
        "--domain",
        "app",
      ]),
      run(["item", "answer", "i1", "a", "--note", "go", "--domain", "app"]),
      run(["item", "add", "close me", "--domain", "app"]),
      run(["item", "close", "i2", "--outcome", "not needed", "--domain", "app"]),
      run(["item", "add", "", "--domain", "app"]),
      run([
        "finding",
        "add",
        "flaky",
        "--kind",
        "issue",
        "--detail",
        "seen twice",
        "--domain",
        "app",
      ]),
      run(["backlog", "boundary", "add", state, "--adjacent", "--domain", "app", "--json"]),
      run(["backlog", "focus", "parser", "--domain", "app"]),
      run(
        [
          "harness-policy",
          "global-set",
          "--enabled",
          "pi,claude",
          "--default",
          "pi",
          "--expected-revision",
          "0",
        ],
        outside,
      ),
      run(["harness-policy", "global-set", "--enabled", "pi", "--expected-revision", "0"], outside),
      run(["item", "update", "i1", "--status", "parked", "--domain", "app"]),
      run(["status", "--resume", "--done", "--domain", "app"]),
      run(["backlog", "show", "--done", "--domain", "app"]),
      run(["backlog", "show", "--json", "--domain", "app"]),
      run(["queue", "show", "--json", "--domain", "app"]),
      startOtherDomain("web"),
    ]);
    return { state, results };
  });

describe("coordinate CLI on the herdr-doc backend", () => {
  it.effect("behaves as the files backend does, command for command", () =>
    Effect.gen(function* () {
      const files = yield* scenario("files");
      const herdr = yield* scenario("herdr-doc");
      const view = (run: typeof files) =>
        run.results.map((result) => ({
          args: result.args.map((arg) => normalize(arg, run.state)),
          exit: result.exit,
          stdout: normalize(result.stdout, run.state),
          stderr: normalize(result.stderr, run.state),
        }));
      expect(files.results.map((result) => result.exit)).toEqual([
        0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0,
      ]);
      expect(view(herdr)).toEqual(view(files));
    }),
  );
});
