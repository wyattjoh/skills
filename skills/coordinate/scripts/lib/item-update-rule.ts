import { Effect } from "effect";
import { recordKindFromId, type ItemUpdate } from "./backlog-store/ops.ts";
import { coordinatorDomain, Refused, statusDomain } from "./fleet.ts";

export const checkRecordKind = (
  id: string,
  expected: "item" | "finding",
  action:
    | "show"
    | "close"
    | "edit"
    | "update"
    | "answer"
    | "start"
    | "attach"
    | "detach"
    | "promote",
) => {
  const actual = recordKindFromId(id);
  if (!/^[if][0-9]+$/.test(id) || actual === undefined || actual === expected) return Effect.void;
  const verb =
    action === "update"
      ? "edit"
      : action === "start" || action === "attach" || action === "detach" || action === "promote"
        ? "show"
        : action;
  const args =
    verb === "close"
      ? ' --outcome-md "<outcome>"'
      : verb === "edit"
        ? ' --title "<title>"'
        : verb === "answer"
          ? actual === "finding"
            ? ' --ask-id <ask-id> --answer "<answer>"'
            : ' --ask-id <ask-id> "<answer>"'
          : "";
  return Effect.fail(
    new Refused({
      message: `${id} is ${actual === "item" ? "an item" : "a finding"}; use coordinate ${actual} ${verb} ${id}${args}`,
    }),
  );
};

const isEmptyList = (list: readonly unknown[] | undefined): boolean =>
  list === undefined || list.length === 0;

/**
 * Whether an item update changes the status and nothing else: the one update the Backlog panel may
 * run outside a Herdr terminal. A due date counts as a change, and so does clearing it.
 * @param update The update as the CLI or MCP built it.
 * @returns True when only `status` is set.
 */
export const isStatusOnlyUpdate = (update: ItemUpdate): boolean =>
  update.status !== undefined &&
  update.outcome === undefined &&
  update.outcomeMarkdown === undefined &&
  isEmptyList(update.decided) &&
  isEmptyList(update.decidedMarkdown) &&
  isEmptyList(update.touch) &&
  isEmptyList(update.untouch) &&
  isEmptyList(update.blockedBy) &&
  isEmptyList(update.unblock) &&
  isEmptyList(update.pr) &&
  isEmptyList(update.removePr) &&
  update.due === undefined &&
  update.ask === undefined &&
  update.askMarkdown === undefined &&
  update.context === undefined &&
  update.contextMarkdown === undefined &&
  isEmptyList(update.options) &&
  isEmptyList(update.optionsMarkdown) &&
  update.rec === undefined &&
  update.why === undefined &&
  update.whyMarkdown === undefined &&
  update.note === undefined &&
  update.noteMarkdown === undefined &&
  update.answer === undefined &&
  update.answerMarkdown === undefined &&
  update.expectedAsk === undefined;

/**
 * The domain an item update may write to, shared by the CLI and the MCP server: the id must name
 * an item, a status-only update follows `statusDomain`, any other update needs a coordinator.
 * @param flag `--domain` value.
 * @param update The update.
 * @returns Domain.
 */
export const itemUpdateDomain = (flag: string | undefined, update: ItemUpdate) =>
  Effect.andThen(checkRecordKind(update.id, "item", "update"), () =>
    update.status !== undefined && isStatusOnlyUpdate(update)
      ? statusDomain(flag, update.status)
      : coordinatorDomain(flag),
  );
