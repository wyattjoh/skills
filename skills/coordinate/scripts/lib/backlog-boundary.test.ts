import { afterAll, describe, expect, it } from "@effect/vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  BacklogError,
  boundaryAdd,
  boundaryReplace,
  boundaryRm,
  checkoutAdd,
  checkoutRm,
  focusSet,
  showBacklog,
  policyAdd,
} from "./backlog-doc.ts";
import { cli } from "./cli-fixture.ts";
import { resolveConfig } from "./config.ts";
import {
  cliEnv,
  cliState,
  commitFile,
  eachBackend,
  readState,
  failureIn,
  g,
  gitAndFake,
  initRepo,
  withProc,
  tempDir,
  inEnv,
} from "./fixture.ts";
import { Refused, writeEnded } from "./fleet.ts";
import { start } from "./lifecycle.ts";
import { FAKE_CORE, fakeProc, ok, type RunOutput } from "./proc.ts";
import { domainRepos, domainStatus } from "./status.ts";
import { keys } from "./state-store.ts";
import { report } from "./sweep.ts";

const dirs: string[] = [];
const dir = (made: string = tempDir()) => {
  dirs.push(made);
  return made;
};
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});
const config = (state: string) =>
  resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c");
const NOW = "2026-11-17T10:00:00.000Z";

const started = (prepare: (state: string) => void = () => undefined) =>
  Effect.gen(function* () {
    const state = dir();
    prepare(state);
    const cfg = yield* config(state);
    yield* withProc(
      inEnv(start(cfg, "app"), { HC_TERMINAL_ID: "t9" }),
      fakeProc((argv) => {
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "get")
          return ok(
            JSON.stringify({
              address: "t9",
              state: "live",
              labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
            }),
          );
        if (argv[1] === "run") return ok('{"address":"t-watch","state":"live"}');
        return ok("{}");
      }).layer,
    );
    return { state, cfg, path: join(state, "backlogs", "app.json") };
  });
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const tagged = (error: unknown) =>
  error instanceof Refused || error instanceof BacklogError
    ? { tag: error.constructor.name, message: error.message }
    : { tag: "none", message: String(error) };
const add = (cfg: Effect.Success<ReturnType<typeof config>>, path: string, adjacent = false) =>
  withProc(boundaryAdd(cfg, "app", { path, adjacent, json: false, outsideTerminal: false }));

