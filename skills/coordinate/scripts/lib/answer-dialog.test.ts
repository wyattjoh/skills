import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { answerDialog, chooseQuestionOption, questionOptions } from "./answer-dialog.ts";

const screen = [
  "│ Which should I use?",
  "❯ 1. Keep current",
  "  2. Replace it",
  "Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel",
].join("\n");
const permissionScreen = [
  "Do you want to proceed?",
  "❯ 1. Yes",
  "  2. No",
  "Esc to cancel · Tab to amend",
].join("\n");

it("parses exact numbered labels and the highlighted choice", () => {
  const options = questionOptions(screen);
  expect(options).toEqual([
    { number: 1, label: "Keep current", selected: true },
    { number: 2, label: "Replace it", selected: false },
  ]);
  expect(chooseQuestionOption("Replace it", options)).toEqual(options[1]);
  expect(chooseQuestionOption("2", options)).toEqual(options[1]);
  expect(chooseQuestionOption("replace it", options)).toBeUndefined();
});

it.effect("refuses non-question dialogs without sending keys or recording", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const result = yield* Effect.exit(
      answerDialog({
        target: "t1",
        choice: "1",
        item: "i1",
        source: "brief",
        read: () => Effect.succeed(permissionScreen),
        keys: () => Effect.sync(() => calls.push("keys")),
        record: () => Effect.sync(() => calls.push("record")),
      }),
    );
    expect(ExitFailureMessage(result)).toContain("does not show a confirmed question dialog");
    expect(calls).toEqual([]);
  }),
);

it.effect("never sends answer keys into a delegate folder-trust dialog", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const result = yield* Effect.exit(
      answerDialog({
        target: "t1",
        choice: "1",
        item: "i1",
        source: "brief",
        read: () => Effect.succeed("Do you trust this folder?\n1. Yes, I trust this folder"),
        keys: () => Effect.sync(() => calls.push("keys")),
        record: () => Effect.sync(() => calls.push("record")),
      }),
    );
    expect(ExitFailureMessage(result)).toContain("does not show a confirmed question dialog");
    expect(calls).toEqual([]);
  }),
);

it.effect("uses the displayed option, verifies closure, then records the sourced decision", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    let reads = 0;
    const result = yield* answerDialog({
      target: "t1",
      choice: "2",
      item: "i3",
      source: "policy p5",
      read: () => Effect.sync(() => (++reads === 1 ? screen : "Question dismissed")),
      keys: (_target, keys) => Effect.sync(() => calls.push(`keys:${keys.join(",")}`)),
      record: (item, decision) => Effect.sync(() => calls.push(`record:${item}:${decision}`)),
    });
    expect(result).toEqual(["answered t1: 2. Replace it; recorded on i3"]);
    expect(calls).toEqual([
      "keys:down,enter",
      "record:i3:Delegate t1 question answered (policy p5): Replace it",
    ]);
  }),
);

it.effect("does not record while a question or another recognized dialog remains open", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    let reads = 0;
    const result = yield* Effect.exit(
      answerDialog({
        target: "t1",
        choice: "2",
        item: "i3",
        source: "brief",
        read: () => Effect.sync(() => (++reads === 1 ? screen : screen)),
        keys: (_target, keys) => Effect.sync(() => calls.push(keys.join(","))),
        record: () => Effect.sync(() => calls.push("record")),
      }),
    );
    expect(ExitFailureMessage(result)).toContain("still shows a question dialog");
    expect(calls).toEqual(["down,enter"]);

    calls.length = 0;
    reads = 0;
    const permission = yield* Effect.exit(
      answerDialog({
        target: "t1",
        choice: "2",
        item: "i3",
        source: "brief",
        read: () => Effect.sync(() => (++reads === 1 ? screen : permissionScreen)),
        keys: (_target, keys) => Effect.sync(() => calls.push(keys.join(","))),
        record: () => Effect.sync(() => calls.push("record")),
      }),
    );
    expect(ExitFailureMessage(permission)).toContain("still shows a permission dialog");
    expect(calls).toEqual(["down,enter"]);
  }),
);

const ExitFailureMessage = (exit: unknown): string => String(exit);
