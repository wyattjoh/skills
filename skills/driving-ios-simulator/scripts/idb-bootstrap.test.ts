import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { runCli } from "./cli-testing.ts";
import {
  companionPidPath,
  companionSocketPath,
  extractUdid,
  findDeveloperDir,
  idbBootstrapCli,
  isCompanionForUdid,
  isValidUdid,
  parseStoredPid,
  xcodeAppFromDeveloperDir,
} from "./idb-bootstrap.ts";
import { HostError, SimHost, type CompanionLaunch } from "./sim-host.ts";

const UDID_A = "11111111-1111-1111-1111-111111111111";
const UDID_B = "22222222-2222-2222-2222-222222222222";

describe("xcodeAppFromDeveloperDir", () => {
  it("strips the trailing Contents/Developer", () => {
    expect(xcodeAppFromDeveloperDir("/Applications/Xcode-beta.app/Contents/Developer")).toBe(
      "/Applications/Xcode-beta.app",
    );
  });

  it("tolerates a trailing slash", () => {
    expect(xcodeAppFromDeveloperDir("/Applications/Xcode.app/Contents/Developer/")).toBe(
      "/Applications/Xcode.app",
    );
  });

  it("leaves unrelated paths untouched", () => {
    expect(xcodeAppFromDeveloperDir("")).toBe("");
  });
});

describe("extractUdid", () => {
  it("pulls the booted UDID", () => {
    const out = "iPhone 16 (11111111-2222-3333-4444-555555555555) (Booted)";
    expect(extractUdid(out)).toBe("11111111-2222-3333-4444-555555555555");
  });

  it("returns null when nothing is booted", () => {
    expect(extractUdid("")).toBeNull();
  });
});

const hasSimKit = (path: string) => path.startsWith("/Applications/Xcode.app/");

describe("findDeveloperDir", () => {
  it("picks the first candidate that has SimulatorKit.framework", () => {
    const result = findDeveloperDir(
      ["/Applications/Xcode-beta.app", "/Applications/Xcode.app"],
      hasSimKit,
    );
    expect(result).toBe("/Applications/Xcode.app/Contents/Developer");
  });

  it("skips empty candidates", () => {
    expect(findDeveloperDir(["", "/Applications/Xcode.app"], hasSimKit)).toBe(
      "/Applications/Xcode.app/Contents/Developer",
    );
  });

  it("returns null when no candidate has the framework", () => {
    expect(findDeveloperDir(["/Applications/Xcode-beta.app"], () => false)).toBeNull();
  });
});

describe("isValidUdid", () => {
  it("accepts a well-formed UDID", () => {
    expect(isValidUdid(UDID_A)).toBe(true);
  });

  it("rejects an empty string", () => {
    expect(isValidUdid("")).toBe(false);
  });

  it("rejects a string that is too short", () => {
    expect(isValidUdid("11111111-1111-1111-1111-11111111111")).toBe(false);
  });

  it("rejects a string that is too long", () => {
    expect(isValidUdid("11111111-1111-1111-1111-1111111111111")).toBe(false);
  });

  it("rejects a UDID with non-hex characters", () => {
    expect(isValidUdid("GGGGGGGG-GGGG-GGGG-GGGG-GGGGGGGGGGGG")).toBe(false);
  });
});

describe("companionSocketPath", () => {
  it("returns a UDID-specific socket path for UDID_A", () => {
    expect(companionSocketPath("/tmp/idb", UDID_A)).toBe(`/tmp/idb/${UDID_A}_companion.sock`);
  });

  it("returns a distinct socket path for UDID_B", () => {
    expect(companionSocketPath("/tmp/idb", UDID_B)).toBe(`/tmp/idb/${UDID_B}_companion.sock`);
  });
});

describe("companionPidPath", () => {
  it("returns a UDID-specific PID record path for UDID_A", () => {
    expect(companionPidPath("/tmp/idb", UDID_A)).toBe(`/tmp/idb/${UDID_A}.pid`);
  });

  it("returns a distinct PID record path for UDID_B", () => {
    expect(companionPidPath("/tmp/idb", UDID_B)).toBe(`/tmp/idb/${UDID_B}.pid`);
  });
});

describe("parseStoredPid", () => {
  it("parses a valid PID", () => {
    expect(parseStoredPid("12345")).toBe(12345);
  });

  it("strips surrounding whitespace before parsing", () => {
    expect(parseStoredPid("  9999\n")).toBe(9999);
  });

  it("returns null when the record is absent", () => {
    expect(parseStoredPid(null)).toBeNull();
  });

  it("returns null when content is not a number", () => {
    expect(parseStoredPid("not-a-number")).toBeNull();
  });

  it("returns null when PID is zero", () => {
    expect(parseStoredPid("0")).toBeNull();
  });

  it("returns null when PID is negative", () => {
    expect(parseStoredPid("-1")).toBeNull();
  });
});

