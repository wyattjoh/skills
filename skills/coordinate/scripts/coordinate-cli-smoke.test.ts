import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { cli } from "./lib/cli-fixture.ts";
import {
  asFileAddresses,
  backendSandbox,
  coordinateCli,
  eachBackend,
  FINDING_DETAIL,
  removeAfterAll,
} from "./lib/fixture.ts";

// One real `bun coordinate.ts` process per command group, on both backends, through the hc stub:
// argv parsing, the entry point's exit codes, real stdio and the real transport. Every other CLI
// test runs in-process (cli-fixture.ts). State a group needs is seeded in-process first.
const made = removeAfterAll();
const sandbox = backendSandbox(made);
const SPAWN_TIMEOUT_MS = 120_000;

const started = (prefix: string, backend: Parameters<typeof sandbox>[0]) =>
  Effect.gen(function* () {
    const box = sandbox(backend, prefix);
    expect((yield* cli(["start", "app"], box.env)).exit).toBe(0);
    return box;
  });

eachBackend("coordinate CLI smoke", (backend) => {
  it("parses argv: help exits 0, an unknown subcommand exits 1", () => {
    const { run } = sandbox(backend, "coordinate-smoke-argv-");
    const help = run(["--help"]);
    expect([help.exit, help.stdout.split("\n")[0], help.stderr]).toEqual([0, "DESCRIPTION", ""]);
    const unknown = run(["nope"]);
    expect([unknown.exit, unknown.stderr]).toEqual([
      1,
      '\nERROR\n  Unknown subcommand "nope" for "coordinate"\n',
    ]);
  });

  it.effect(
    "item: adds an item and refuses an answer with neither text nor --md",
    () =>
      Effect.gen(function* () {
        const { run } = yield* started("coordinate-smoke-item-", backend);
        expect(run(["item", "add", "first task", "--domain", "app"])).toEqual({
          args: ["item", "add", "first task", "--domain", "app"],
          exit: 0,
          stdout: "added i1: first task\n",
          stderr: "",
        });
        expect(run(["item", "answer", "i1", "--domain", "app"])).toEqual({
          args: ["item", "answer", "i1", "--domain", "app"],
          exit: 1,
          stdout: "",
          stderr: "refused: pass exactly one of <answer> or --md\n",
        });
      }),
    SPAWN_TIMEOUT_MS,
  );

  it.effect(
    "finding: adds a finding",
    () =>
      Effect.gen(function* () {
        const { run } = yield* started("coordinate-smoke-finding-", backend);
        const args = [
          "finding",
          "add",
          "slow tests",
          "--kind",
          "issue",
          "--detail-md",
          FINDING_DETAIL,
          "--domain",
          "app",
        ];
        expect(run(args)).toEqual({ args, exit: 0, stdout: "added f1: slow tests\n", stderr: "" });
      }),
    SPAWN_TIMEOUT_MS,
  );

  it.effect(
    "backlog: sets the focus and refuses a focus with nothing to set",
    () =>
      Effect.gen(function* () {
        const { run } = yield* started("coordinate-smoke-backlog-", backend);
        expect(run(["backlog", "focus", "shipping", "--domain", "app"]).stdout).toBe(
          "focus: shipping\n",
        );
        const refused = run(["backlog", "focus", "--domain", "app"]);
        expect([refused.exit, refused.stdout, refused.stderr]).toEqual([
          1,
          "",
          "refused: pass exactly one of --md, <text> or --clear\n",
        ]);
      }),
    SPAWN_TIMEOUT_MS,
  );

  it.effect(
    "ask: records an ask, and the question hook blocks a question it does not match",
    () =>
      Effect.gen(function* () {
        const box = yield* started("coordinate-smoke-ask-", backend);
        expect((yield* cli(["item", "add", "choose", "--domain", "app"], box.env)).exit).toBe(0);
        const ask = box.run([
          "ask",
          "i1",
          "--question",
          "Which store?",
          "--option-md",
          "sqlite",
          "--option-md",
          "json",
          "--domain",
          "app",
        ]);
        expect([ask.exit, ask.stdout]).toEqual([
          0,
          "Open ask a1 on i1:\nQuestion: Which store?\nOptions:\n- sqlite\n- json\n",
        ]);
        const payload = { tool_input: { questions: [{ question: "Other?" }] } };
        const hook = Bun.spawnSync(
          [process.execPath, coordinateCli, "hook", "--type", "question"],
          {
            env: box.env,
            stdin: Buffer.from(JSON.stringify(payload)),
            stdout: "pipe",
            stderr: "pipe",
            timeout: SPAWN_TIMEOUT_MS,
          },
        );
        expect([hook.exitCode, hook.stdout.toString(), hook.stderr.toString()]).toEqual([
          2,
          "",
          "refused: no open ask matches “Other?” in app; ask with an open ask's exact question (more text may follow it), or record it first with coordinate ask <id> --question ...; open asks: “Which store?”\n",
        ]);
      }),
    SPAWN_TIMEOUT_MS,
  );

  it.effect(
    "delegate lifecycle: refuses a delegate with no brief or skill, and reports status",
    () =>
      Effect.gen(function* () {
        const { run } = yield* started("coordinate-smoke-delegate-", backend);
        const refused = run(["delegate", "d1", "--task", "t", "--domain", "app"]);
        expect([refused.exit, refused.stdout, refused.stderr]).toEqual([
          1,
          "",
          "refused: pass --brief <path>, --skill <name> (an installed skill such as implement, implement-spec or retro), or both\n",
        ]);
        expect(run(["status", "--domain", "app"]).stdout).toBe("app: 0 live delegates, 0 ended\n");
      }),
    SPAWN_TIMEOUT_MS,
  );

  it.effect(
    "wiki: lists no pages and refuses to lint a wiki that does not exist",
    () =>
      Effect.gen(function* () {
        const { run, state } = yield* started("coordinate-smoke-wiki-", backend);
        expect(run(["wiki", "list", "--domain", "app"]).stdout).toBe(
          `no pages in the app wiki (${state}/wiki/app)\n`,
        );
        const lint = run(["wiki", "lint", "--domain", "app"]);
        expect([lint.exit, lint.stderr]).toEqual([
          1,
          `refused: there is no wiki at ${state}/wiki/app; run coordinate wiki path\n`,
        ]);
      }),
    SPAWN_TIMEOUT_MS,
  );

  it("harness-policy: shows the global policy", () => {
    const { run, state } = sandbox(backend, "coordinate-smoke-policy-");
    const shown = run(["harness-policy", "show"]);
    expect([shown.exit, asFileAddresses(shown.stdout, state), shown.stderr]).toEqual([
      0,
      `harness policy revision 0 (${state}/delegate-harness-policy.json)\nglobal (legacy): enabled pi, claude; default none\n`,
      "",
    ]);
  });
});
