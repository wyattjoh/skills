import { afterAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { cli } from "./lib/cli-fixture.ts";
import { cliEnv, tempDir } from "./lib/fixture.ts";
import type { FakeDocCores } from "./lib/herdr-docs-fake.ts";
import { FAKE_CORE } from "./lib/proc.ts";
import { WATCHER_DOMAIN_LABEL } from "./lib/watch-terminal.ts";

const made: string[] = [];
afterAll(() => {
  for (const path of made) {
    // The backup files are read-only; their folders are not, so removal needs no chmod.
    rmSync(path, { recursive: true, force: true });
  }
});

const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };
const LONG_DOMAIN = "zz-a-domain-name-that-is-long";

type Result = { exit: number; stdout: string; stderr: string };

/**
 * A sandboxed CLI whose config names the home (this fake core, so the archives are here) and
 * starts on the files backend. `backend` rewrites the config's state_backend, as the user would.
 */
const sandbox = (
  terminals: Record<string, unknown> = {},
  lists: Record<string, unknown[]> = {},
  home: string = FAKE_CORE,
) => {
  const state = tempDir("coordinate-migrate-");
  made.push(state);
  // Built on herdr-doc once, so the fixture writes the fake cores file the home store answers from.
  const otherOwners = Object.fromEntries(
    ["web", LONG_DOMAIN].map((domain) => [
      `t-${domain}`,
      { address: `t-${domain}`, state: "live", labels: { ...COORDINATOR, "fleet.domain": domain } },
    ]),
  );
  const env = cliEnv(
    state,
    COORDINATOR,
    undefined,
    { ...otherOwners, ...terminals },
    lists,
    "herdr-doc",
  );
  const configFile = join(state, "config.json");
  const base = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
  const backend = (name: "files" | "herdr-doc") =>
    writeFileSync(configFile, JSON.stringify({ ...base, state_backend: name, state_home: home }));
  backend("files");
  const outside = { ...env };
  delete outside.HC_TERMINAL_ID;
  const run = (args: string[], commandEnv = env): Effect.Effect<Result> =>
    Effect.map(cli(args, commandEnv), ({ exit, stdout, stderr }) => ({ exit, stdout, stderr }));
  const cores = (): FakeDocCores =>
    JSON.parse(readFileSync(join(state, "herdr-docs.json"), "utf8")) as FakeDocCores;
  const startOtherDomain = (domain: string) =>
    run(["start", domain], { ...env, HC_TERMINAL_ID: `t-${domain}` });
  return { state, run, outside, backend, cores, configFile, startOtherDomain };
};

const ENDED = {
  name: "d-s-1",
  domain: "app",
  session: "s-1",
  cwd: "/nowhere",
  ended_at: "2026-11-18T10:00:00.000Z",
  upstream_only: "kept",
};
const QUEUE = {
  version: 1,
  nextOrder: 2,
  entries: [{ item: "i1", machine: "fake-remote", order: 1 }],
};

/**
 * A files state with two domains, a closed item, a finding, the harness policy, a capacity queue
 * and an ended record.
 */