describe("isCompanionForUdid", () => {
  it("returns true when the cmdline contains idb_companion and the UDID", () => {
    expect(isCompanionForUdid(`idb_companion --udid ${UDID_A} --only simulator`, UDID_A)).toBe(
      true,
    );
  });

  it("returns false when the cmdline matches a different UDID", () => {
    expect(isCompanionForUdid(`idb_companion --udid ${UDID_B} --only simulator`, UDID_A)).toBe(
      false,
    );
  });

  it("returns false when the process is not idb_companion", () => {
    expect(isCompanionForUdid(`some-other-process --udid ${UDID_A}`, UDID_A)).toBe(false);
  });

  it("returns false when the process is not running", () => {
    expect(isCompanionForUdid(null, UDID_A)).toBe(false);
  });
});

const XCODE = "/Applications/Xcode.app";
const SIMKIT = `${XCODE}/Contents/Developer/Library/PrivateFrameworks/SimulatorKit.framework`;

interface HostOptions {
  readonly answers?: Record<string, string | Error>;
  readonly existing?: readonly string[];
  readonly files?: Record<string, string>;
  readonly processes?: Record<number, string>;
  readonly startFails?: string;
}

/** A SimHost over in-memory state that records every side effect in order. */
const fakeHost = (options: HostOptions = {}) => {
  const effects: string[] = [];
  const launches: CompanionLaunch[] = [];
  const layer = Layer.succeed(SimHost, {
    run: (cmd) =>
      Effect.suspend(() => {
        const key = cmd.join(" ");
        effects.push(`run ${key}`);
        const answer = options.answers?.[key];
        if (answer instanceof Error) return Effect.fail(new HostError({ detail: answer.message }));
        return Effect.succeed({ stdout: answer ?? "", code: 0 });
      }),
    exists: (path) => Effect.sync(() => (options.existing ?? [SIMKIT]).includes(path)),
    makeDir: (path) => Effect.sync(() => void effects.push(`mkdir ${path}`)),
    readFile: (path) => Effect.sync(() => options.files?.[path] ?? null),
    commandLine: (pid) => Effect.sync(() => options.processes?.[pid] ?? null),
    kill: (pid) => Effect.sync(() => void effects.push(`kill ${pid}`)),
    remove: (path) => Effect.sync(() => void effects.push(`remove ${path}`)),
    startCompanion: (launch) =>
      Effect.suspend(() => {
        if (options.startFails) return Effect.fail(new HostError({ detail: options.startFails }));
        effects.push("start companion");
        launches.push(launch);
        return Effect.void;
      }),
  });
  return { effects, launches, layer };
};

/** Runs the CLI past its two waits (500ms before launch, 3s after) on the TestClock. */
const bootstrap = (argv: readonly string[], host: ReturnType<typeof fakeHost>) =>
  Effect.gen(function* () {
    const fiber = yield* runCli(idbBootstrapCli(argv)).pipe(
      Effect.provide(host.layer),
      Effect.forkChild,
    );
    yield* TestClock.adjust("4 seconds");
    return yield* Fiber.join(fiber);
  });

const SELECTED_BETA = { "xcode-select -p": "/Applications/Xcode-beta.app/Contents/Developer\n" };

describe("idb-bootstrap CLI", () => {
  it.effect("starts a companion against the Xcode that ships SimulatorKit", () =>
    Effect.gen(function* () {
      const host = fakeHost({ answers: SELECTED_BETA });
      const result = yield* bootstrap([UDID_A], host);
      expect(result).toEqual({
        code: 0,
        stdout: [
          "companion up",
          `  UDID=${UDID_A}`,
          "  DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer",
          `Verify HID with a real tap, e.g.:  idb ui tap --udid ${UDID_A} 220 420`,
          "",
        ].join("\n"),
        stderr: "",
      });
      expect(host.effects).toEqual([
        "run xcode-select -p",
        "mkdir /tmp/idb",
        `remove /tmp/idb/${UDID_A}.pid`,
        `remove /tmp/idb/${UDID_A}_companion.sock`,
        "start companion",
        `run idb connect ${UDID_A}`,
      ]);
      expect(host.launches).toEqual([
        {
          udid: UDID_A,
          developerDir: "/Applications/Xcode.app/Contents/Developer",
          socketPath: `/tmp/idb/${UDID_A}_companion.sock`,
          logPath: "/tmp/idb/companion.log",
          pidPath: `/tmp/idb/${UDID_A}.pid`,
        },
      ]);
    }),
  );

  it.effect("uses the first booted simulator when no UDID is given", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        answers: {
          ...SELECTED_BETA,
          "xcrun simctl list devices booted": `iPhone 16 (${UDID_B}) (Booted)`,
        },
      });
      const result = yield* bootstrap([], host);
      expect(result.code).toBe(0);
      expect(host.launches.map((launch) => launch.udid)).toEqual([UDID_B]);
    }),
  );

  it.effect("ignores a failed idb connect", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        answers: { ...SELECTED_BETA, [`idb connect ${UDID_A}`]: new Error("ENOENT: idb") },
      });
      const result = yield* bootstrap([UDID_A], host);
      expect(result.code).toBe(0);
    }),
  );

  it.effect("exits 1 when no installed Xcode has SimulatorKit", () =>
    Effect.gen(function* () {
      const host = fakeHost({ answers: SELECTED_BETA, existing: [] });
      const result = yield* bootstrap([UDID_A], host);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: "FATAL: no installed Xcode has SimulatorKit.framework; HID actions impossible.\n",
      });
    }),
  );

  it.effect("exits 1 when no simulator is booted", () =>
    Effect.gen(function* () {
      const host = fakeHost({ answers: SELECTED_BETA });
      const result = yield* bootstrap([], host);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: "FATAL: no booted simulator. Boot one: xcrun simctl boot <UDID>\n",
      });
    }),
  );

  it.effect("exits 1 on a malformed UDID before touching the companion directory", () =>
    Effect.gen(function* () {
      const host = fakeHost({ answers: SELECTED_BETA });
      const result = yield* bootstrap(["bogus"], host);
      expect(result).toEqual({ code: 1, stdout: "", stderr: "FATAL: invalid UDID: bogus\n" });
      expect(host.effects).toEqual(["run xcode-select -p"]);
    }),
  );

  it.effect("exits 1 with the launch failure when idb_companion cannot start", () =>
    Effect.gen(function* () {
      const host = fakeHost({ answers: SELECTED_BETA, startFails: "ENOENT: idb_companion" });
      const result = yield* bootstrap([UDID_A], host);
      expect(result).toEqual({ code: 1, stdout: "", stderr: "ENOENT: idb_companion\n" });
    }),
  );
});

