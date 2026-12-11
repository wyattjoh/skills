import type { StateStore } from "./state-store.ts";
import { filesStore } from "./state-files.ts";

/**
 * The file store for a state directory.
 * @param stateDir Coordinate state directory.
 * @returns The store.
 */
export const stateStore = (stateDir: string): StateStore => filesStore(stateDir);
