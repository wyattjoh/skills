import { afterAll, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cli } from "./cli-fixture.ts";
import { cliEnv, eachBackend, tempDir } from "./fixture.ts";

const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const DELEGATE = { "fleet.domain": "app", "fleet.session": "s-1" };
const LINE = "fix-a: done, report at /w/fix-a/.scratch/REPORT.md";
const coordinator = (status: string) => ({
  address: "t5",
  name: "coord",
  state: "live",
  status: { state: status },
  labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
});

const notify = (
  labels: Record<string, string>,
  listed: unknown[],
  terminals: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const state = tempDir();
    made.push(state);
    const env = cliEnv(state, labels, undefined, terminals, {
      "fleet.role=coordinator": listed,
    });
    const done = yield* cli(["notify", LINE], env);
    const log = join(state, "bin", "calls.log");
    const sends = existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("send "))
      : [];
    return { exit: done.exit, stdout: done.stdout, stderr: done.stderr, sends };
  });

eachBackend("coordinate notify", () => {
  it.effect("sends one line to the domain's live coordinator", () =>
    Effect.gen(function* () {
      expect(
        yield* notify(DELEGATE, [{ address: "t5", state: "live" }], { t5: coordinator("idle") }),
      ).toEqual({
        exit: 0,
        stdout: "sent to coord (t5, idle)\n",
        stderr: "",
        sends: [`send t5 ${LINE} --json`],
      });
    }),
  );

  it.effect("prints and exits 0 when no coordinator runs", () =>
    Effect.gen(function* () {
      expect(yield* notify(DELEGATE, [])).toEqual({
        exit: 0,
        stdout: `no live coordinator for app; nothing sent: ${LINE}\n`,
        stderr: "",
        sends: [],
      });
    }),
  );

  it.effect("refuses a coordinator blocked on a dialog, sending nothing", () =>
    Effect.gen(function* () {
      expect(
        yield* notify(DELEGATE, [{ address: "t5", state: "live" }], { t5: coordinator("blocked") }),
      ).toEqual({
        exit: 1,
        stdout: "",
        stderr:
          'refused: t5 is blocked on a dialog in "t5"; read it with hc read t5. For a question dialog resolved by the brief, policy or item decisions, use coordinate answer-dialog; permission and folder-trust dialogs are the user\'s to answer.\n',
        sends: [],
      });
    }),
  );

  it.effect("refuses the coordinator itself", () =>
    Effect.gen(function* () {
      expect(yield* notify({ "fleet.role": "coordinator", "fleet.domain": "app" }, [])).toEqual({
        exit: 1,
        stdout: "",
        stderr:
          "refused: terminal t1 is the coordinator; notify is for delegates, use coordinate send\n",
        sends: [],
      });
    }),
  );
});