describe("backlog boundary", () => {
  it.effect("adds owned and adjacent paths to separate lists, resolved and deduplicated", () =>
    Effect.gen(function* () {
      const { cfg, path, state } = yield* started();
      const owned = dir();
      const adjacent = dir();
      expect(yield* add(cfg, `${owned}/`)).toEqual([`owned: added ${owned}`]);
      expect(yield* add(cfg, owned)).toEqual([`owned: ${owned} is already listed`]);
      expect(yield* add(cfg, adjacent, true)).toEqual([`adjacent: added ${adjacent}`]);
      expect(
        JSON.parse(
          (yield* withProc(
            boundaryAdd(cfg, "app", {
              path: join(state, ".."),
              adjacent: true,
              json: true,
              outsideTerminal: false,
            }),
          )).join("\n"),
        ),
      ).toEqual({ owned: [owned], adjacent: [adjacent, join(state, "..")] });
      expect(read(path).boundary).toEqual({
        owned: [owned],
        adjacent: [adjacent, join(state, "..")],
      });
    }),
  );

  it.effect("expands ~ to the home directory", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      expect(yield* add(cfg, "~")).toEqual([`owned: added ${homedir()}`]);
      expect(read(path).boundary.owned).toEqual([homedir()]);
    }),
  );

  it.effect.each<[string, (root: string) => string, (root: string) => string]>([
    [
      "a missing path",
      (root: string) => join(root, "nope"),
      (root: string) => `${join(root, "nope")} does not exist`,
    ],
    ["an empty path", () => "", () => "path is empty"],
    ["a two-line path", (root: string) => `${root}\nx`, () => "path must be one line"],
  ])("refuses %s and leaves the file unchanged", ([_name, given, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const root = dir();
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(
        boundaryAdd(cfg, "app", {
          path: given(root),
          adjacent: false,
          json: false,
          outsideTerminal: false,
        }),
      );
      expect(tagged(error)).toEqual({ tag: "Refused", message: message(root) });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("refuses a path already in the other list", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const repo = dir();
      yield* add(cfg, repo, true);
      const error = yield* failureIn(
        boundaryAdd(cfg, "app", {
          path: repo,
          adjacent: false,
          json: false,
          outsideTerminal: false,
        }),
      );
      expect(tagged(error)).toEqual({
        tag: "Refused",
        message: `${repo} is already adjacent; remove it first: coordinate backlog boundary rm ${repo} --adjacent`,
      });
      expect(read(path).boundary).toEqual({ owned: [], adjacent: [repo] });
    }),
  );

  it.effect("removes a path from its list, even when the folder no longer exists", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const keep = dir();
      const gone = dir();
      yield* add(cfg, keep);
      yield* add(cfg, gone);
      rmSync(gone, { recursive: true });
      expect(
        yield* withProc(
          boundaryRm(cfg, "app", {
            path: `${gone}/`,
            adjacent: false,
            json: false,
            outsideTerminal: false,
          }),
        ),
      ).toEqual([`owned: removed ${gone}`]);
      expect(read(path).boundary).toEqual({ owned: [keep], adjacent: [] });
    }),
  );

  it.effect("refuses to remove a path that is not in the named list", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      const repo = dir();
      yield* add(cfg, repo);
      const error = yield* failureIn(
        boundaryRm(cfg, "app", {
          path: repo,
          adjacent: true,
          json: false,
          outsideTerminal: false,
        }),
      );
      expect(tagged(error)).toEqual({
        tag: "Refused",
        message: `${repo} is not in the adjacent Boundary`,
      });
    }),
  );
});

describe("backlog policy add", () => {
  it.effect("records the text verbatim with a stable id and date", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      expect(
        yield* withProc(
          policyAdd(cfg, "app", {
            text: "  merge doc PRs, no need to ask ",
            at: undefined,
            wiki: undefined,
            json: false,
            now: NOW,
          }),
        ),
      ).toEqual(["added policy p1:   merge doc PRs, no need to ask "]);
      const printed = yield* withProc(
        policyAdd(cfg, "app", {
          text: "rebase freely",
          at: "2026-10-01",
          wiki: undefined,
          json: true,
          now: NOW,
        }),
      );
      expect(JSON.parse(printed.join("\n"))).toEqual({
        id: "p2",
        text: "rebase freely",
        at: "2026-10-01",
      });
      expect(read(path).policies).toEqual([
        { id: "p1", text: "  merge doc PRs, no need to ask ", at: "2026-11-17" },
        { id: "p2", text: "rebase freely", at: "2026-10-01" },
      ]);
    }),
  );

  it.effect.each([
    ["   ", undefined, "text is empty"],
    ["two\nlines", undefined, "text must be one line"],
    ["ok", "17 Nov", "--at must be YYYY-MM-DD"],
  ])("refuses %j (at %j)", ([text, at, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(
        policyAdd(cfg, "app", { text, at, wiki: undefined, json: false, now: NOW }),
      );
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );
});

// `hc machine ls --json` as this core sees it: fake-remote connected, nigelsheldon offline.
const machines = () =>
  fakeProc((argv) =>
    argv[0] === "hc" && argv[1] === "machine" && argv[2] === "ls"
      ? ok(
          JSON.stringify({
            machines: [
              { name: "fake-remote", state: "connected" },
              { name: "nigelsheldon", state: "disconnected" },
            ],
          }),
        )
      : ok("{}"),
  ).layer;
const addCheckout = (
  cfg: Effect.Success<ReturnType<typeof config>>,
  path: string,
  machine: string,
  checkout: string,
  options: { json: boolean; outsideTerminal: boolean } = { json: false, outsideTerminal: false },
) => withProc(checkoutAdd(cfg, "app", { path, machine, checkout, ...options }), machines());

