import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { runCli } from "./cli-testing.ts";
import { DuoHost } from "./duo-host.ts";
import { duoCli, parseCommand, parseState } from "./duo.ts";

const UDID = "ABCDEF01-2345-6789-ABCD-EF0123456789";

const displaysJson = (active: "LCD" | "LCD-1" | null, rotation: string, device: string) =>
  JSON.stringify({
    result: {
      displays: [
        { name: "LCD", nativeSize: [1398, 2034] },
        { name: "LCD-1", nativeSize: [2007, 2853] },
      ].map((display) => ({
        ...display,
        active: display.name === active,
        currentOrientation: display.name === active ? rotation : "rot0",
        backlightState: display.name === active ? "activeOn" : "off",
        type: { integrated: {} },
      })),
      orientation: { currentDeviceNonFlatOrientation: device },
    },
  });

/**
 * A Duo that swaps displays as measured: only a move of at least 90 degrees opens it,
 * and only a move to closed, or one of at least 100 degrees, closes it.
 */
const fakeDuo = (start: { angle: number; inner: boolean; stuck?: boolean }) => {
  const duo = { ...start, device: start.inner ? "landscapeRight" : "portrait" };
  const events: string[] = [];
  const shots: string[] = [];
  const devices = {
    devices: {
      "iOS-27-2": [
        { udid: UDID, name: "duo", deviceTypeIdentifier: "x.SimDeviceType.iPhone-Duo" },
        { udid: "other", name: "phone", deviceTypeIdentifier: "x.SimDeviceType.iPhone-17" },
      ],
    },
  };
  const move = (angle: number) => {
    const delta = angle - duo.angle;
    if (!duo.stuck && delta >= 90) duo.inner = true;
    if (!duo.stuck && (angle === 0 || delta <= -100)) duo.inner = false;
    duo.angle = angle;
    duo.device = duo.inner ? "landscapeRight" : "portrait";
  };
  const answer = (cmd: readonly string[]): string => {
    if (cmd[1] === "devicectl")
      return displaysJson(
        duo.inner ? "LCD-1" : "LCD",
        duo.device.startsWith("landscape") ? "rot90" : "rot0",
        duo.device,
      );
    if (cmd[2] === "list") return JSON.stringify(devices);
    if (cmd[2] === "io") {
      shots.push(cmd.slice(4).join(" "));
      return "";
    }
    const [verb = "", value = ""] = cmd.slice(5);
    if (verb === "get") return `${duo.angle.toFixed(1)}\n`;
    events.push(`${verb} ${value}`);
    if (verb === "angle") move(Number(value));
    if (verb === "orient") duo.device = value === "landscape-left" ? "portrait" : "landscapeRight";
    return "";
  };
  const layer = Layer.succeed(DuoHost, {
    run: (cmd) => Effect.sync(() => answer(cmd)),
    helper: Effect.succeed("/cache/duo-helper"),
  });
  const run = (...argv: string[]) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(runCli(duoCli(argv)).pipe(Effect.provide(layer)));
      yield* TestClock.adjust("2 minutes");
      return yield* Fiber.join(fiber);
    });
  return { run, events, shots };
};

const stateLine = (angle: number, inner: boolean) =>
  `${JSON.stringify({
    angle,
    display: inner ? "LCD-1" : "LCD",
    interface: inner ? "landscape" : "portrait",
    device: inner ? "landscapeRight" : "portrait",
    rotation: inner ? "rot90" : "rot0",
    backlight: "activeOn",
  })}\n`;

describe("parseCommand", () => {
  it("maps the named poses to angles", () => {
    expect([["open"], ["half"], ["close"], ["angle", "90"]].map(parseCommand)).toEqual([
      { kind: "angle", degrees: 180 },
      { kind: "angle", degrees: 130 },
      { kind: "angle", degrees: 0 },
      { kind: "angle", degrees: 90 },
    ]);
  });

  it("rejects missing, unknown and out of range values", () => {
    const invalid = [
      [],
      ["bend"],
      ["angle"],
      ["angle", ""],
      ["angle", "181"],
      ["angle", "wide"],
      ["orient", "sideways"],
      ["orient", "toString"],
      ["shot"],
      ["open", "extra"],
    ];
    expect(invalid.map(parseCommand)).toEqual(invalid.map(() => null));
  });
});

describe("parseState", () => {
  it("reads the turned inner panel as landscape", () => {
    expect(parseState(displaysJson("LCD-1", "rot90", "landscapeRight"), 180)).toEqual({
      angle: 180,
      display: "LCD-1",
      interface: "landscape",
      device: "landscapeRight",
      rotation: "rot90",
      backlight: "activeOn",
    });
  });

  it("reports no display while the simulator starts", () => {
    expect(parseState(displaysJson(null, "rot0", "unknown"), 0)).toEqual({
      angle: 0,
      display: null,
      interface: null,
      device: "unknown",
      rotation: null,
      backlight: null,
    });
  });
});

describe("duo CLI", () => {
  it.effect("opens in one move", () =>
    Effect.gen(function* () {
      const duo = fakeDuo({ angle: 0, inner: false });
      expect(yield* duo.run("duo", "open")).toEqual({
        code: 0,
        stdout: stateLine(180, true),
        stderr: "",
      });
      expect(duo.events).toEqual(["angle 180"]);
    }),
  );

  it.effect("goes through closed when a small step does not swap the display", () =>
    Effect.gen(function* () {
      const duo = fakeDuo({ angle: 90, inner: false });
      expect(yield* duo.run(UDID, "angle", "120")).toEqual({
        code: 0,
        stdout: stateLine(120, true),
        stderr: "",
      });
      expect(duo.events).toEqual(["angle 120", "angle 0", "angle 120"]);
    }),
  );

  it.effect("exits 1 with the last state when the display never swaps", () =>
    Effect.gen(function* () {
      const duo = fakeDuo({ angle: 0, inner: false, stuck: true });
      expect(yield* duo.run("duo", "open")).toEqual({
        code: 1,
        stdout: "",
        stderr: `duo: 180 degrees on LCD-1 not reached in 20 s; last state ${stateLine(180, false)}`,
      });
    }),
  );

  it.effect("turns the inner display a quarter turn from the event value", () =>
    Effect.gen(function* () {
      const duo = fakeDuo({ angle: 180, inner: true });
      const result = yield* duo.run("duo", "orient", "portrait");
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(result.stdout).interface).toBe("portrait");
      expect(duo.events).toEqual(["orient landscape-left"]);
    }),
  );

  it.effect("captures the display in use", () =>
    Effect.gen(function* () {
      const duo = fakeDuo({ angle: 0, inner: false });
      const result = yield* duo.run("duo", "shot", "out.png");
      expect(JSON.parse(result.stdout).file).toBe(resolve("out.png"));
      expect(duo.shots).toEqual([`screenshot --display=LCD ${resolve("out.png")}`]);
    }),
  );

  it.effect("lists the booted Duos when the name matches none", () =>
    Effect.gen(function* () {
      const duo = fakeDuo({ angle: 0, inner: false });
      expect(yield* duo.run("phone", "state")).toEqual({
        code: 1,
        stdout: "",
        stderr: `duo: 0 booted iPhone Duo simulators match "phone". Booted: duo (${UDID})\n`,
      });
    }),
  );

  it("prints usage and exits 1 from the real entry point", () => {
    const result = spawnSync("bun", [join(import.meta.dirname, "duo.ts"), "duo", "bend"], {
      encoding: "utf8",
      env: process.env,
    });
    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 1, stdout: "" });
    expect(result.stderr.split("\n")[0]).toBe("usage: duo <udid|name> <command>");
  });
});
