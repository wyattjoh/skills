#!/usr/bin/env bun
/**
 * idb-bootstrap.ts [UDID]
 *
 * Bring up a WORKING idb companion for a booted iOS Simulator.
 *
 * Fixes the #1 failure mode: HID actions (tap/swipe/text) die with
 *   "SimulatorKit is required for HID interactions ... <Xcode>/.../SimulatorKit.framework
 *    ... does not exist"
 * when the ACTIVE Xcode (often an Xcode-beta) ships without SimulatorKit.framework.
 * Accessibility QUERIES (describe-all/describe-point) keep working even then, which
 * makes the failure sneaky: you can read the screen but every tap silently no-ops.
 *
 * The fix is to spawn idb_companion against an Xcode that actually HAS SimulatorKit,
 * regardless of what `xcode-select -p` points at.
 *
 * Usage:
 *   bun scripts/idb-bootstrap.ts [UDID]
 */

import { join } from "node:path";
import { Console, Effect, Schema } from "effect";
import { CliExit, exitCode } from "./cli.ts";
import { SimHost } from "./sim-host.ts";

const SIMKIT_SUBPATH = "Contents/Developer/Library/PrivateFrameworks/SimulatorKit.framework";
const IDB_DIR = "/tmp/idb";

export class BootstrapError extends Schema.TaggedError<BootstrapError>()("BootstrapError", {
  detail: Schema.String,
}) {}

// ─── Pure helpers (unit-tested) ──────────────────────────────

/** Strip the trailing `/Contents/Developer` from an `xcode-select -p` path. */
export function xcodeAppFromDeveloperDir(developerPath: string): string {
  return developerPath.replace(/\/Contents\/Developer\/?$/, "");
}

/** Extract the first booted-simulator UDID from `simctl list devices booted`. */
export function extractUdid(output: string): string | null {
  const match = output.match(/[0-9A-Fa-f-]{36}/);
  return match ? match[0] : null;
}

/** The framework path HID needs inside an Xcode app bundle. */
export function simulatorKitPath(app: string): string {
  return join(app, SIMKIT_SUBPATH);
}

/**
 * Find a Developer dir whose Xcode ships SimulatorKit.framework (HID needs it).
 * `exists` answers whether a framework path is present.
 */
export function findDeveloperDir(
  candidateApps: string[],
  exists: (path: string) => boolean,
): string | null {
  for (const app of candidateApps) {
    if (!app) continue;
    if (exists(simulatorKitPath(app))) {
      return join(app, "Contents", "Developer");
    }
  }
  return null;
}

/** Validate that a string matches the standard simulator UDID format. */
export function isValidUdid(udid: string): boolean {
  return /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(udid);
}

/** Return the socket path owned by a specific UDID. */
export function companionSocketPath(idbDir: string, udid: string): string {
  return join(idbDir, `${udid}_companion.sock`);
}

/** Return the PID record path owned by a specific UDID. */
export function companionPidPath(idbDir: string, udid: string): string {
  return join(idbDir, `${udid}.pid`);
}

/**
 * Parse a stored PID record. Returns null when the record is absent or holds
 * anything but a positive integer.
 */
export function parseStoredPid(text: string | null): number | null {
  if (!text) return null;
  const n = parseInt(text.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** True when a process command line is an idb_companion for the given UDID. */
export function isCompanionForUdid(cmdline: string | null, udid: string): boolean {
  if (!cmdline) return false;
  return cmdline.includes("idb_companion") && cmdline.includes(udid);
}

/**
 * Clean up the PID record and socket owned by exactly one UDID.
 *
 * Sends SIGTERM only to the process confirmed to be an idb_companion for that
 * UDID. Never reads or touches resources belonging to any other UDID.
 */
const cleanupUdidResources = Effect.fn("idbBootstrap.cleanupUdidResources")(function* (
  udid: string,
  idbDir: string,
) {
  const host = yield* SimHost;
  const pidPath = companionPidPath(idbDir, udid);
  const pid = parseStoredPid(yield* host.readFile(pidPath));
  if (pid !== null && isCompanionForUdid(yield* host.commandLine(pid), udid)) {
    yield* host.kill(pid);
  }
  yield* host.remove(pidPath);
  yield* host.remove(companionSocketPath(idbDir, udid));
});

const run = (cmd: readonly string[]) =>
  SimHost.use((host) => host.run(cmd)).pipe(
    Effect.catchTag("HostError", (error) => new BootstrapError({ detail: error.detail })),
  );

export const bootstrapIdb = Effect.fn("bootstrapIdb")(function* (
  requestedUdid: string | undefined,
) {
  const host = yield* SimHost;
  const active = yield* run(["xcode-select", "-p"]);
  const candidates = [
    xcodeAppFromDeveloperDir(active.stdout.trim()),
    "/Applications/Xcode.app",
    "/Applications/Xcode-beta.app",
  ];
  const present = new Set<string>();
  for (const app of candidates) {
    if (app && (yield* host.exists(simulatorKitPath(app)))) present.add(simulatorKitPath(app));
  }
  const devDir = findDeveloperDir(candidates, (path) => present.has(path));
  if (!devDir) {
    return yield* new BootstrapError({
      detail: "FATAL: no installed Xcode has SimulatorKit.framework; HID actions impossible.",
    });
  }

  let udid = requestedUdid;
  if (!udid) {
    const booted = yield* run(["xcrun", "simctl", "list", "devices", "booted"]);
    udid = extractUdid(booted.stdout) ?? "";
  }
  if (!udid) {
    return yield* new BootstrapError({
      detail: "FATAL: no booted simulator. Boot one: xcrun simctl boot <UDID>",
    });
  }
  if (!isValidUdid(udid))
    return yield* new BootstrapError({ detail: `FATAL: invalid UDID: ${udid}` });

  const hostFailure = (error: { readonly detail: string }) =>
    new BootstrapError({ detail: error.detail });
  yield* host.makeDir(IDB_DIR).pipe(Effect.mapError(hostFailure));
  yield* cleanupUdidResources(udid, IDB_DIR);
  yield* Effect.sleep("500 millis");

  yield* host
    .startCompanion({
      udid,
      developerDir: devDir,
      socketPath: companionSocketPath(IDB_DIR, udid),
      logPath: join(IDB_DIR, "companion.log"),
      pidPath: companionPidPath(IDB_DIR, udid),
    })
    .pipe(Effect.mapError(hostFailure));

  yield* Effect.sleep("3 seconds");
  yield* run(["idb", "connect", udid]).pipe(Effect.catch(() => Effect.void));
  return { udid, devDir };
});

/** The idb-bootstrap CLI: argv is [UDID]. Reports the companion, or the failure and exits 1. */
export const idbBootstrapCli = Effect.fn("idbBootstrapCli")(function* (argv: readonly string[]) {
  const { udid, devDir } = yield* bootstrapIdb(argv[0]).pipe(
    Effect.catchTag("BootstrapError", (error) =>
      Console.error(error.detail).pipe(Effect.andThen(new CliExit({ code: 1 }))),
    ),
  );
  yield* Console.log("companion up");
  yield* Console.log(`  UDID=${udid}`);
  yield* Console.log(`  DEVELOPER_DIR=${devDir}`);
  yield* Console.log(`Verify HID with a real tap, e.g.:  idb ui tap --udid ${udid} 220 420`);
});

if (import.meta.main) {
  const code = await Effect.runPromise(
    exitCode(idbBootstrapCli(Bun.argv.slice(2)).pipe(Effect.provide(SimHost.live(process.env)))),
  );
  process.exit(code);
}