describe("backlog boundary checkouts", () => {
  it.effect("records, shows and removes a checkout per machine on an owned path", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const owned = dir();
      yield* add(cfg, owned);
      expect(yield* addCheckout(cfg, owned, "fake-remote", "/home/me/code/app/")).toEqual([
        `owned: added checkout of ${owned} on fake-remote: /home/me/code/app`,
      ]);
      expect(
        JSON.parse(
          (yield* addCheckout(cfg, owned, "nigelsheldon", "/Users/me/app", {
            json: true,
            outsideTerminal: false,
          })).join("\n"),
        ),
      ).toEqual({
        owned: [owned],
        adjacent: [],
        checkouts: {
          [owned]: { "fake-remote": "/home/me/code/app", nigelsheldon: "/Users/me/app" },
        },
      });
      expect(yield* addCheckout(cfg, owned, "fake-remote", "/home/me/code/app")).toEqual([
        `owned: checkout of ${owned} on fake-remote is already listed`,
      ]);
      expect(
        JSON.parse((yield* withProc(showBacklog(cfg, "app", true))).join("\n")).boundary,
      ).toEqual({
        owned: [owned],
        adjacent: [],
        checkouts: {
          [owned]: { "fake-remote": "/home/me/code/app", nigelsheldon: "/Users/me/app" },
        },
      });
      expect(
        (yield* withProc(showBacklog(cfg, "app", false)))[0]?.split("\n").slice(2, 10),
      ).toEqual([
        "## Boundary",
        "",
        `- Owned: ${owned}`,
        `  - ${owned} on fake-remote: /home/me/code/app`,
        `  - ${owned} on nigelsheldon: /Users/me/app`,
        "- Adjacent: (none)",
        "",
        "## Policies",
      ]);
      expect(
        yield* withProc(
          checkoutRm(cfg, "app", { path: owned, machine: "fake-remote", json: false }),
        ),
      ).toEqual([`owned: removed checkout of ${owned} on fake-remote`]);
      expect(read(path).boundary).toEqual({
        owned: [owned],
        adjacent: [],
        checkouts: { [owned]: { nigelsheldon: "/Users/me/app" } },
      });
      expect(
        yield* withProc(
          checkoutRm(cfg, "app", { path: owned, machine: "nigelsheldon", json: false }),
        ),
      ).toEqual([`owned: removed checkout of ${owned} on nigelsheldon`]);
      expect(read(path).boundary).toEqual({ owned: [owned], adjacent: [] });
    }),
  );

  it.effect(
    "replaces a path in place with its checkouts, and records the panel's replace and remove",
    () =>
      Effect.gen(function* () {
        const { cfg, path } = yield* started();
        const [first, second, next] = [dir(), dir(), dir()];
        yield* add(cfg, first);
        yield* add(cfg, second);
        yield* addCheckout(cfg, first, "fake-remote", "/srv/app");
        expect(
          yield* withProc(
            boundaryReplace(cfg, "app", {
              from: first,
              to: next,
              adjacent: false,
              json: false,
              editedAt: NOW,
            }),
          ),
        ).toEqual([`owned: replaced ${first} with ${next}`]);
        yield* withProc(
          boundaryRm(cfg, "app", {
            path: second,
            adjacent: false,
            json: false,
            outsideTerminal: true,
            editedAt: NOW,
          }),
        );
        const doc = read(path);
        expect([doc.boundary, doc.edits]).toEqual([
          { owned: [next], adjacent: [], checkouts: { [next]: { "fake-remote": "/srv/app" } } },
          [
            { id: "c1", record: "boundary", field: "owned", old: first, new: next, at: NOW },
            { id: "c2", record: "boundary", field: "owned", old: second, new: null, at: NOW },
          ],
        ]);
        expect(
          tagged(
            yield* failureIn(
              boundaryReplace(cfg, "app", {
                from: next,
                to: join(next, "missing"),
                adjacent: false,
                json: false,
                editedAt: NOW,
              }),
            ),
          ),
        ).toEqual({ tag: "Refused", message: `${join(next, "missing")} does not exist` });
      }),
  );

  it.effect("drops a path's checkouts when the path leaves the owned Boundary", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const owned = dir();
      yield* add(cfg, owned);
      yield* addCheckout(cfg, owned, "fake-remote", "/srv/app");
      yield* withProc(
        boundaryRm(cfg, "app", {
          path: owned,
          adjacent: false,
          json: false,
          outsideTerminal: false,
        }),
      );
      expect(read(path).boundary).toEqual({ owned: [], adjacent: [] });
    }),
  );

  it.effect.each([
    [
      "an unknown machine",
      "mars",
      "/srv/app",
      "unknown Herdr machine mars; known machines: fake-remote, nigelsheldon",
    ],
    [
      "the local key",
      "local",
      "/srv/app",
      `local is this machine (${FAKE_CORE}); its checkout is the owned path itself`,
    ],
    [
      "this core's name",
      FAKE_CORE,
      "/srv/app",
      `${FAKE_CORE} is this machine (${FAKE_CORE}); its checkout is the owned path itself`,
    ],
    [
      "a malformed machine name",
      "a b",
      "/srv/app",
      "machine name a b must be letters, digits, . _ or -",
    ],
    ["a relative checkout", "fake-remote", "srv/app", "srv/app is not an absolute path"],
    ["a two-line checkout", "fake-remote", "/srv\napp", "checkout path must be one line"],
  ])("refuses %s and leaves the file unchanged", ([_name, machine, checkout, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const owned = dir();
      yield* add(cfg, owned);
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(
        checkoutAdd(cfg, "app", {
          path: owned,
          machine,
          checkout,
          json: false,
          outsideTerminal: false,
        }),
        machines(),
      );
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("refuses a path outside the owned list, a second checkout and a missing entry", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      const owned = dir();
      const adjacent = dir();
      yield* add(cfg, owned);
      yield* add(cfg, adjacent, true);
      const refusal = (effect: Parameters<typeof failureIn>[0]) =>
        Effect.gen(function* () {
          return tagged(yield* failureIn(effect, machines()));
        });
      expect(
        yield* refusal(
          checkoutAdd(cfg, "app", {
            path: adjacent,
            machine: "fake-remote",
            checkout: "/srv/app",
            json: false,
            outsideTerminal: false,
          }),
        ),
      ).toEqual({
        tag: "Refused",
        message: `${adjacent} is not in the owned Boundary; checkouts are recorded only on owned paths`,
      });
      yield* addCheckout(cfg, owned, "fake-remote", "/srv/app");
      expect(
        yield* refusal(
          checkoutAdd(cfg, "app", {
            path: owned,
            machine: "fake-remote",
            checkout: "/srv/other",
            json: false,
            outsideTerminal: false,
          }),
        ),
      ).toEqual({
        tag: "Refused",
        message: `${owned} already has a checkout on fake-remote at /srv/app; remove it first: coordinate backlog boundary rm ${owned} --machine fake-remote`,
      });
      expect(
        yield* refusal(
          checkoutAdd(cfg, "app", {
            path: owned,
            machine: "fake-remote",
            checkout: "/srv/app",
            json: false,
            outsideTerminal: true,
          }),
        ),
      ).toEqual({
        tag: "Refused",
        message: `checkout of ${owned} on fake-remote is already listed`,
      });
      expect(
        yield* refusal(
          checkoutRm(cfg, "app", { path: owned, machine: "nigelsheldon", json: false }),
        ),
      ).toEqual({ tag: "Refused", message: `${owned} has no checkout on nigelsheldon` });
    }),
  );
});

