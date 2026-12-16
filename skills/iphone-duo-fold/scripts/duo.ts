#!/usr/bin/env bun
/**
 * Folds an iPhone Duo simulator and checks that it folded.
 * How it works and what was measured: ../references/how-it-works.md
 */
import { resolve } from "node:path";
import { Clock, Console, Effect } from "effect";
import { CliExit, exitCode } from "./cli.ts";
import { DuoError, DuoHost } from "./duo-host.ts";

const USAGE = `usage: duo <udid|name> <command>
  open | half | close          hinge to 180, 130 or 0 degrees
  angle <0-180>                any hinge angle
  orient <portrait|landscape|landscape-left|landscape-right|upside-down>
                               the way the shown screen's interface should read
  shot <file.png>              screenshot of the display in use
  state                        the current state`;

const COVER = "LCD";
const INNER = "LCD-1";

export interface DuoState {
  readonly angle: number;
  /** The display in use: LCD is the cover, LCD-1 the inner one, null while booting. */
  readonly display: string | null;
  readonly interface: "portrait" | "landscape" | null;
  /** Device orientation as devicectl reports it, relative to the display in use. */
  readonly device: string;
  readonly rotation: string | null;
  readonly backlight: string | null;
}

interface DisplayInfo {
  readonly active: boolean;
  readonly name: string;
  readonly nativeSize: readonly [number, number];
  readonly currentOrientation: string;
  readonly backlightState: string;
  readonly type: { readonly integrated?: unknown };
}

type Command =
  | { readonly kind: "angle"; readonly degrees: number }
  | { readonly kind: "orient"; readonly name: string }
  | { readonly kind: "shot"; readonly file: string }
  | { readonly kind: "state" };

// Interface orientation -> event value. The inner panel sits a quarter turn from the cover, so
// there a portrait device reads as landscape.
const COVER_EVENTS: Readonly<Record<string, string>> = {
  portrait: "portrait",
  "upside-down": "pud",
  landscape: "landscape-left",
  "landscape-left": "landscape-left",
  "landscape-right": "landscape-right",
};
const INNER_EVENTS: Readonly<Record<string, string>> = {
  portrait: "landscape-left",
  "upside-down": "landscape-right",
  landscape: "portrait",
  "landscape-left": "portrait",
  "landscape-right": "pud",
};
// Event value -> the orientation devicectl then reports for each panel.
const COVER_DEVICE: Readonly<Record<string, string>> = {
  portrait: "portrait",
  pud: "portraitUpsideDown",
  "landscape-left": "landscapeLeft",
  "landscape-right": "landscapeRight",
};
const INNER_DEVICE: Readonly<Record<string, string>> = {
  portrait: "landscapeRight",
  pud: "landscapeLeft",
  "landscape-left": "portrait",
  "landscape-right": "portraitUpsideDown",
};

/** Reads the command after the simulator argument, or null when it is not valid. */
export const parseCommand = (args: readonly string[]): Command | null => {
  const [name, value] = args;
  if (args.length === 1) {
    if (name === "open") return { kind: "angle", degrees: 180 };
    if (name === "half") return { kind: "angle", degrees: 130 };
    if (name === "close") return { kind: "angle", degrees: 0 };
    if (name === "state") return { kind: "state" };
    return null;
  }
  if (args.length !== 2 || !value) return null;
  if (name === "shot") return { kind: "shot", file: value };
  if (name === "orient" && Object.hasOwn(COVER_EVENTS, value))
    return { kind: "orient", name: value };
  if (name === "angle" && Number(value) >= 0 && Number(value) <= 180)
    return { kind: "angle", degrees: Number(value) };
  return null;
};

/** Combines `devicectl device info displays` JSON with the hinge angle. */
export const parseState = (json: string, angle: number): DuoState => {
  const { displays, orientation } = JSON.parse(json).result as {
    readonly displays: readonly DisplayInfo[];
    readonly orientation: { readonly currentDeviceNonFlatOrientation: string };
  };
  const device = orientation.currentDeviceNonFlatOrientation;
  const active = displays.find((display) => display.active && display.type.integrated);
  if (!active)
    return { angle, display: null, interface: null, device, rotation: null, backlight: null };
  const [width, height] = active.nativeSize;
  const turned = ["rot90", "rot270"].includes(active.currentOrientation);
  return {
    angle,
    display: active.name,
    interface: turned === width > height ? "portrait" : "landscape",
    device,
    rotation: active.currentOrientation,
    backlight: active.backlightState,
  };
};

/** Resolves the argument to the one booted iPhone Duo it names. */
const findDuo = Effect.fn("duo.findDuo")(function* (target: string) {
  const host = yield* DuoHost;
  const listed = JSON.parse(
    yield* host.run(["xcrun", "simctl", "list", "devices", "booted", "-j"]),
  ) as {
    readonly devices: Readonly<
      Record<
        string,
        readonly {
          readonly udid: string;
          readonly name: string;
          readonly deviceTypeIdentifier: string;
        }[]
      >
    >;
  };
  const duos = Object.values(listed.devices)
    .flat()
    .filter((device) => device.deviceTypeIdentifier.endsWith(".iPhone-Duo"));
  const matches = duos.filter((device) => device.udid === target || device.name === target);
  const [match] = matches;
  if (match && matches.length === 1) return match.udid;
  const booted = duos.map((device) => `${device.name} (${device.udid})`).join(", ") || "none";
  return yield* new DuoError({
    detail: `${matches.length} booted iPhone Duo simulators match "${target}". Booted: ${booted}`,
  });
});

