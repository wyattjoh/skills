import { afterAll, describe, expect, it } from "@effect/vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { tempDir, withProc, failureIn } from "./fixture.ts";
import { fakeProc, ok, type RunOutput } from "./proc.ts";
import { verifyDelegate } from "./sessions.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});
const config = () => {
  const state = tempDir("coordinate-sessions-");
  dirs.push(state);
  return resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c");
};
const messageOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

const delegate = (address: string, session: string) => ({
  address,
  name: "rem-a",
  state: "live",
  status: { state: "idle" },
  labels: { "fleet.domain": "app", "fleet.session": session },
});

/**
 * Answers for hc as herdr-core gives them for another machine's terminals: `hc get` knows each
 * `machine/tN` address in `remote` but not the name, which only `hc ls` lists.
 */
const answers =
  (remote: Record<string, ReturnType<typeof delegate>>) =>
  (argv: readonly string[]): RunOutput => {
    if (argv[1] === "ls")
      return ok(
        JSON.stringify({
          terminals: Object.values(remote).map(({ address, name, state }) => ({
            address,
            name,
            state,
          })),
        }),
      );
    const known = argv[1] === "get" ? remote[argv[2] ?? ""] : undefined;
    if (known) return ok(JSON.stringify(known));
    if (argv[1] === "get")
      return { exitCode: 3, stdout: "", stderr: '{"error":{"kind":"not_found","message":"no"}}' };
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  };

describe("verify a live delegate on another machine", () => {
  it.effect("records a verdict by its name, resolved through hc ls", () =>
    Effect.gen(function* () {
      const cfg = yield* config();
      const fake = fakeProc(answers({ "fake-remote/t5": delegate("fake-remote/t5", "s-9") }));
      const lines = yield* withProc(
        verifyDelegate(cfg, "rem-a", { result: "ok" }, false),
        fake.layer,
      );
      expect(lines).toEqual(["recorded ok for rem-a (session s-9)"]);
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ["hc", "get", "rem-a", "--json"],
        ["hc", "ls", "--json"],
        ["hc", "get", "fake-remote/t5", "--json"],
      ]);
    }),
  );

  it.effect("records a verdict by its machine/tN address", () =>
    Effect.gen(function* () {
      const cfg = yield* config();
      const fake = fakeProc(answers({ "fake-remote/t5": delegate("fake-remote/t5", "s-9") }));
      const lines = yield* withProc(
        verifyDelegate(cfg, "fake-remote/t5", { result: "problem", reason: "pushed" }, false),
        fake.layer,
      );
      expect(lines).toEqual(["recorded problem for rem-a (session s-9): pushed"]);
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ["hc", "get", "fake-remote/t5", "--json"],
      ]);
    }),
  );

  it.effect("refuses a name two live terminals share, naming their addresses", () =>
    Effect.gen(function* () {
      const cfg = yield* config();
      const fake = fakeProc(
        answers({
          "fake-remote/t5": delegate("fake-remote/t5", "s-9"),
          "mini/t2": delegate("mini/t2", "s-8"),
        }),
      );
      expect(
        messageOf(
          yield* failureIn(verifyDelegate(cfg, "rem-a", { result: "ok" }, false), fake.layer),
        ),
      ).toBe("2 live terminals are named rem-a (fake-remote/t5, mini/t2); give its address");
    }),
  );
});
