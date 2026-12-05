import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { runCli } from "./cli-testing.ts";
import {
  describeUiCli,
  extractUdid,
  formatElements,
  screenHeight,
  type AXElement,
} from "./describe-ui.ts";
import { HostError, SimHost } from "./sim-host.ts";

describe("extractUdid", () => {
  it("pulls the 36-char UDID from simctl output", () => {
    const out = "    iPhone 17 Pro Max (ABCDEF01-2345-6789-ABCD-EF0123456789) (Booted)";
    expect(extractUdid(out)).toBe("ABCDEF01-2345-6789-ABCD-EF0123456789");
  });

  it("returns null when no device is booted", () => {
    expect(extractUdid("== Devices ==\n")).toBeNull();
  });
});

describe("screenHeight", () => {
  it("uses the tallest origin-anchored window", () => {
    const els: AXElement[] = [
      { frame: { x: 0, y: 0, width: 440, height: 956 } },
      { frame: { x: 0, y: 0, width: 440, height: 100 } },
      { frame: { x: 10, y: 0, width: 440, height: 2000 } },
    ];
    expect(screenHeight(els)).toBe(956);
  });

  it("falls back to 956 when no root window is present", () => {
    expect(screenHeight([{ frame: { x: 10, y: 10, width: 1, height: 1 } }])).toBe(956);
  });
});

describe("formatElements", () => {
  it("emits center coords in points with label and value", () => {
    const els: AXElement[] = [
      { frame: { x: 0, y: 0, width: 440, height: 956 } },
      { AXLabel: "All", type: "Button", frame: { x: 20, y: 370, width: 46, height: 30 } },
      {
        AXLabel: "Name",
        AXValue: "Box 1",
        type: "TextField",
        frame: { x: 100, y: 200, width: 200, height: 40 },
      },
    ];
    expect(formatElements(els)).toEqual([
      "(  43, 385) [Button] 'All'",
      "( 200, 220) [TextField] 'Name' = 'Box 1'",
    ]);
  });

  it("marks elements below the screen as offscreen", () => {
    const els: AXElement[] = [
      { frame: { x: 0, y: 0, width: 440, height: 956 } },
      { AXLabel: "Bottom", type: "Cell", frame: { x: 0, y: 1200, width: 440, height: 50 } },
    ];
    expect(formatElements(els)).toEqual([
      "( 220,1225) [Cell] 'Bottom'  (offscreen - scroll to reach)",
    ]);
  });

  it("skips elements with neither label nor value", () => {
    const els: AXElement[] = [{ type: "Other", frame: { x: 0, y: 0, width: 10, height: 10 } }];
    expect(formatElements(els)).toEqual([]);
  });

  it("escapes single quotes in labels", () => {
    const els: AXElement[] = [
      { frame: { x: 0, y: 0, width: 440, height: 956 } },
      { AXLabel: "it's", type: "Button", frame: { x: 0, y: 0, width: 40, height: 40 } },
    ];
    expect(formatElements(els)).toEqual(["(  20,  20) [Button] 'it\\'s'"]);
  });
});

const UDID = "ABCDEF01-2345-6789-ABCD-EF0123456789";
const TREE = JSON.stringify([
  { frame: { x: 0, y: 0, width: 440, height: 956 } },
  { AXLabel: "All", type: "Button", frame: { x: 20, y: 370, width: 46, height: 30 } },
]);

const unused = () => Effect.die("unexpected SimHost call");

/** A SimHost that answers run calls from a table keyed by the joined argv and records them. */
const fakeHost = (answers: Record<string, string | Error>) => {
  const calls: string[] = [];
  const layer = Layer.succeed(SimHost, {
    run: (cmd) =>
      Effect.suspend(() => {
        const key = cmd.join(" ");
        calls.push(key);
        const answer = answers[key];
        if (answer instanceof Error) return Effect.fail(new HostError({ detail: answer.message }));
        return Effect.succeed({ stdout: answer ?? "", code: 0 });
      }),
    exists: unused,
    makeDir: unused,
    readFile: unused,
    commandLine: unused,
    kill: unused,
    remove: unused,
    startCompanion: unused,
  });
  return { calls, layer };
};

describe("describe-ui CLI", () => {
  it.effect("prints one line per labeled element of the requested simulator", () =>
    Effect.gen(function* () {
      const host = fakeHost({ [`idb ui describe-all --udid ${UDID}`]: TREE });
      const result = yield* runCli(describeUiCli([UDID])).pipe(Effect.provide(host.layer));
      expect(result).toEqual({ code: 0, stdout: "(  43, 385) [Button] 'All'\n", stderr: "" });
      expect(host.calls).toEqual([`idb ui describe-all --udid ${UDID}`]);
    }),
  );

  it.effect("reads the first booted simulator when no UDID is given", () =>
    Effect.gen(function* () {
      const host = fakeHost({
        "xcrun simctl list devices booted": `    iPhone 17 (${UDID}) (Booted)\n`,
        [`idb ui describe-all --udid ${UDID}`]: TREE,
      });
      const result = yield* runCli(describeUiCli([])).pipe(Effect.provide(host.layer));
      expect(result).toEqual({ code: 0, stdout: "(  43, 385) [Button] 'All'\n", stderr: "" });
      expect(host.calls).toEqual([
        "xcrun simctl list devices booted",
        `idb ui describe-all --udid ${UDID}`,
      ]);
    }),
  );

  it.effect("exits 1 when no simulator is booted", () =>
    Effect.gen(function* () {
      const host = fakeHost({ "xcrun simctl list devices booted": "== Devices ==\n" });
      const result = yield* runCli(describeUiCli([])).pipe(Effect.provide(host.layer));
      expect(result).toEqual({ code: 1, stdout: "", stderr: "no booted simulator\n" });
    }),
  );

  it.effect("exits 1 with a hint when idb prints something other than JSON", () =>
    Effect.gen(function* () {
      const host = fakeHost({ [`idb ui describe-all --udid ${UDID}`]: "error: no companion" });
      const result = yield* runCli(describeUiCli([UDID])).pipe(Effect.provide(host.layer));
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: "failed to parse idb output (is idb_companion running? run idb-bootstrap.ts)\n",
      });
    }),
  );

  it.effect("exits 1 with the spawn failure when idb cannot start", () =>
    Effect.gen(function* () {
      const host = fakeHost({ [`idb ui describe-all --udid ${UDID}`]: new Error("ENOENT: idb") });
      const result = yield* runCli(describeUiCli([UDID])).pipe(Effect.provide(host.layer));
      expect(result).toEqual({ code: 1, stdout: "", stderr: "ENOENT: idb\n" });
    }),
  );
});

describe("describe-ui entry point", () => {
  it("runs idb from ~/.local/bin and prints its elements", () => {
    const home = mkdtempSync(join(tmpdir(), "describe-ui-"));
    try {
      const bin = join(home, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "idb"), `#!/bin/sh\ncat <<'EOF'\n${TREE}\nEOF\n`);
      chmodSync(join(bin, "idb"), 0o755);
      const result = spawnSync("bun", [join(import.meta.dirname, "describe-ui.ts"), UDID], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      });
      expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
        status: 0,
        stdout: "(  43, 385) [Button] 'All'\n",
        stderr: "",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