describe("backlog focus", () => {
  it.effect("sets, replaces and clears the focus line", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      expect(
        yield* withProc(focusSet(cfg, "app", { focus: " ship login v2 ", json: false })),
      ).toEqual(["focus: ship login v2"]);
      expect(
        JSON.parse(
          (yield* withProc(focusSet(cfg, "app", { focus: "docs week", json: true }))).join("\n"),
        ),
      ).toEqual({ focus: "docs week" });
      expect(read(path).focus).toBe("docs week");
      expect(yield* withProc(focusSet(cfg, "app", { focus: null, json: false }))).toEqual([
        "focus cleared",
      ]);
      expect(read(path).focus).toBe(null);
    }),
  );

  it.effect.each([
    ["  ", "focus is empty; pass --clear to clear it"],
    ["a\nb", "focus must be one line"],
  ])("refuses %j", ([focus, message]) =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      expect(tagged(yield* failureIn(focusSet(cfg, "app", { focus, json: false })))).toEqual({
        tag: "Refused",
        message,
      });
    }),
  );
});

describe("backlog show", () => {
  it.effect("renders focus, Boundary and Policies", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      const owned = dir();
      const adjacent = dir();
      yield* add(cfg, owned);
      yield* add(cfg, adjacent, true);
      yield* withProc(
        policyAdd(cfg, "app", {
          text: "merge doc PRs",
          at: undefined,
          wiki: undefined,
          json: false,
          now: NOW,
        }),
      );
      yield* withProc(focusSet(cfg, "app", { focus: "ship login v2", json: false }));
      expect(yield* withProc(showBacklog(cfg, "app", false))).toEqual([
        [
          "# app backlog",
          "",
          "Focus: ship login v2",
          "",
          "## Boundary",
          "",
          `- Owned: ${owned}`,
          `- Adjacent: ${adjacent}`,
          "",
          "## Policies",
          "",
          "- p1 2026-11-17: merge doc PRs",
          "",
          "## Open",
          "",
          "(none)",
          "",
          "## Findings",
          "",
          "(none)",
          "",
          "## Done",
        ].join("\n"),
      ]);
    }),
  );
});

