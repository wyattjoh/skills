import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { PullRequest, RepoRef } from "./forge.ts";

/** How long a repository's PR list is reused by `status` and `sweep`. */
export const SNAPSHOT_TTL_MS = 60_000;

/** A repository's PRs as read at `at`, and which optional parts that read included. */
export type ForgeSnapshot = {
  at: number;
  checks: boolean;
  history: boolean;
  prs: PullRequest[];
};

const snapshotPath = (stateDir: string, repo: RepoRef): string =>
  join(
    stateDir,
    "forge-snapshots",
    `${createHash("sha256").update(`${repo.host}/${repo.slug}`).digest("hex").slice(0, 32)}.json`,
  );

/**
 * The repository's snapshot when it is younger than `SNAPSHOT_TTL_MS`.
 * @param stateDir Coordinate state directory.
 * @param repo Repository.
 * @param now Epoch milliseconds.
 * @returns The snapshot, or undefined when there is none, it is stale or unreadable.
 */
export const readSnapshot = (stateDir: string, repo: RepoRef, now: number) =>
  Effect.promise(async (): Promise<ForgeSnapshot | undefined> => {
    try {
      const parsed = JSON.parse(
        await readFile(snapshotPath(stateDir, repo), "utf8"),
      ) as ForgeSnapshot;
      return typeof parsed.at === "number" &&
        now - parsed.at >= 0 &&
        now - parsed.at < SNAPSHOT_TTL_MS &&
        Array.isArray(parsed.prs)
        ? parsed
        : undefined;
    } catch {
      return undefined;
    }
  });

/**
 * Keep a read for the next command, atomically. A failed write only loses the reuse.
 * @param stateDir Coordinate state directory.
 * @param repo Repository.
 * @param snapshot What was read.
 */
export const writeSnapshot = (stateDir: string, repo: RepoRef, snapshot: ForgeSnapshot) =>
  Effect.promise(async () => {
    try {
      const path = snapshotPath(stateDir, repo);
      await mkdir(join(stateDir, "forge-snapshots"), { recursive: true });
      const partial = `${path}.${process.pid}.tmp`;
      await writeFile(partial, JSON.stringify(snapshot));
      await rename(partial, path);
    } catch {
      // The snapshot is a cache.
    }
  });
