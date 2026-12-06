import { afterAll, describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import type { Item } from "./backlog-store/schema.ts";
import { resolveConfig } from "./config.ts";
import { tempDir, withProc, inEnv } from "./fixture.ts";
import { fakeProc, ok } from "./proc.ts";
import { stalePath } from "./watch-lock.ts";
import {
  armWatcher,
  createWatchViewWriter,
  renderWatchView,
  stopWatcher,
  watcherInfoLine,
  watchViewLines,
  WATCHER_DOMAIN_LABEL,
  type WatchView,
} from "./watch-terminal.ts";

const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const config = () => {
  const state = tempDir("coordinate-watcher-terminal-");
  made.push(state);
  return resolveConfig({ state_dir: state, backlog_dir: join(state, "backlogs") }, "/c");
};

const owner = JSON.stringify({
  address: "t1",
  name: "coordinator",
  state: "live",
  labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
});

describe("domain watcher terminal", () => {
  it.effect(
    "launches a child with explicit owner and domain labels, without delegate or no-notify flags",
    () =>
      Effect.gen(function* () {
        const cfg = yield* config();
        const fake = fakeProc((argv) => {
          if (argv[1] === "get" && argv[2] === "t1") return ok(owner);
          if (argv[1] === "ls") return ok('{"terminals":[]}');
          if (argv[1] === "run") return ok('{"address":"t7"}');
          throw new Error(`unexpected command: ${argv.join(" ")}`);
        });

        const info = yield* withProc(armWatcher(cfg, "app", "t1"), fake.layer);
        const run = fake.calls.find((call) => call.argv[1] === "run");
        expect(info).toEqual({
          state: "starting",
          terminal: "t7",
          pid: undefined,
          detail: undefined,
        });
        expect(run?.argv).toContain("--parent");
        expect(run?.argv).toContain("t1");
        expect(run?.argv).toContain("--label");
        expect(run?.argv).toContain(`${WATCHER_DOMAIN_LABEL}=app`);
        expect(run?.argv).toContain("fleet.role=watcher");
        expect(run?.argv).toContain("--deliver");
        expect(run?.argv).toContain("--domain");
        expect(run?.argv).toContain("--owner");
        expect(run?.argv).toContain("t1");
        expect(run?.argv.includes("fleet.domain=app")).toBe(false);
        expect(run?.argv.includes("--no-notify")).toBe(false);
        expect(run?.argv.includes("--outlive-parent")).toBe(false);
      }),
  );

  it.effect(
    "passes the coordinator's COORDINATE_CONFIG to the watcher, whose terminal Herdr starts without it",
    () =>
      Effect.gen(function* () {
        const cfg = yield* config();
        const fake = fakeProc((argv) => {
          if (argv[1] === "get" && argv[2] === "t1") return ok(owner);
          if (argv[1] === "ls") return ok('{"terminals":[]}');
          if (argv[1] === "run") return ok('{"address":"t7"}');
          throw new Error(`unexpected command: ${argv.join(" ")}`);
        });
        const script = join(import.meta.dirname, "..", "coordinate.ts");
        const watch = [
          "watch",
          "--deliver",
          "--domain",
          "app",
          "--owner",
          "t1",
          "--role",
          "coordinator",
        ];
        const command = (env: Record<string, string | undefined>) =>
          Effect.gen(function* () {
            yield* withProc(inEnv(armWatcher(cfg, "app", "t1", false), env), fake.layer);
            const argv = fake.calls.findLast((call) => call.argv[1] === "run")?.argv ?? [];
            return argv.slice(argv.indexOf("--") + 1);
          });
        expect(yield* command({ COORDINATE_CONFIG: "/sandbox/config.json" })).toEqual([
          Bun.which("env")!,
          "COORDINATE_CONFIG=/sandbox/config.json",
          process.execPath,
          script,
          ...watch,
        ]);
        expect(yield* command({})).toEqual([process.execPath, script, ...watch]);
      }),
  );

  it.effect("resolves env from the coordinator's nonstandard PATH", () =>
    Effect.gen(function* () {
      const cfg = yield* config();
      const bin = tempDir("coordinate-watcher-bin-");
      made.push(bin);
      const envPath = Bun.which("env");
      if (envPath === null) throw new Error("env is unavailable in the test process PATH");
      symlinkSync(envPath, join(bin, "env"));
      const fake = fakeProc((argv) => {
        if (argv[1] === "get" && argv[2] === "t1") return ok(owner);
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "run") return ok('{"address":"t7"}');
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });

      yield* withProc(
        inEnv(armWatcher(cfg, "app", "t1", false), {
          COORDINATE_CONFIG: "/sandbox/config.json",
          PATH: bin,
        }),
        fake.layer,
      );
      const argv = fake.calls.find((call) => call.argv[1] === "run")?.argv ?? [];
      expect(argv.slice(argv.indexOf("--") + 1, argv.indexOf("--") + 4)).toEqual([
        join(bin, "env"),
        "COORDINATE_CONFIG=/sandbox/config.json",
        process.execPath,
      ]);
    }),
  );

  it.effect("arms the manager domain's watcher with --role manager", () =>
    Effect.gen(function* () {
      const cfg = yield* config();
      const manager = JSON.stringify({
        address: "t1",
        state: "live",
        labels: { "fleet.role": "coordinator", "fleet.domain": "manager" },
      });
      const fake = fakeProc((argv) => {
        if (argv[1] === "get" && argv[2] === "t1") return ok(manager);
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "run") return ok('{"address":"t7"}');
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });
      yield* withProc(inEnv(armWatcher(cfg, "manager", "t1", false), {}), fake.layer);
      const argv = fake.calls.find((call) => call.argv[1] === "run")?.argv ?? [];
      expect(argv.slice(argv.indexOf("--") + 3)).toEqual([
        "watch",
        "--deliver",
        "--domain",
        "manager",
        "--owner",
        "t1",
        "--role",
        "manager",
      ]);
    }),
  );

  it.effect("reuses a live watcher instead of launching a second terminal", () =>
    Effect.gen(function* () {
      const cfg = yield* config();
      const fake = fakeProc((argv) => {
        if (argv[1] === "get" && argv[2] === "t1") return ok(owner);
        if (argv[1] === "ls" && argv.includes(`${WATCHER_DOMAIN_LABEL}=app`))
          return ok('{"terminals":[{"address":"t7","state":"live","parent":"t1"}]}');
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });

      expect(yield* withProc(armWatcher(cfg, "app", "t1"), fake.layer)).toEqual({
        state: "starting",
        terminal: "t7",
        pid: undefined,
        detail: undefined,
      });
      expect(fake.calls.filter((call) => call.argv[1] === "run")).toHaveLength(0);
    }),
  );

  it.effect(
    "replaces an exited stale watcher whose terminal lingers instead of reporting it starting",
    () =>
      Effect.gen(function* () {
        const cfg = yield* config();
        mkdirSync(join(cfg.stateDir, "watch"), { recursive: true });
        writeFileSync(stalePath(cfg.stateDir, "app"), "999999\n");
        let live = true;
        const fake = fakeProc((argv) => {
          if (argv[1] === "get" && argv[2] === "t1") return ok(owner);
          if (argv[1] === "ls" && argv.includes(`${WATCHER_DOMAIN_LABEL}=app`))
            return ok(
              live
                ? '{"terminals":[{"address":"t7","state":"live","parent":"t1"}]}'
                : '{"terminals":[]}',
            );
          if (argv[1] === "kill" && argv[2] === "t7") return ok("{}");
          if (argv[1] === "rm" && argv[2] === "t7") {
            live = false;
            return ok("{}");
          }
          if (argv[1] === "run") return ok('{"address":"t8"}');
          throw new Error(`unexpected command: ${argv.join(" ")}`);
        });

        expect(yield* withProc(armWatcher(cfg, "app", "t1"), fake.layer)).toEqual({
          state: "starting",
          terminal: "t8",
          pid: undefined,
          detail: undefined,
        });
        expect(
          fake.calls
            .filter((call) => call.argv[1] !== "get" && call.argv[1] !== "ls")
            .map((call) => call.argv.slice(1, 3)),
        ).toEqual([
          ["kill", "t7"],
          ["rm", "t7"],
          ["run", "--bg"],
        ]);
        expect(existsSync(stalePath(cfg.stateDir, "app"))).toBe(false);
      }),
  );

  it("reports a stale watcher as stale, not running", () => {
    expect(watcherInfoLine({ state: "stale", terminal: "t7", pid: 42, detail: undefined })).toBe(
      "watcher stale (t7, pid 42): installed coordinate CLI changed; run coordinate watch --arm to restart it",
    );
  });

  it.effect("ends the calling owner's watcher on request", () =>
    Effect.gen(function* () {
      const cfg = yield* config();
      let live = true;
      const fake = fakeProc((argv) => {
        if (argv[1] === "get" && argv[2] === "t1") return ok(owner);
        if (argv[1] === "ls")
          return ok(
            live
              ? '{"terminals":[{"address":"t7","state":"live","parent":"t1"}]}'
              : '{"terminals":[]}',
          );
        if (argv[1] === "kill" && argv[2] === "t7") return ok("{}");
        if (argv[1] === "rm" && argv[2] === "t7") {
          live = false;
          return ok("{}");
        }
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });

      expect(yield* withProc(stopWatcher(cfg, "app", "t1"), fake.layer)).toEqual([
        "stopped watcher t7",
      ]);
      expect(fake.calls.map((call) => call.argv.slice(0, 3))).toContainEqual(["hc", "kill", "t7"]);
    }),
  );
});