/**
 * A repo whose worktree x is squash-merged into main, so sweep judges it SAFE.
 */
const landedRepo = (): { repo: string; wt: string } => {
  const repo = dir(initRepo());
  commitFile(repo, ".gitignore", ".devenv/\n.scratch/\n");
  const wt = join(repo, ".claude", "worktrees", "x");
  g(repo, "worktree", "add", "-q", wt, "-b", "x");
  commitFile(wt, "feature.txt", "feature\n");
  commitFile(repo, "other.txt", "o\n");
  g(repo, "merge", "-q", "--squash", "x");
  g(repo, "commit", "-q", "-m", "squash x");
  return { repo, wt };
};

const ownedSetup = () =>
  Effect.gen(function* () {
    const { cfg, state } = yield* started();
    const owned = landedRepo();
    const adjacent = landedRepo();
    yield* add(cfg, owned.repo);
    yield* add(cfg, adjacent.repo, true);
    // An owned folder inside an adjacent repo must not make that repo the domain's.
    mkdirSync(join(adjacent.repo, "docs"));
    yield* add(cfg, join(adjacent.repo, "docs"));
    const delegateCwd = join(adjacent.repo, ".claude", "worktrees", "live");
    g(adjacent.repo, "worktree", "add", "-q", delegateCwd, "-b", "live");
    yield* withProc(
      writeEnded(state, {
        name: "old",
        domain: "app",
        session: "0b9c2a51-0000-4000-8000-000000000001",
        cwd: adjacent.wt,
        repo: adjacent.repo,
        branch: "x",
        ended_at: NOW,
      }),
    );
    const answer = (argv: readonly string[]): RunOutput => {
      const terminal = {
        address: "t2",
        name: "fix-a",
        agent: "pi",
        status: "idle",
        state: "live",
        cwd: delegateCwd,
      };
      if (argv[0] === "hc" && argv[1] === "ls")
        return ok(
          JSON.stringify({ terminals: argv.includes("fleet.role=coordinator") ? [] : [terminal] }),
        );
      if (argv[0] === "hc" && argv[1] === "get")
        return ok(
          JSON.stringify({
            address: terminal.address,
            name: terminal.name,
            state: "live",
            labels: { "fleet.domain": "app" },
            cwd: delegateCwd,
          }),
        );
      if (argv[0] === "lsof") return ok("p1\ncbash\nn/\n");
      if (argv[0] === "herdr-app") return ok('{"spaces":[]}');
      return ok("");
    };
    return { cfg, owned, adjacent, delegateCwd, layer: () => gitAndFake(answer).layer };
  });

