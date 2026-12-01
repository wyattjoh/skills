import type { AttentionDomainInput } from "../../../../../skills/coordinate/scripts/lib/backlog-store/attention.ts";
import type { CapacityWait } from "../../../../../skills/coordinate/scripts/lib/backlog-store/capacity-queue.ts";
import { parseCapacityQueue } from "../../../../../skills/coordinate/scripts/lib/backlog-store/capacity-queue.ts";
import type { PersistedWatchEvent } from "../../../../../skills/coordinate/scripts/lib/backlog-store/outbox.ts";
import { normalizePersistedWatchEvent } from "../../../../../skills/coordinate/scripts/lib/backlog-store/outbox.ts";
import type { Backlog } from "./store.ts";
import { documentPath, validateBacklog } from "./store.ts";

/** One domain's readable files-backed state used by attention and the panel. */
export type CoordinateFileDomain = {
  domain: string;
  backlog: Backlog | undefined;
  queue: CapacityWait[];
  unreachable: string[];
  outbox: PersistedWatchEvent[];
};

/** Read a text file through the injected Herdr host, treating missing or unreadable data as absent. */
export type ReadCoordinateTextFile = (path: string) => Promise<string | null>;

const recordOf = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readText = async (
  path: string,
  readTextFile: ReadCoordinateTextFile,
): Promise<string | null> => {
  try {
    return await readTextFile(path);
  } catch {
    return null;
  }
};

const parseJson = (text: string | null): unknown => {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const backlogFromText = (text: string | null): Backlog | undefined => {
  const checked = validateBacklog(parseJson(text));
  return checked.ok ? checked.backlog : undefined;
};

const queueFromText = (text: string | null): CapacityWait[] => {
  try {
    return parseCapacityQueue(parseJson(text)).entries;
  } catch {
    return [];
  }
};

const eventsFromValue = (value: unknown): PersistedWatchEvent[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!recordOf(entry) || typeof entry.id !== "string") return [];
    if ("kind" in entry) return [entry as unknown as PersistedWatchEvent];
    if (typeof entry.line === "string")
      return [normalizePersistedWatchEvent({ id: entry.id, line: entry.line })];
    return [];
  });
};

const domainFiles = async (
  stateDir: string,
  domain: string,
  readTextFile: ReadCoordinateTextFile,
  backlogCache: ReadonlyMap<string, Backlog | undefined> | undefined,
): Promise<CoordinateFileDomain> => {
  const watcherPath = `${stateDir}/watch/${domain}.json`;
  const cachedBacklog = backlogCache?.has(domain) === true;
  const [backlogText, queueText, watcherText] = await Promise.all([
    cachedBacklog ? Promise.resolve(null) : readText(documentPath(stateDir, domain), readTextFile),
    readText(`${stateDir}/capacity/${domain}.json`, readTextFile),
    readText(watcherPath, readTextFile),
  ]);
  const backlog = cachedBacklog ? backlogCache?.get(domain) : backlogFromText(backlogText);
  const watcher = parseJson(watcherText);
  const unreachable =
    recordOf(watcher) && Array.isArray(watcher.unreachable)
      ? [
          ...new Set(
            watcher.unreachable.filter(
              (value): value is string => typeof value === "string" && value !== "",
            ),
          ),
        ]
      : [];
  return {
    domain,
    backlog,
    queue: queueFromText(queueText),
    unreachable,
    outbox: recordOf(watcher) ? eventsFromValue(watcher.outbox) : [],
  };
};

/**
 * Read a set of files-backed domains through an injected host file reader.
 * @param stateDir Coordinate state folder.
 * @param domains Domains currently known from the CLI or backlog-folder watch.
 * @param readTextFile Herdr's in-process text file reader.
 * @returns Queue, watcher and validated backlog data for each domain.
 */
export const readCoordinateFileDomains = async (
  stateDir: string,
  domains: readonly string[],
  readTextFile: ReadCoordinateTextFile,
  backlogCache?: ReadonlyMap<string, Backlog | undefined>,
): Promise<CoordinateFileDomain[]> =>
  Promise.all(domains.map((domain) => domainFiles(stateDir, domain, readTextFile, backlogCache)));

/**
 * Select the validated domain rows consumed by the shared attention calculation.
 * @param domains Files-backed domain data.
 * @returns Readable attention inputs, excluding missing or invalid backlogs.
 */
export const attentionInputsFromFiles = (
  domains: readonly CoordinateFileDomain[],
): AttentionDomainInput[] =>
  domains.flatMap((entry) =>
    entry.backlog === undefined
      ? []
      : [
          {
            domain: entry.domain,
            backlog: entry.backlog,
            queued: entry.queue,
            ended: new Map(),
            unreachable: entry.unreachable,
          },
        ],
  );
