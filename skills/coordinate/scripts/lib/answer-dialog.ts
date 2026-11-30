import { Effect } from "effect";
import { herdr } from "./herdr.ts";
import { Refused } from "./fleet.ts";
import { dialogKind } from "./watch.ts";

/** One numbered answer shown in a question dialog. */
export type DialogOption = { number: number; label: string; selected: boolean };

/**
 * Parse numbered choices from the screen of a question dialog.
 * @param screen Terminal screen.
 * @returns Displayed numbered options.
 */
export const questionOptions = (screen: string): DialogOption[] =>
  screen.split("\n").flatMap((line) => {
    const match = /^\s*(?:(?:❯|>|›)\s*)?([1-9])(?:[.)])\s+(.+?)\s*$/u.exec(line);
    if (match === null) return [];
    return [
      {
        number: Number(match[1]),
        label: match[2] ?? "",
        selected: /^(?:❯|>|›)\s*/u.test(line.trimStart()),
      },
    ];
  });

/**
 * Match a user selection to exactly one displayed question option.
 * @param choice Option number or exact option label.
 * @param options Parsed displayed options.
 * @returns The selected option.
 */
export const chooseQuestionOption = (
  choice: string,
  options: readonly DialogOption[],
): DialogOption | undefined => {
  const number = /^[1-9]$/u.test(choice) ? Number(choice) : undefined;
  const matches = options.filter((option) =>
    number === undefined ? option.label === choice : option.number === number,
  );
  return matches.length === 1 ? matches[0] : undefined;
};

/**
 * Read a dialog, answer one displayed question option, confirm that it closed, then append a dated
 * decision to the item's backlog record. This deliberately refuses any screen not classified as a
 * question, and records nothing until the terminal confirms the question is gone.
 * @param input Target, answer choice, backlog item and source for the decision.
 */
export const answerDialog = <R>(input: {
  target: string;
  choice: string;
  item: string;
  source: string;
  read: (target: string) => Effect.Effect<string, { message: string }, R>;
  keys: (target: string, keys: readonly string[]) => Effect.Effect<void, { message: string }, R>;
  record: (item: string, decision: string) => Effect.Effect<void, { message: string }, R>;
}) =>
  Effect.gen(function* () {
    const screen = yield* input.read(input.target);
    if (dialogKind(screen) !== "question")
      return yield* new Refused({
        message: `${input.target} does not show a confirmed question dialog`,
      });
    const options = questionOptions(screen);
    const selected = chooseQuestionOption(input.choice, options);
    if (selected === undefined)
      return yield* new Refused({
        message: `no unique question option matches ${JSON.stringify(input.choice)}; choices: ${options.map(({ number, label }) => `${number}. ${label}`).join("; ") || "none detected"}`,
      });
    const current = options.findIndex((option) => option.selected);
    const destination = options.findIndex((option) => option.number === selected.number);
    if (current < 0)
      return yield* new Refused({
        message: "cannot identify the highlighted question option; no keys sent",
      });
    const direction = destination < current ? "up" : "down";
    const count = Math.abs(destination - current);
    yield* input.keys(input.target, [...Array.from({ length: count }, () => direction), "enter"]);
    const after = yield* input.read(input.target);
    const afterKind = dialogKind(after);
    if (afterKind !== "unknown")
      return yield* new Refused({
        message: `${input.target} still shows a ${afterKind} dialog; decision not recorded`,
      });
    yield* input.record(
      input.item,
      `Delegate ${input.target} question answered (${input.source}): ${selected.label}`,
    );
    return [
      `answered ${input.target}: ${selected.number}. ${selected.label}; recorded on ${input.item}`,
    ];
  });

/** Herdr-backed terminal IO for the command boundary. */
export const answerDialogHerdr = {
  read: (target: string) => herdr(["hc", "read", target]),
  keys: (target: string, keys: readonly string[]) =>
    Effect.asVoid(herdr(["hc", "keys", target, ...keys, "--json"])),
};