const inGuest = Effect.fn("duo.inGuest")(function* (udid: string, ...args: string[]) {
  const host = yield* DuoHost;
  return yield* host.run(["xcrun", "simctl", "spawn", udid, yield* host.helper, ...args]);
});

const readState = Effect.fn("duo.readState")(function* (udid: string) {
  const host = yield* DuoHost;
  const angle = Number(yield* inGuest(udid, "get"));
  const json = yield* host.run([
    "xcrun",
    "devicectl",
    "device",
    "info",
    "displays",
    "-d",
    udid,
    "-q",
    "-j",
    "-",
  ]);
  return parseState(json, angle);
});

/** Polls until two reads in a row match, since the display swaps 1 to 3 s after the angle. */
const settled = Effect.fn("duo.settled")(function* (
  udid: string,
  want: (state: DuoState) => boolean,
  seconds: number,
) {
  const deadline = (yield* Clock.currentTimeMillis) + seconds * 1000;
  let good = 0;
  while (true) {
    const state = yield* readState(udid);
    good = want(state) && state.backlight === "activeOn" ? good + 1 : 0;
    if (good === 2) return { ok: true, state };
    if ((yield* Clock.currentTimeMillis) >= deadline) return { ok: false, state };
    yield* Effect.sleep("500 millis");
  }
});

const settle = Effect.fn("duo.settle")(function* (
  udid: string,
  want: (state: DuoState) => boolean,
  what: string,
  seconds = 20,
) {
  const { ok, state } = yield* settled(udid, want, seconds);
  if (ok) return state;
  return yield* new DuoError({
    detail: `${what} not reached in ${seconds} s; last state ${JSON.stringify(state)}`,
  });
});

/** Waits out a boot in progress: until then there is no active display or orientation. */
const ready = (udid: string) =>
  settle(
    udid,
    (state) => state.display !== null && state.device !== "unknown",
    "a started simulator",
    60,
  );

const fold = Effect.fn("duo.fold")(function* (udid: string, degrees: number) {
  // A single move from closed lands on the inner display from 90 degrees up, on the cover below.
  const display = degrees >= 90 ? INNER : COVER;
  const reached = (state: DuoState) =>
    Math.abs(state.angle - degrees) <= 1 && state.display === display;
  yield* inGuest(udid, "angle", String(degrees));
  const first = yield* settled(udid, reached, 6);
  if (first.ok) return first.state;
  // Small steps, and angles sent while SpringBoard starts, are recorded without swapping the
  // display, and sending the angle again changes nothing. Going through closed does.
  yield* inGuest(udid, "angle", "0");
  yield* settled(udid, (state) => state.angle <= 1 && state.display === COVER, 10);
  yield* inGuest(udid, "angle", String(degrees));
  return yield* settle(udid, reached, `${degrees} degrees on ${display}`);
});

const orient = Effect.fn("duo.orient")(function* (udid: string, name: string, inner: boolean) {
  const event = (inner ? INNER_EVENTS : COVER_EVENTS)[name] ?? name;
  const device = (inner ? INNER_DEVICE : COVER_DEVICE)[event];
  yield* inGuest(udid, "orient", event);
  // Rotation lands within 3 s. One still missing after 8 s was refused by the app in front.
  const state = yield* settle(
    udid,
    (next) => next.device === device,
    `orientation ${name} (the app in front may not support it)`,
    8,
  );
  const wanted = name.startsWith("landscape") ? "landscape" : "portrait";
  if (state.interface !== wanted)
    yield* Console.error(`duo: the app in front stays ${state.interface}`);
  return state;
});

const shot = Effect.fn("duo.shot")(function* (udid: string, file: string, state: DuoState) {
  const host = yield* DuoHost;
  const path = resolve(file);
  // Without --display simctl captures the inner panel, which is black while closed.
  yield* host.run([
    "xcrun",
    "simctl",
    "io",
    udid,
    "screenshot",
    `--display=${state.display}`,
    path,
  ]);
  return { ...state, file: path };
});

const execute = Effect.fn("duo.execute")(function* (target: string, command: Command) {
  const udid = yield* findDuo(target);
  if (command.kind === "state") return yield* readState(udid);
  const state = yield* ready(udid);
  if (command.kind === "angle") return yield* fold(udid, command.degrees);
  if (command.kind === "orient") return yield* orient(udid, command.name, state.display === INNER);
  return yield* shot(udid, command.file, state);
});

/** The duo CLI: prints the state reached as one JSON line, or the failure and exits 1. */
export const duoCli = Effect.fn("duoCli")(function* (argv: readonly string[]) {
  const [target, ...rest] = argv;
  if (target === "--help" || target === "-h") return yield* Console.log(USAGE);
  const command = parseCommand(rest);
  if (!target || !command) {
    yield* Console.error(USAGE);
    return yield* new CliExit({ code: 1 });
  }
  const result = yield* execute(target, command).pipe(
    Effect.catchTag("DuoError", (error) =>
      Console.error(`duo: ${error.detail}`).pipe(Effect.andThen(new CliExit({ code: 1 }))),
    ),
  );
  yield* Console.log(JSON.stringify(result));
});

if (import.meta.main) {
  const code = await Effect.runPromise(
    exitCode(duoCli(Bun.argv.slice(2)).pipe(Effect.provide(DuoHost.live(process.env)))),
  );
  process.exit(code);
}