describe("owned-only domain repos", () => {
  it.effect("derives the domain's repos from boundary.owned alone", () =>
    Effect.gen(function* () {
      const { cfg, owned, layer } = yield* ownedSetup();
      expect(yield* withProc(domainRepos(cfg, "app"), layer())).toEqual([owned.repo]);
    }),
  );

  it.effect("gives sweep SAFE rows in the owned repo and none in the adjacent one", () =>
    Effect.gen(function* () {
      const { cfg, owned, adjacent, layer } = yield* ownedSetup();
      const repos = yield* withProc(domainRepos(cfg, "app"), layer());
      const rows = yield* withProc(
        report(cfg, repos, { bases: [], keep: [], sizes: false, nowMs: Date.parse(NOW) }),
        layer(),
      );
      expect(
        rows
          .filter((row) => row.text.startsWith("worktree "))
          .map((row) => [row.verdict, row.path]),
      ).toEqual([["SAFE", owned.wt]]);
      expect(rows.filter((row) => (row.path ?? "").startsWith(adjacent.repo))).toEqual([]);
    }),
  );

  it.effect("polls PRs only in owned repos and marks delegates elsewhere as outside Boundary", () =>
    Effect.gen(function* () {
      const { cfg, owned, adjacent, layer } = yield* ownedSetup();
      expect(yield* withProc(domainStatus(cfg, "app", false, Date.parse(NOW)), layer())).toEqual([
        "app: 1 live delegates, 1 ended",
        `  fix-a t2 no status ? · live · repo ${adjacent.repo} is outside the owned Boundary · next: ?`,
        `  old ended 2026-11-17 · x · repo ${adjacent.repo} is outside the owned Boundary · resume: coordinate resume old`,
        `repo ${owned.repo}: could not read PRs: no remote`,
      ]);
    }),
  );
});

describe("remote ended records", () => {
  it.effect("maps a remote record's repo through the Boundary's checkout on its machine", () =>
    Effect.gen(function* () {
      const { cfg, state } = yield* started();
      const owned = landedRepo();
      yield* add(cfg, owned.repo);
      yield* addCheckout(cfg, owned.repo, "fake-remote", "/home/w/code/app/");
      const remote = (name: string, repo: string) =>
        withProc(
          writeEnded(state, {
            name,
            domain: "app",
            session: `0b9c2a51-0000-4000-8000-00000000000${name === "far" ? 2 : 3}`,
            cwd: join(repo, ".claude", "worktrees", name),
            repo,
            branch: name,
            machine: "fake-remote",
            ended_at: NOW,
          }),
        );
      yield* remote("far", "/home/w/code/app");
      yield* remote("stray", "/home/w/code/other");
      const layer = gitAndFake((argv) =>
        argv[0] === "hc" && argv[1] === "ls" ? ok('{"terminals":[]}') : ok("{}"),
      ).layer;
      expect(yield* withProc(domainStatus(cfg, "app", false, Date.parse(NOW)), layer)).toEqual([
        "app: 0 live delegates, 2 ended",
        "  far [fake-remote] ended 2026-11-17 · far · PR discovery unavailable: no remote · resume: coordinate resume far",
        "  stray [fake-remote] ended 2026-11-17 · stray · repo /home/w/code/other is outside the owned Boundary · resume: coordinate resume stray",
        `repo ${owned.repo}: could not read PRs: no remote`,
      ]);
    }),
  );
});

