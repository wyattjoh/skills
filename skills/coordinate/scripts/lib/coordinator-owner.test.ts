import { afterEach, describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Fiber } from "effect";
import { createDocument } from "./backlog-doc.ts";
import { resolveConfig } from "./config.ts";
import { acknowledgeHandoff, resumeWatcher, takeover } from "./coordinator-owner.ts";
import { hostRun, tempDir, withProc, failureIn, inEnv } from "./fixture.ts";
import { LEASE_TTL_MS, leaseLive, leaseOf, takeLease } from "./lease.ts";
import { start } from "./lifecycle.ts";
import { FAKE_CORE, fakeProc, ok } from "./proc.ts";
import { stateStore } from "./state.ts";
import { lockPath, stalePath } from "./watch-lock.ts";
import { WATCHER_DOMAIN_LABEL } from "./watch-terminal.ts";
import { watch } from "./watch.ts";

const domain = "handoff-fixture";
const incumbent = "t61p";
const successor = "t6bf";
const watcher = "t682";
const oldLabels = { "fleet.role": "coordinator", "fleet.domain": domain };
const report = "i1 still open; i2 has a pending ask; parser delegate stays running";
const env = (address: string) => ({ HC_TERMINAL_ID: address });
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).toReversed()) await clean();
});

const sandbox = (
  options: { occupied?: boolean; rejectStop?: boolean; rejectLaunch?: boolean } = {},
) =>
  Effect.gen(function* () {
    const { occupied = true, rejectStop = false, rejectLaunch = false } = options;
    const state = tempDir("coordinate-owner-");
    cleanups.push(() => rmSync(state, { recursive: true, force: true }));
    const config = yield* resolveConfig(
      { state_dir: state, backlog_dir: join(state, "backlogs") },
      "/c",
    );
    const addressLabels: Record<string, Record<string, string>> = {
      [incumbent]: occupied ? oldLabels : {},
      [successor]: {},
    };
    const path = join(state, "backlogs", `${domain}.json`);
    const snapshot = () => readFileSync(path, "utf8");
    const lock = lockPath(state, domain);
    const request = Promise.withResolvers<string>();
    const denied = { exitCode: 1, stdout: "", stderr: "synthetic failure" };
    let child: { address: string; parent: string; pid?: number } | undefined;
    const launch = (address: string, parent: string, running: boolean) => {
      if (!running) {
        child = { address, parent };
        return;
      }
      // Real PID verification, but no real watcher, Herdr connection, or event delivery.
      const proc = Bun.spawn(
        [process.execPath, "-e", "setTimeout(() => {}, 15000)", "coordinate", "watch"],
        {
          env: process.env,
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      cleanups.push(async () => {
        proc.kill();
        await proc.exited;
      });
      child = { address, parent, pid: proc.pid };
      mkdirSync(dirname(lock), { recursive: true });
      writeFileSync(lock, `${proc.pid}\n`);
    };
    if (occupied) {
      yield* createDocument(config, domain);
      yield* takeLease(
        stateStore(state),
        domain,
        { machine: FAKE_CORE, address: incumbent },
        Date.now(),
      );
      launch(watcher, incumbent, true);
    }
    const fake = fakeProc((argv) => {
      if (argv[0] === "ps") return hostRun(argv);
      const [, verb, target = ""] = argv;
      if (verb === "get") {
        if (child?.address === target)
          return ok(JSON.stringify({ ...child, labels: { [WATCHER_DOMAIN_LABEL]: domain } }));
        if (target in addressLabels)
          return ok(JSON.stringify({ address: target, labels: addressLabels[target] }));
      }
      if (verb === "ls") {
        const terminals = argv.includes(`${WATCHER_DOMAIN_LABEL}=${domain}`)
          ? child
            ? [child]
            : []
          : Object.entries(addressLabels)
              .filter(([, labels]) => labels["fleet.domain"] === domain)
              .map(([address]) => ({ address }));
        return ok(JSON.stringify({ terminals }));
      }
      if (verb === "label") {
        addressLabels[target] = Object.fromEntries(
          argv.slice(3, -1).map((entry) => entry.split("=")),
        );
        return ok("{}");
      }
      if (verb === "send" && target === incumbent) {
        const token = /Explicit coordinate handoff ([\da-f-]+):/.exec(argv[3] ?? "")?.[1];
        if (!token) throw new Error("missing handoff token");
        request.resolve(token);
        return ok("{}");
      }
      if (verb === "kill" && child?.address === target) return rejectStop ? denied : ok("{}");
      if (verb === "rm" && child?.address === target) {
        if (rejectStop) return denied;
        child = undefined;
        rmSync(lock, { force: true });
        return ok("{}");
      }
      if (verb === "run") {
        if (rejectLaunch) return denied;
        launch("t-new-watch", argv[argv.indexOf("--parent") + 1] ?? "", occupied);
        return ok('{"address":"t-new-watch"}');
      }
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    });
    const writes = () =>
      fake.calls.filter(({ argv }) =>
        ["send", "label", "kill", "rm", "run"].includes(argv[1] ?? ""),
      );
    return {
      config,
      fake,
      request: request.promise,
      writes,
      snapshot,
      addressLabels,
      child: () => child,
    };
  });

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

describe("coordinator ownership", () => {
  it.live(
    "refuses the duplicate start without lease, label or watcher writes; the owner can restart",
    () =>
      Effect.gen(function* () {
        const box = yield* sandbox();
        const before = box.snapshot();
        const err = yield* failureIn(
          inEnv(start(box.config, domain), env(successor)),
          box.fake.layer,
        );
        expect(message(err)).toContain(`${FAKE_CORE}/${incumbent} holds its lease`);
        expect(message(err)).toContain(`coordinate takeover ${domain}`);
        expect(box.snapshot()).toBe(before);
        expect(box.writes()).toEqual([]);
        const lines = yield* withProc(
          inEnv(start(box.config, domain), env(incumbent)),
          box.fake.layer,
        );
        expect(lines).toContain(`watcher running (${watcher}, pid ${box.child()?.pid})`);
        expect(box.writes().map(({ argv }) => argv[1])).toEqual(["label"]);
      }),
  );

  it.live(
    "reports only the calling owner's watcher on resume; even the lease holder refuses a foreign watcher",
    () =>
      Effect.gen(function* () {
        const box = yield* sandbox();
        expect(
          yield* withProc(resumeWatcher(box.config, domain, incumbent), box.fake.layer),
        ).toMatchObject({ state: "running", terminal: watcher });
        const foreign = yield* failureIn(
          resumeWatcher(box.config, domain, successor),
          box.fake.layer,
        );
        expect(message(foreign)).toContain(`lease belongs to ${FAKE_CORE}/${incumbent}`);
        const child = box.child();
        if (!child) throw new Error("missing fixture watcher");
        child.parent = successor;
        const before = box.snapshot();
        const mismatch = yield* failureIn(
          resumeWatcher(box.config, domain, incumbent),
          box.fake.layer,
        );
        expect(message(mismatch)).toContain(
          `watcher conflict for ${domain}: ${watcher} (parent ${successor})`,
        );
        const startMismatch = yield* failureIn(
          inEnv(start(box.config, domain), env(incumbent)),
          box.fake.layer,
        );
        expect(message(startMismatch)).toContain(
          `watcher conflict for ${domain}: ${watcher} (parent ${successor})`,
        );
        expect(box.writes()).toEqual([]);
        expect(box.snapshot()).toBe(before);
      }),
  );

  it.live("renews the holder's own expired lease on resume instead of refusing it", () =>
    Effect.gen(function* () {
      const box = yield* sandbox();
      const holder = { machine: FAKE_CORE, address: incumbent };
      yield* takeLease(
        stateStore(box.config.stateDir),
        domain,
        holder,
        Date.now() - LEASE_TTL_MS - 1_000,
      );
      expect(
        yield* withProc(resumeWatcher(box.config, domain, incumbent), box.fake.layer),
      ).toMatchObject({ state: "running", terminal: watcher });
      const lease = leaseOf(JSON.parse(box.snapshot()));
      expect(lease?.address).toBe(incumbent);
      expect(lease === undefined ? false : leaseLive(lease, Date.now())).toBe(true);
      expect(box.writes()).toEqual([]);
    }),
  );

  it.live(
    "does not renew a lapsed lease for a holder terminal that is no longer a coordinator",
    () =>
      Effect.gen(function* () {
        const box = yield* sandbox();
        const holder = { machine: FAKE_CORE, address: incumbent };
        yield* takeLease(
          stateStore(box.config.stateDir),
          domain,
          holder,
          Date.now() - LEASE_TTL_MS - 1_000,
        );
        box.addressLabels[incumbent] = {};
        const before = box.snapshot();
        const error = yield* failureIn(
          resumeWatcher(box.config, domain, incumbent),
          box.fake.layer,
        );
        expect(message(error)).toBe(`owner ${incumbent} is not a live coordinator for ${domain}`);
        expect(box.snapshot()).toBe(before);
        expect(box.writes()).toEqual([]);
      }),
  );

  it.live("names another holder's expired lease as expired on resume", () =>
    Effect.gen(function* () {
      const box = yield* sandbox();
      const store = stateStore(box.config.stateDir);
      const held = leaseOf(JSON.parse(box.snapshot()));
      const taken = yield* takeLease(
        store,
        domain,
        { machine: FAKE_CORE, address: successor },
        Date.now() - LEASE_TTL_MS - 1_000,
        held,
      );
      const before = box.snapshot();
      const error = yield* failureIn(resumeWatcher(box.config, domain, incumbent), box.fake.layer);
      expect(message(error)).toBe(
        `cannot resume ${domain} from ${incumbent}: the lease of ${FAKE_CORE}/${successor} expired at ${taken.expiry}; run coordinate start ${domain} to take it`,
      );
      expect(box.snapshot()).toBe(before);
      expect(box.writes()).toEqual([]);
    }),
  );

  it.live("restarts a watcher that marked itself stale instead of reporting it running", () =>
    Effect.gen(function* () {
      const box = yield* sandbox();
      const stale = box.child()?.pid;
      writeFileSync(stalePath(box.config.stateDir, domain), `${stale}\n`);
      expect(yield* withProc(resumeWatcher(box.config, domain, incumbent), box.fake.layer)).toEqual(
        {
          state: "starting",
          terminal: "t-new-watch",
          pid: undefined,
          detail: undefined,
        },
      );
      expect(box.writes().map(({ argv }) => argv.slice(1, 3))).toEqual([
        ["kill", watcher],
        ["rm", watcher],
        ["run", "--bg"],
      ]);
      expect(existsSync(stalePath(box.config.stateDir, domain))).toBe(false);
    }),
  );

  it.live("does not let a raw watch loop replace the incumbent's live watcher", () =>
    Effect.gen(function* () {
      const box = yield* sandbox();
      const error = yield* failureIn(
        watch(box.config, {
          domain,
          owner: successor,
          replace: true,
          deliver: false,
          follow: false,
          intervalMs: 100,
          forgeIntervalMs: 100,
          maxMs: 0,
          today: () => "2026-12-02",
          emit: () => {},
        }),
        box.fake.layer,
      );
      expect(message(error)).toContain("a watch loop cannot replace an existing watcher");
      expect(
        yield* withProc(resumeWatcher(box.config, domain, incumbent), box.fake.layer),
      ).toMatchObject({ state: "running", terminal: watcher });
      expect(box.writes()).toEqual([]);
    }),
  );

  it.live("lets only one concurrent start write coordinator labels and launch a child", () =>
    Effect.gen(function* () {
      const box = yield* sandbox({ occupied: false });
      const results = yield* Effect.all(
        [incumbent, successor].map((address) =>
          Effect.exit(withProc(inEnv(start(box.config, domain), env(address)), box.fake.layer)),
        ),
        { concurrency: "unbounded" },
      );
      expect(results.map(({ _tag }) => _tag).toSorted()).toEqual(["Failure", "Success"]);
      const owner = leaseOf(JSON.parse(box.snapshot()))?.address;
      expect(box.child()?.parent).toBe(owner);
      expect(box.writes().map(({ argv }) => argv[1])).toEqual(["label", "run"]);
    }),
  );

  it.live(
    "hands off only after the exact incumbent ack, and verifies the successor's lease, labels and child PID",
    () =>
      Effect.gen(function* () {
        const box = yield* sandbox();
        const pending = yield* Effect.forkChild(
          withProc(takeover(box.config, domain, successor, 3_000), box.fake.layer),
        );
        const token = yield* Effect.raceFirst(
          Effect.promise(() => box.request),
          Fiber.join(pending).pipe(Effect.andThen(Effect.die(new Error("missing request")))),
        );
        expect(box.writes().map(({ argv }) => argv[1])).toEqual(["send"]);
        expect(leaseOf(JSON.parse(box.snapshot()))?.address).toBe(incumbent);
        const wrong = yield* failureIn(
          acknowledgeHandoff(box.config, domain, "wrong", report, incumbent),
          box.fake.layer,
        );
        expect(message(wrong)).toContain("wrong, expired, or already acknowledged request");
        const self = yield* failureIn(
          acknowledgeHandoff(box.config, domain, token, report, successor),
          box.fake.layer,
        );
        expect(message(self)).toBe(
          `cannot verify ${successor} is the incumbent coordinator for ${domain}`,
        );
        expect(box.writes().map(({ argv }) => argv[1])).toEqual(["send"]);
        yield* withProc(
          acknowledgeHandoff(box.config, domain, token, report, incumbent),
          box.fake.layer,
        );
        expect(yield* Fiber.join(pending)).toEqual([
          `transferred ${domain} from ${incumbent} to ${successor}`,
          `watcher running (t-new-watch, pid ${box.child()?.pid})`,
          `handoff ${token} from ${incumbent}:`,
          report,
        ]);
        expect(box.writes().map(({ argv }) => argv.slice(1, 3))).toEqual([
          ["send", incumbent],
          ["kill", watcher],
          ["rm", watcher],
          ["label", incumbent],
          ["label", successor],
          ["run", "--bg"],
        ]);
        expect(box.addressLabels).toEqual({
          [incumbent]: { "fleet.role": "", "fleet.domain": "" },
          [successor]: oldLabels,
        });
        expect(leaseOf(JSON.parse(box.snapshot()))?.address).toBe(successor);
        expect(box.child()?.parent).toBe(successor);
      }),
  );

  it.live("rejects an ambiguous incumbent before notifying or touching ownership", () =>
    Effect.gen(function* () {
      const box = yield* sandbox();
      box.addressLabels["t-other"] = oldLabels;
      const before = box.snapshot();
      const err = yield* failureIn(takeover(box.config, domain, successor), box.fake.layer);
      expect(message(err)).toContain(`live coordinator labels: ${incumbent}, t-other`);
      expect(box.writes()).toEqual([]);
      expect(box.snapshot()).toBe(before);
    }),
  );

  it.live(
    "times out after successful notification without moving ownership, and rejects late ack",
    () =>
      Effect.gen(function* () {
        const box = yield* sandbox();
        const before = JSON.parse(box.snapshot());
        const pending = yield* Effect.forkChild(
          failureIn(takeover(box.config, domain, successor, 300), box.fake.layer),
        );
        const token = yield* Effect.raceFirst(
          Effect.promise(() => box.request),
          Fiber.join(pending).pipe(Effect.flatMap((error) => Effect.die(error))),
        );
        const err = yield* Fiber.join(pending);
        expect(message(err)).toContain(
          `timed out waiting for acknowledgment from ${incumbent}; ownership was not changed`,
        );
        const stale = yield* failureIn(
          acknowledgeHandoff(box.config, domain, token, report, incumbent),
          box.fake.layer,
        );
        expect(message(stale)).toContain("wrong, expired, or already acknowledged request");
        expect(box.writes().map(({ argv }) => argv[1])).toEqual(["send"]);
        expect(JSON.parse(box.snapshot())).toEqual(before);
      }),
  );

  it.live.each([
    {
      failure: "old watcher stop",
      rejectStop: true,
      rejectLaunch: false,
      owner: incumbent,
      labels: { [incumbent]: oldLabels, [successor]: {} },
    },
    {
      failure: "successor watcher launch",
      rejectStop: false,
      rejectLaunch: true,
      owner: successor,
      labels: { [incumbent]: { "fleet.role": "", "fleet.domain": "" }, [successor]: oldLabels },
    },
  ])("fails visibly after ack when $failure fails", ({ owner, labels, ...options }) =>
    Effect.gen(function* () {
      const box = yield* sandbox(options);
      const pending = yield* Effect.forkChild(
        failureIn(takeover(box.config, domain, successor, 3_000), box.fake.layer),
      );
      const token = yield* Effect.raceFirst(
        Effect.promise(() => box.request),
        Fiber.join(pending).pipe(Effect.flatMap((error) => Effect.die(error))),
      );
      yield* withProc(
        acknowledgeHandoff(box.config, domain, token, report, incumbent),
        box.fake.layer,
      );
      expect(message(yield* Fiber.join(pending))).toContain("takeover did not complete:");
      expect(leaseOf(JSON.parse(box.snapshot()))?.address).toBe(owner);
      expect(box.addressLabels).toEqual(labels);
      expect(
        box
          .writes()
          .filter(({ argv }) => argv[1] === "kill")
          .map(({ argv }) => argv[2]),
      ).toEqual([watcher]);
    }),
  );
});