const item: Item = {
  id: "i7",
  title: "Review deployment",
  status: "waiting-user",
  touches: [],
  decided: [],
  ask: {
    question: "Deploy today?",
    context: null,
    options: [],
    rec: null,
    recReason: null,
    discuss: null,
  },
  answered: [],
  due: "2026-11-22",
  delegates: [],
  createdAt: "2026-11-20T00:00:00.000Z",
  closedAt: null,
  outcome: null,
};

const localTime = (value: number | undefined): string => {
  if (value === undefined) return "not yet";
  const date = new Date(value);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
};

const localDateTime = (value: number): string => {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day} ${localTime(value)}`;
};

const view: WatchView = {
  domain: "app",
  owner: "t1",
  ownerState: "live",
  pid: 42,
  started: Date.parse("2026-11-20T10:00:00.000Z"),
  intervalMs: 5_000,
  forgeIntervalMs: 90_000,
  lastTick: Date.parse("2026-11-20T10:00:05.000Z"),
  nextForge: Date.parse("2026-11-20T10:01:30.000Z"),
  nextDue: Date.parse("2026-11-20T10:00:10.000Z"),
  outboxDepth: 1,
  lastDelivery: "refused: dialog; retry in 5s",
  delegates: { t2: { name: "worker", status: "working", turn: 2 } },
  repos: ["github.com/acme/app"],
  prs: {
    "github.com/acme/app#7": {
      state: "open",
      checks: "pass",
      review: "none",
      url: "https://example.test/7",
    },
  },
  items: [item],
  log: [
    {
      at: Date.parse("2026-11-20T10:00:05.000Z"),
      event: {
        id: "a",
        kind: "due",
        attrs: { item: "i7", due: "2026-11-22" },
        fields: { title: "Review deployment" },
        text: "",
      },
      delivery: "refused: dialog; retry in 5s",
    },
  ],
};

describe("watch terminal view", () => {
  it("shows the monitored domain, current status and delivered event history", () => {
    const lines = watchViewLines(view);
    expect(lines).toContain("coordinate watch: app");
    expect(lines).toContain(`owner: t1 (live) | pid 42 | started ${localDateTime(view.started)}`);
    expect(lines).toContain("live delegates (1): worker [working] (t2)");
    expect(lines).toContain("owned repos (1): app");
    expect(lines).toContain("PRs (1): github.com/acme/app#7 open/pass/none");
    expect(lines).toContain("due dates (1): 2026-11-22 i7 Review deployment");
    expect(lines).toContain("asks waiting on user (1): i7 Review deployment: Deploy today?");
    expect(lines[8]).toContain(`last tick ${localTime(view.lastTick)}`);
    expect(lines[8]).toContain(`next forge ${localTime(view.nextForge)}`);
    expect(lines[8]).toContain(`next due ${localTime(view.nextDue)}`);
    expect(lines.at(-1)).toBe(
      `${localTime(view.log[0]?.at)} due i7 2026-11-22 Review deployment [ea] | refused: dialog; retry in 5s`,
    );
    expect(lines[1]).toContain(`started ${localDateTime(view.started)}`);
  });

  it("shows a manager's coordinator fleet in place of owned repos", () => {
    const lines = watchViewLines({
      ...view,
      repos: [],
      fleet: ["app t3 [settled]", "ops t4 [lease]"],
    });
    expect(lines[4]).toBe("coordinators (2): app t3 [settled], ops t4 [lease]");
    expect(watchViewLines({ ...view, fleet: [] })[4]).toBe("coordinators (0): none");
  });

  it("uses a plain-text snapshot without ANSI controls when requested", () => {
    const output = renderWatchView(view, { ansi: false, columns: 100, rows: 24 });
    expect(output).toBe(`${watchViewLines(view).join("\n")}\n`);
  });

  it("prints current plain status and only newly appended log entries", () => {
    const writes: string[] = [];
    const writer = createWatchViewWriter((output) => writes.push(output), {
      ansi: false,
      columns: 120,
      rows: 24,
    });
    writer(view);
    const next = { ...view, lastDelivery: "sent to t1" };
    writer(next);
    const lines = watchViewLines(next);
    expect(writes).toEqual([
      `${watchViewLines(view).join("\n")}\n`,
      `${[lines[1], ...lines.slice(3, 9)].join(" | ")}\n`,
    ]);
  });

  it("renders a fixed header above the scrolling event region in interactive mode", () => {
    const output = renderWatchView(view, { ansi: true, columns: 120, rows: 24 });
    expect(output.startsWith("\u001b[2J\u001b[r\u001b[1;1H")).toBe(true);
    expect(output).toContain("coordinate watch: app");
    expect(output).toContain(
      `\u001b[11;1H${localTime(view.log[0]?.at)} due i7 2026-11-22 Review deployment [ea]`,
    );
  });

  it("updates the header without clearing previous events, then appends new events", () => {
    const writes: string[] = [];
    const writer = createWatchViewWriter((output) => writes.push(output), {
      ansi: true,
      columns: 120,
      rows: 24,
    });
    writer(view);
    const next: WatchView = {
      ...view,
      lastDelivery: "sent to t1",
      log: [
        ...view.log,
        {
          at: Date.parse("2026-11-20T10:00:10.000Z"),
          event: { id: "b", kind: "answered", attrs: { item: "i7" }, fields: {}, text: "" },
          delivery: "replayed from outbox, sent to t1",
        },
      ],
    };
    writer(next);
    expect(writes[1]?.startsWith("\u001b[r\u001b[1;1H")).toBe(true);
    expect(writes[1]).toContain("last tick");
    expect(writes[1]).toContain("[eb] | replayed from outbox, sent to t1");
  });
});