eachBackend("coordinate CLI", () => {
  it.effect("wires policy, Boundary and focus, refusing focus with neither text nor --clear", () =>
    Effect.gen(function* () {
      const { state } = yield* started((made) => cliState(made));
      const backlog = () => readState(state, keys.backlog("app"));
      const env = cliEnv(state, { "fleet.role": "coordinator", "fleet.domain": "app" });
      const run = (...args: string[]) =>
        Effect.map(cli([...args, "--domain", "app"], env), (done) => [
          done.exit,
          done.stdout + done.stderr,
        ]);
      expect(yield* run("backlog", "boundary", "add", state, "--adjacent")).toEqual([
        0,
        `adjacent: added ${state}\n`,
      ]);
      expect(yield* run("backlog", "policy", "add", "ship it", "--at", "2026-11-01")).toEqual([
        0,
        "added policy p1: ship it\n",
      ]);
      expect(yield* run("backlog", "focus", "login v2")).toEqual([0, "focus: login v2\n"]);
      expect(yield* run("backlog", "focus")).toEqual([
        1,
        "refused: pass exactly one of --md, <text> or --clear\n",
      ]);
      expect(yield* run("backlog", "boundary", "rm", state)).toEqual([
        1,
        `refused: ${state} is not in the owned Boundary\n`,
      ]);
      expect(yield* run("backlog", "boundary", "rm", state, "--adjacent")).toEqual([
        0,
        `adjacent: removed ${state}\n`,
      ]);
      expect(yield* run("backlog", "boundary", "add", state)).toEqual([
        0,
        `owned: added ${state}\n`,
      ]);
      expect(yield* run("backlog", "boundary", "add", state, "--machine", "fake-remote")).toEqual([
        1,
        "refused: pass --machine and --checkout together\n",
      ]);
      expect(
        yield* run(
          "backlog",
          "boundary",
          "add",
          state,
          "--machine",
          "fake-remote",
          "--checkout",
          "/srv/app",
          "--adjacent",
        ),
      ).toEqual([1, "refused: checkouts are recorded only on owned paths; drop --adjacent\n"]);
      expect(
        yield* run(
          "backlog",
          "boundary",
          "add",
          state,
          "--machine",
          "mars",
          "--checkout",
          "/srv/app",
        ),
      ).toEqual([1, "refused: unknown Herdr machine mars; known machines: fake-remote\n"]);
      expect(
        yield* run(
          "backlog",
          "boundary",
          "add",
          state,
          "--machine",
          "fake-remote",
          "--checkout",
          "/srv/app",
        ),
      ).toEqual([0, `owned: added checkout of ${state} on fake-remote: /srv/app\n`]);
      expect(backlog().boundary).toEqual({
        owned: [state],
        adjacent: [],
        checkouts: { [state]: { "fake-remote": "/srv/app" } },
      });
      expect(yield* run("backlog", "boundary", "rm", state, "--machine", "fake-remote")).toEqual([
        0,
        `owned: removed checkout of ${state} on fake-remote\n`,
      ]);
      expect(yield* run("backlog", "boundary", "rm", state)).toEqual([
        0,
        `owned: removed ${state}\n`,
      ]);
      expect(yield* run("backlog", "boundary", "add", state, "--adjacent")).toEqual([
        0,
        `adjacent: added ${state}\n`,
      ]);
      expect(backlog()).toEqual({
        ...backlog(),
        focus: "login v2",
        boundary: { owned: [], adjacent: [state] },
        policies: [{ id: "p1", text: "ship it", at: "2026-11-01" }],
      });
    }),
  );
});

describe("status without a readable document", () => {
  it.effect("still reports delegates and says why no repos were polled", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      writeFileSync(path, '{"schemaVersion":2}');
      const lines = yield* withProc(
        domainStatus(cfg, "app", false, Date.parse(NOW)),
        fakeProc((argv) => ok(argv[1] === "ls" ? '{"terminals":[]}' : "{}")).layer,
      );
      expect(lines).toEqual([
        "app: 0 live delegates, 0 ended",
        `no repos polled: could not read the backlog: ${path} is invalid: schemaVersion must be 1; domain must be a non-empty string; focus must be a string or null; legacy must be a string or null; boundary must be an object; policies must be a list; nextId must be a positive integer; nextPolicyId must be a positive integer; items must be a list; findings must be a list`,
      ]);
    }),
  );
});

describe("domain repos without a document", () => {
  it.effect("refuses a domain that was never started", () =>
    Effect.gen(function* () {
      const state = dir();
      mkdirSync(join(state, "md"), { recursive: true });
      writeFileSync(join(state, "md", "app-backlog.md"), "## Boundary\n- Owns: /srv/app\n");
      const error = yield* failureIn(domainRepos(yield* config(state), "app"));
      expect(tagged(error)).toEqual({
        tag: "Refused",
        message: `no backlog for app at ${join(state, "backlogs", "app.json")}; run coordinate start app`,
      });
    }),
  );
});
