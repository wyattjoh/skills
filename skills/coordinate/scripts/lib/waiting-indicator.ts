import { Effect } from "effect";
import type { Config } from "./config.ts";
import { readDocument } from "./backlog-doc.ts";
import { L } from "./fleet.ts";
import * as hc from "./herdr.ts";

const INDICATOR = "finbar.indicator.coordinate-waiting";

/** Recompute the waiting label from current persisted state, never from a watcher's cached snapshot. */
export const updateWaitingIndicator = Effect.fn("updateWaitingIndicator")(function* (
  config: Config,
  domain: string,
) {
  const count = (yield* readDocument(config, domain)).backlog.items.filter(
    (item) => item.status === "waiting-user" && item.ask !== null,
  ).length;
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
    if ((terminal.labels[INDICATOR] ?? "") === value) continue;
    yield* hc.label(listed.address, { [INDICATOR]: value });
  }
});

/** Best-effort refresh for callers whose primary backlog write has already succeeded. */
export const updateWaitingIndicatorBestEffort = (config: Config, domain: string) =>
  updateWaitingIndicator(config, domain).pipe(Effect.ignore);
