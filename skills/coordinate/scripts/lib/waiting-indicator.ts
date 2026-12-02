import { Effect } from "effect";
import type { Config } from "./config.ts";
import { readDocument } from "./backlog-doc.ts";
import { L } from "./fleet.ts";
import * as hc from "./herdr.ts";

/** Recompute the waiting label from current persisted state, never from a watcher's cached snapshot. */
export const updateWaitingIndicator = Effect.fn("updateWaitingIndicator")(function* (
  config: Config,
  domain: string,
) {
  const { items, findings } = (yield* readDocument(config, domain)).backlog;
  // Match the Backlog panel: count questions, including those attached to open findings.
  const count =
    items.reduce(
      (total, item) =>
        item.status === "done" || item.status === "dismissed"
          ? total
          : total + (item.asks?.length ?? (item.ask === null ? 0 : 1)),
      0,
    ) +
    findings.reduce(
      (total, finding) => total + (finding.status === "open" ? (finding.asks?.length ?? 0) : 0),
      0,
    );
  const value = count === 0 ? "" : JSON.stringify({ text: "Waiting", count, color: "purple" });
  const terminals = yield* hc.list([`${L.role}=coordinator`, `${L.domain}=${domain}`]);
  for (const listed of terminals) {
    const terminal = yield* hc.get(listed.address);
    if (
      !terminal?.live ||
      terminal.labels[L.role] !== "coordinator" ||
      terminal.labels[L.domain] !== domain
    )
      continue;
    if ((terminal.labels[config.waitingIndicator] ?? "") === value) continue;
    yield* hc.label(listed.address, { [config.waitingIndicator]: value });
  }
});

/** Best-effort refresh for callers whose primary backlog write has already succeeded. */
export const updateWaitingIndicatorBestEffort = (config: Config, domain: string) =>
  updateWaitingIndicator(config, domain).pipe(Effect.ignore);
