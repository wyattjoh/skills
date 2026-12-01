/** A queued watcher event as read from the watch state file. */
export type PersistedWatchEvent = {
  id: string;
  kind: string;
  attrs: Record<string, string>;
  fields: Record<string, string | readonly string[]>;
  text: string;
};

/** A pre-structured watcher event retained for compatibility with old state files. */
export type LegacyWatchEvent = { id: string; line: string };

/**
 * Normalize an outbox event written before watcher entries gained structured fields.
 * @param entry Current structured event or the legacy line-only record.
 * @returns A structured event suitable for the read-only outbox view.
 */
export const normalizePersistedWatchEvent = (
  entry: PersistedWatchEvent | LegacyWatchEvent,
): PersistedWatchEvent =>
  "kind" in entry
    ? entry
    : { id: entry.id, kind: "legacy", attrs: {}, fields: {}, text: entry.line };