const cleanupEffects = (host: ReturnType<typeof fakeHost>) =>
  host.effects.filter((effect) => effect.startsWith("kill") || effect.startsWith("remove"));

describe("idb-bootstrap companion cleanup", () => {
  it.effect("kills the matching companion and deletes its PID record and socket", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        answers: SELECTED_BETA,
        files: { [`/tmp/idb/${UDID_A}.pid`]: "100" },
        processes: { 100: `idb_companion --udid ${UDID_A}` },
      });
      yield* bootstrap([UDID_A], host);
      expect(cleanupEffects(host)).toEqual([
        "kill 100",
        `remove /tmp/idb/${UDID_A}.pid`,
        `remove /tmp/idb/${UDID_A}_companion.sock`,
      ]);
    }),
  );

  it.effect("leaves a process whose UDID does not match", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        answers: SELECTED_BETA,
        files: { [`/tmp/idb/${UDID_A}.pid`]: "200" },
        processes: { 200: `idb_companion --udid ${UDID_B}` },
      });
      yield* bootstrap([UDID_A], host);
      expect(cleanupEffects(host)).toEqual([
        `remove /tmp/idb/${UDID_A}.pid`,
        `remove /tmp/idb/${UDID_A}_companion.sock`,
      ]);
    }),
  );

  it.effect("kills nothing when the PID record is stale (process gone)", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        answers: SELECTED_BETA,
        files: { [`/tmp/idb/${UDID_A}.pid`]: "999" },
      });
      yield* bootstrap([UDID_A], host);
      expect(cleanupEffects(host)).toEqual([
        `remove /tmp/idb/${UDID_A}.pid`,
        `remove /tmp/idb/${UDID_A}_companion.sock`,
      ]);
    }),
  );

  it.effect("cleans only UDID_A resources when two UDIDs coexist", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        answers: SELECTED_BETA,
        files: { [`/tmp/idb/${UDID_A}.pid`]: "101", [`/tmp/idb/${UDID_B}.pid`]: "202" },
        processes: {
          101: `idb_companion --udid ${UDID_A}`,
          202: `idb_companion --udid ${UDID_B}`,
        },
      });
      yield* bootstrap([UDID_A], host);
      expect(cleanupEffects(host)).toEqual([
        "kill 101",
        `remove /tmp/idb/${UDID_A}.pid`,
        `remove /tmp/idb/${UDID_A}_companion.sock`,
      ]);
    }),
  );
});

describe("idb-bootstrap entry point", () => {
  it("finds SimulatorKit under the selected Xcode and rejects a malformed UDID", () => {
    const home = mkdtempSync(join(tmpdir(), "idb-bootstrap-"));
    try {
      const app = join(home, "Fake.app");
      mkdirSync(join(app, "Contents/Developer/Library/PrivateFrameworks/SimulatorKit.framework"), {
        recursive: true,
      });
      const bin = join(home, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "xcode-select"), `#!/bin/sh\necho '${app}/Contents/Developer'\n`);
      chmodSync(join(bin, "xcode-select"), 0o755);
      const result = spawnSync("bun", [join(import.meta.dirname, "idb-bootstrap.ts"), "bogus"], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
      expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
        status: 1,
        stdout: "",
        stderr: "FATAL: invalid UDID: bogus\n",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