const populate = (box: ReturnType<typeof sandbox>) =>
  Effect.gen(function* () {
    const { state, run, outside } = box;
    const steps = yield* Effect.all([
      run(["start", "app"]),
      run(["item", "add", "fix parser", "--domain", "app"]),
      run(["item", "add", "close me", "--domain", "app"]),
      run(["item", "close", "i2", "--outcome", "not needed", "--domain", "app"]),
      run([
        "finding",
        "add",
        "flaky",
        "--kind",
        "issue",
        "--detail",
        "seen twice",
        "--domain",
        "app",
      ]),
      box.startOtherDomain("web"),
      run(
        [
          "harness-policy",
          "global-set",
          "--enabled",
          "pi,claude",
          "--default",
          "pi",
          "--expected-revision",
          "0",
        ],
        outside,
      ),
    ]);
    expect(steps.map((step) => step.exit)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    mkdirSync(join(state, "capacity"), { recursive: true });
    writeFileSync(join(state, "capacity", "app.json"), `${JSON.stringify(QUEUE, null, 2)}\n`);
    mkdirSync(join(state, "ended"), { recursive: true });
    writeFileSync(join(state, "ended", "s-1.json"), `${JSON.stringify(ENDED, null, 1)}\n`);
  });

/**
 * What a reader sees of the shared state: both backlogs, the queue, the policy and ended records.
 */
const views = (box: ReturnType<typeof sandbox>) =>
  Effect.forEach(
    [
      ["backlog", "show", "--done", "--domain", "app"],
      ["backlog", "show", "--json", "--domain", "app"],
      ["backlog", "show", "--json", "--domain", "web"],
      ["queue", "show", "--json", "--domain", "app"],
      ["harness-policy", "show", "--json"],
      ["status", "--json", "--domain", "app"],
    ],
    (args) =>
      Effect.map(box.run(args, box.outside), (result) => {
        // The policy view names where the policy lives, the one line that differs by backend.
        const stdout = result.stdout.replaceAll(
          `herdr-doc://${FAKE_CORE}/cs.policy`,
          join(box.state, "delegate-harness-policy.json"),
        );
        return { args, exit: result.exit, stdout };
      }),
  );

const stamp = (text: string) =>
  text.replaceAll(/files-backup-\d{8}T\d{6}Z(-\d+)?/g, "files-backup-<stamp>");

describe("coordinate state migrate", () => {
  it.effect(
    "moves the shared state to the home and back, and every reader sees the same documents",
    () =>
      Effect.gen(function* () {
        const box = sandbox();
        const { state, run, backend, cores, configFile } = box;
        yield* populate(box);
        const before = yield* views(box);
        expect(before.map((view) => view.exit)).toEqual([0, 0, 0, 0, 0, 0]);
        // The status view carries the ended record, so the comparisons below cover it too.
        expect(before[5]?.stdout).toContain('"name": "d-s-1"');

        const there = yield* run(["state", "migrate", "--to", "herdr-doc"]);
        const home = `herdr-doc://${FAKE_CORE}`;
        expect({ ...there, stdout: stamp(there.stdout) }).toEqual({
          exit: 0,
          stderr: "",
          stdout: [
            `migrated shared state from files to herdr-doc on ${FAKE_CORE}:`,
            `  backlog app: ${state}/backlogs/app.json -> ${home}/cs.b.app`,
            `  backlog web: ${state}/backlogs/web.json -> ${home}/cs.b.web`,
            `  queue app: ${state}/capacity/app.json -> ${home}/cs.q.app`,
            `  policy: ${state}/delegate-harness-policy.json -> ${home}/cs.policy`,
            `  ended s-1: ${state}/ended/s-1.json -> ${home}/cs.ended.2#s-1`,
            "copied 5 documents; no queued launch claim is held, and claims are never copied",
            `backup: the source files moved to ${state}/files-backup-<stamp>, read-only`,
            `archives, session state, the wiki lint clock and watcher files stay files in ${state}`,
            `next: set "state_backend": "herdr-doc" in ${configFile} (migrate does not edit the config)`,
            "",
          ].join("\n"),
        });
        const [backup] = readdirSync(state).filter((name) => name.startsWith("files-backup-"));
        const backupDir = join(state, backup ?? "");
        expect(readdirSync(join(backupDir, "backlogs")).toSorted()).toEqual([
          "app.json",
          "web.json",
        ]);
        expect(statSync(join(backupDir, "backlogs", "app.json")).mode & 0o777).toBe(0o444);
        expect(
          readdirSync(join(state, "backlogs")).filter((name) => name.endsWith(".json")),
        ).toEqual([]);
        expect(Object.keys(cores().docs[FAKE_CORE] ?? {}).toSorted()).toEqual([
          "cs.b.app",
          "cs.b.web",
          "cs.domains",
          "cs.ended.2",
          "cs.policy",
          "cs.q.app",
        ]);

        backend("herdr-doc");
        expect(yield* views(box)).toEqual(before);

        const back = yield* run(["state", "migrate", "--to", "files"]);
        expect(back).toEqual({
          exit: 0,
          stderr: "",
          stdout: [
            `migrated shared state from herdr-doc on ${FAKE_CORE} to files:`,
            `  backlog app: ${home}/cs.b.app -> ${state}/backlogs/app.json`,
            `  backlog web: ${home}/cs.b.web -> ${state}/backlogs/web.json`,
            `  queue app: ${home}/cs.q.app -> ${state}/capacity/app.json`,
            `  policy: ${home}/cs.policy -> ${state}/delegate-harness-policy.json`,
            `  ended s-1: ${home}/cs.ended.2#s-1 -> ${state}/ended/s-1.json`,
            "copied 5 documents; no queued launch claim is held, and claims are never copied",
            `cleared: the documents on ${FAKE_CORE} now hold null (Herdr keeps each name as a tombstone)`,
            `archives, session state, the wiki lint clock and watcher files stay files in ${state}`,
            `next: set "state_backend": "files" in ${configFile} (migrate does not edit the config)`,
            "",
          ].join("\n"),
        });
        backend("files");
        expect(yield* views(box)).toEqual(before);

        // And there again: the cleared documents and the first backup do not stand in the way.
        expect((yield* run(["state", "migrate", "--to", "herdr-doc"])).exit).toBe(0);
        backend("herdr-doc");
        expect(yield* views(box)).toEqual(before);
      }),
  );

  it.effect(
    "refuses with exit 1 while a watcher, a delegate or a queued retry is live, moving nothing",
    () =>
      Effect.gen(function* () {
        const watching = sandbox(
          {},
          { [`${WATCHER_DOMAIN_LABEL}=app`]: [{ address: "t9", state: "live", parent: "t1" }] },
        );
        const delegating = sandbox(
          {
            t2: { address: "t2", name: "fix-a", state: "live", labels: { "fleet.domain": "app" } },
          },
          { "=ls --json --label fleet.domain=app": [{ address: "t2", state: "live" }] },
        );
        const retrying = sandbox();
        for (const box of [watching, delegating, retrying])
          expect((yield* box.run(["start", "app"])).exit).toBe(0);
        const claim = join(retrying.state, "capacity", "claims", "app-i1.lock");
        mkdirSync(claim, { recursive: true });
        writeFileSync(
          join(claim, "owner.json"),
          JSON.stringify({ pid: process.pid, hostname: hostname(), token: "t" }),
        );
        const refused = yield* Effect.forEach([watching, delegating, retrying], (box) =>
          Effect.map(box.run(["state", "migrate", "--to", "herdr-doc"]), (result) => [
            result.exit,
            result.stdout,
            result.stderr,
            readdirSync(join(box.state, "backlogs")),
          ]),
        );
        expect(refused).toEqual([
          [
            1,
            "",
            "refused: app has a live watcher (t9); stop every watcher and delegate before migrating\n",
            ["app.json"],
          ],
          [
            1,
            "",
            "refused: app has live delegates: fix-a (t2); stop every watcher and delegate before migrating\n",
            ["app.json"],
          ],
          [
            1,
            "",
            `refused: queued launch claims are held: ${claim}; let those retries finish before migrating\n`,
            ["app.json"],
          ],
        ]);
        expect(watching.cores().docs[FAKE_CORE]).toBeUndefined();
      }),
  );

  it.effect("refuses away from the home, whose archive files it cannot move", () =>
    Effect.gen(function* () {
      const box = sandbox({}, {}, "homebase");
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      const result = yield* box.run(["state", "migrate", "--to", "herdr-doc"]);
      expect([result.exit, result.stdout, result.stderr]).toEqual([
        1,
        "",
        "refused: archives stay files on the state home homebase; run coordinate state migrate on that machine\n",
      ]);
    }),
  );

  it.effect("refuses when an ended record changes between the first read and the lock", () =>
    Effect.gen(function* () {
      const box = sandbox();
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      mkdirSync(join(box.state, "ended"), { recursive: true });
      const ended = join(box.state, "ended", "s-1.json");
      const lock = join(box.state, "ended", "s-1.lock");
      writeFileSync(ended, `${JSON.stringify(ENDED, null, 1)}\n`);
      const calls = join(box.state, "bin", "calls.log");
      const listings = () =>
        readFileSync(calls, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("ls")).length;
      const before = listings();
      // A live writer holds the ended record's lock, so the migrate waits on it after its first read.
      mkdirSync(lock);
      writeFileSync(
        join(lock, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          token: randomUUID(),
          hostname: hostname(),
          createdAt: new Date().toISOString(),
        }),
      );
      const interfere = Effect.promise(async () => {
        const deadline = Date.now() + 10_000;
        while (listings() === before && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        writeFileSync(ended, `${JSON.stringify({ ...ENDED, changedByWriter: true }, null, 1)}\n`);
        rmSync(lock, { recursive: true });
      });
      const [result] = yield* Effect.all(
        [box.run(["state", "migrate", "--to", "herdr-doc"]), interfere],
        { concurrency: "unbounded" },
      );
      expect([result.exit, result.stdout, result.stderr]).toEqual([
        1,
        "",
        `refused: ${ended} changed while migrating, so nothing was copied and the source was left in place; migrate again\n`,
      ]);
    }),
  );

  it.effect("refuses when the backlog changes between the first read and the lock", () =>
    Effect.gen(function* () {
      const box = sandbox();
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      const backlog = join(box.state, "backlogs", "app.json");
      const lock = join(box.state, "backlogs", "app.lock");
      const calls = join(box.state, "bin", "calls.log");
      const listings = () =>
        readFileSync(calls, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("ls")).length;
      const before = listings();
      // A live writer holds the backlog lock, so the migrate waits on it after its first read.
      mkdirSync(lock);
      writeFileSync(
        join(lock, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          token: randomUUID(),
          hostname: hostname(),
          createdAt: new Date().toISOString(),
        }),
      );
      const interfere = Effect.promise(async () => {
        const deadline = Date.now() + 10_000;
        while (listings() === before && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        const document = JSON.parse(readFileSync(backlog, "utf8")) as Record<string, unknown>;
        writeFileSync(
          backlog,
          `${JSON.stringify({ ...document, changedByWriter: true }, null, 2)}\n`,
        );
        rmSync(lock, { recursive: true });
      });
      const [result] = yield* Effect.all(
        [box.run(["state", "migrate", "--to", "herdr-doc"]), interfere],
        { concurrency: "unbounded" },
      );
      expect([result.exit, result.stdout, result.stderr]).toEqual([
        1,
        "",
        `refused: ${backlog} changed while migrating, so nothing was copied and the source was left in place; migrate again\n`,
      ]);
      expect({
        files: readdirSync(join(box.state, "backlogs")),
        documents: Object.keys(box.cores().docs[FAKE_CORE] ?? {}),
        changed: JSON.parse(readFileSync(backlog, "utf8")).changedByWriter,
      }).toEqual({ files: ["app.json"], documents: [], changed: true });
    }),
  );

  it.effect("refuses to overwrite a different document already on the target", () =>
    Effect.gen(function* () {
      const box = sandbox();
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      expect((yield* box.run(["state", "migrate", "--to", "herdr-doc"])).exit).toBe(0);
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      expect((yield* box.run(["item", "add", "made after the move", "--domain", "app"])).exit).toBe(
        0,
      );
      const result = yield* box.run(["state", "migrate", "--to", "herdr-doc"]);
      expect([result.exit, result.stdout, result.stderr]).toEqual([
        1,
        "",
        `refused: herdr-doc://${FAKE_CORE}/cs.b.app already holds a different document; nothing was moved, so compare it with backlog app and remove the stale one\n`,
      ]);
      expect(readdirSync(join(box.state, "backlogs"))).toEqual(["app.json"]);
    }),
  );

  it.effect("writes nothing to the home when a later document is refused", () =>
    Effect.gen(function* () {
      const box = sandbox();
      const long = LONG_DOMAIN;
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      expect((yield* box.startOtherDomain(long)).exit).toBe(0);
      const result = yield* box.run(["state", "migrate", "--to", "herdr-doc"]);
      expect([result.exit, result.stdout, result.stderr]).toEqual([
        1,
        "",
        `refused: domain ${long} cannot be stored in the herdr-doc backend: cs.b.${long} is 34 characters, over Herdr's 32-character document name limit\n`,
      ]);
      expect({
        documents: Object.keys(box.cores().docs[FAKE_CORE] ?? {}),
        files: readdirSync(join(box.state, "backlogs")).toSorted(),
      }).toEqual({ documents: [], files: ["app.json", `${long}.json`] });
    }),
  );

  it.effect("skips a document the target already holds, as after an interrupted run", () =>
    Effect.gen(function* () {
      const box = sandbox();
      const { state, run, configFile } = box;
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect((yield* run(["state", "migrate", "--to", "herdr-doc"])).exit).toBe(0);
      const [backup] = readdirSync(state).filter((name) => name.startsWith("files-backup-"));
      writeFileSync(
        join(state, "backlogs", "app.json"),
        readFileSync(join(state, backup ?? "", "backlogs", "app.json")),
      );
      const again = yield* run(["state", "migrate", "--to", "herdr-doc"]);
      expect({ ...again, stdout: stamp(again.stdout) }).toEqual({
        exit: 0,
        stderr: "",
        stdout: [
          `migrated shared state from files to herdr-doc on ${FAKE_CORE}:`,
          `  backlog app: ${state}/backlogs/app.json -> herdr-doc://${FAKE_CORE}/cs.b.app (already there)`,
          "copied 1 document; no queued launch claim is held, and claims are never copied",
          `backup: the source files moved to ${state}/files-backup-<stamp>, read-only`,
          `archives, session state, the wiki lint clock and watcher files stay files in ${state}`,
          `next: set "state_backend": "herdr-doc" in ${configFile} (migrate does not edit the config)`,
          "",
        ].join("\n"),
      });
    }),
  );
});
