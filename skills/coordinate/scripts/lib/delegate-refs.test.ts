import { afterAll, afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BacklogError, itemAdd, itemClose } from "./backlog-doc.ts";
import { resolveConfig, type Config } from "./config.ts";
import {
  commitFile,
  g,
  gitAndFake,
  initRepo,
  tempDir,
  withProc,
  failureIn,
  inEnv,
} from "./fixture.ts";
import { writeEnded } from "./fleet.ts";
import {
  delegate as startDelegate,
  type DelegateOptions,
  resumeDelegate,
  start,
} from "./lifecycle.ts";
import { Effect, Layer } from "effect";
import {
  coreStatus,
  FAKE_CORE,
  fakeProc,
  isCoreNameRead,
  ok,
  Proc,
  realProc,
  type RunOutput,
} from "./proc.ts";
import { domainStatus } from "./status.ts";

const dirs: string[] = [];
const dir = () => {
  const made = tempDir();
  dirs.push(made);
  return made;
};
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});
const NOW = "2026-11-17T10:00:00.000Z";
const config = (state: string) =>
  resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

const messageOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

const tagOf = (error: unknown): [string, string] =>
  typeof error === "object" && error !== null
    ? [error.constructor.name, messageOf(error)]
    : ["none", String(error)];

const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };
const DELEGATE = { "fleet.domain": "app", "fleet.session": "s-parent" };

/**
 * Answers for hc and herdr-app: the caller t1 with the given labels, and a launched t7 that works.
 */
const herdrAnswers =
  (callerLabels: Record<string, string>) =>
  (argv: readonly string[]): RunOutput => {
    if (argv[0] === "hc") {
      if (argv[1] === "ls") return ok('{"terminals":[]}');
      if (argv[1] === "label") return ok("{}");
      if (argv[1] === "run") return ok('{"address":"t7"}');
      if (argv[1] === "get" && argv[2] === "t1")
        return ok(JSON.stringify({ address: "t1", state: "live", labels: callerLabels }));
      if (argv[1] === "get" && argv[2] === "t7")
        return ok(
          JSON.stringify({
            address: "t7",
            name: "fix-a",
            state: "live",
            status: { state: "working" },
          }),
        );
    }
    if (argv[0] === "herdr-app" && argv[2] === "tab.rename") return ok("{}");
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  };

const started = () =>
  Effect.gen(function* () {
    const state = dir();
    const cfg = yield* config(state);
    yield* withProc(
      inEnv(start(cfg, "app"), { HC_TERMINAL_ID: "t1" }),
      fakeProc(herdrAnswers(COORDINATOR)).layer,
    );
    yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
    return { state, cfg, path: join(state, "backlogs", "app.json") };
  });

const delegate = (settings: Config, options: DelegateOptions) =>
  startDelegate(settings, options, () => 0);

const options = (fields: Partial<DelegateOptions>): DelegateOptions => ({
  name: "fix-a",
  task: "fix a",
  repo: undefined,
  cwd: undefined,
  base: undefined,
  harness: "pi",
  model: undefined,
  role: "implementer",
  effort: undefined,
  message: { kind: "skill", skill: "implement", args: ".scratch/spec.md" },
  space: false,
  domain: undefined,
  item: undefined,
  overBudget: false,
  queueIfFull: false,
  retryQueued: false,
  machine: undefined,
  ...fields,
});

const sessionOfRun = (calls: readonly (readonly string[])[]): string =>
  calls
    .find((argv) => argv[1] === "run")
    ?.find((arg) => arg.startsWith("fleet.session="))
    ?.slice("fleet.session=".length) ?? "";

let originalTerminal: string | undefined;
beforeEach(() => {
  originalTerminal = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "t1";
});
afterEach(() => {
  if (originalTerminal === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = originalTerminal;
});

describe("delegate --seed-commit", () => {
  it.effect("resolves and deduplicates local commits without remote transport", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      const repo = initRepo();
      dirs.push(repo);
      const sha = g(repo, "rev-parse", "HEAD");
      const fake = gitAndFake(herdrAnswers(COORDINATOR));
      const lines = yield* withProc(
        delegate(cfg, options({ repo, item: "i1", seedCommits: ["HEAD", sha] })),
        fake.layer,
      );
      expect(lines).toContain(`seed commits (use these OIDs in the brief): ${sha}`);
      expect(fake.calls.filter((argv) => argv[1] === "exec")).toEqual([]);
    }),
  );

  it.effect.each(["missing-commit", "--help", "HEAD^{tree}"])(
    "refuses invalid revision %s before making a worktree",
    (revision) =>
      Effect.gen(function* () {
        const { cfg } = yield* started();
        const repo = initRepo();
        dirs.push(repo);
        const fake = gitAndFake(herdrAnswers(COORDINATOR));
        const error = yield* failureIn(
          delegate(cfg, options({ repo, item: "i1", seedCommits: [revision] })),
          fake.layer,
        );
        expect(messageOf(error)).toContain("--seed-commit");
        expect(existsSync(join(repo, ".claude", "worktrees", "fix-a"))).toBe(false);
        expect(fake.calls.filter((argv) => argv[1] === "exec" || argv[1] === "run")).toEqual([]);
      }),
  );
});

describe("delegate --item", () => {
  it.effect("refuses a coordinator delegate without --item before creating a worktree", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      const repo = initRepo();
      dirs.push(repo);
      const fake = gitAndFake(herdrAnswers(COORDINATOR));
      const error = yield* failureIn(delegate(cfg, options({ repo })), fake.layer);
      expect(messageOf(error)).toBe(
        "a coordinator files every delegate under an item: pass --item <id> (coordinate item add prints one), or --retro <subject> for a retro",
      );
      expect(existsSync(join(repo, ".claude", "worktrees", "fix-a"))).toBe(false);
      expect(g(repo, "branch", "--format=%(refname:short)")).toBe("main");
      expect(fake.calls.filter((argv) => argv[1] === "run").length).toBe(0);
    }),
  );

  it.effect.each([
    ["i9", "no item i9 in app"],
    ["i1", "i1 is already done; a delegate needs an open item"],
  ])("refuses --item %s before creating a worktree", ([item, message]) =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      yield* withProc(
        itemClose(cfg, "app", {
          id: "i1",
          outcome: "shipped",
          dismissed: false,
          json: false,
          now: NOW,
        }),
      );
      const repo = initRepo();
      dirs.push(repo);
      const fake = gitAndFake(herdrAnswers(COORDINATOR));
      const error = yield* failureIn(delegate(cfg, options({ repo, item })), fake.layer);
      expect(messageOf(error)).toBe(message);
      expect(existsSync(join(repo, ".claude", "worktrees", "fix-a"))).toBe(false);
    }),
  );

  it.effect("records the delegate ref on the item and sets it to delegated", () =>
    Effect.gen(function* () {
      const { state, cfg, path } = yield* started();
      const repo = initRepo();
      dirs.push(repo);
      const brief = join(state, "brief.md");
      writeFileSync(brief, "# brief\n");
      const fake = gitAndFake(herdrAnswers(COORDINATOR));
      const lines = yield* withProc(
        delegate(cfg, options({ repo, item: "i1", message: { kind: "brief", path: brief } })),
        fake.layer,
      );
      const worktree = join(repo, ".claude", "worktrees", "fix-a");
      const session = sessionOfRun(fake.calls);
      expect(session.length).toBe(36);
      expect(lines.slice(-2)).toEqual(["started fix-a (t7)", "filed fix-a under i1 [delegated]"]);
      const item = read(path).items[0];
      expect(item.status).toBe("delegated");
      expect(item.delegates).toEqual([
        {
          name: "fix-a",
          session,
          branch: "fix-a",
          worktree,
          brief: join(worktree, ".scratch", "BRIEF.md"),
          report: join(worktree, ".scratch", "REPORT.md"),
        },
      ]);
    }),
  );

  it.effect("records a --cwd skill delegate with no branch, brief or report", () =>
    Effect.gen(function* () {
      const { state, cfg, path } = yield* started();
      const fake = fakeProc(herdrAnswers(COORDINATOR));
      yield* withProc(delegate(cfg, options({ cwd: state, item: "i1" })), fake.layer);
      expect(read(path).items[0].delegates).toEqual([
        {
          name: "fix-a",
          session: sessionOfRun(fake.calls.map((call) => call.argv)),
          branch: null,
          worktree: state,
          brief: "",
          report: "",
        },
      ]);
    }),
  );

  it.effect("preserves a different existing --cwd brief before copying the new brief", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* started();
      const scratch = join(state, ".scratch", "fix-a");
      mkdirSync(scratch, { recursive: true });
      const existing = join(scratch, "BRIEF.md");
      const incoming = join(state, "incoming-brief.md");
      writeFileSync(existing, "# existing\n");
      writeFileSync(incoming, "# incoming\n");
      const fake = fakeProc(herdrAnswers(COORDINATOR));
      const lines = yield* withProc(
        delegate(
          cfg,
          options({ cwd: state, item: "i1", message: { kind: "brief", path: incoming } }),
        ),
        fake.layer,
      );
      const prefix = "preserved existing brief at ";
      const preservedLine = lines.find((line) => line.startsWith(prefix)) ?? "";
      expect(preservedLine.startsWith(prefix)).toBe(true);
      const preserved = preservedLine.slice(prefix.length);
      expect(preserved.startsWith(join(scratch, "BRIEF."))).toBe(true);
      expect(readFileSync(preserved, "utf8")).toBe("# existing\n");
      expect(readFileSync(existing, "utf8")).toBe("# incoming\n");
    }),
  );

  it.effect("gives two --cwd delegates in one folder their own brief and report", () =>
    Effect.gen(function* () {
      const { state, cfg, path } = yield* started();
      const work = join(state, "work");
      mkdirSync(work);
      const briefs = { "fix-a": join(state, "brief-a.md"), "fix-b": join(state, "brief-b.md") };
      writeFileSync(briefs["fix-a"], "# brief a\n");
      writeFileSync(briefs["fix-b"], "# brief b\n");
      const runs: string[][] = [];
      for (const name of ["fix-a", "fix-b"] as const) {
        const fake = fakeProc(herdrAnswers(COORDINATOR));
        const lines = yield* withProc(
          delegate(
            cfg,
            options({
              name,
              cwd: work,
              item: "i1",
              message: { kind: "brief", path: briefs[name] },
            }),
          ),
          fake.layer,
        );
        expect(lines.filter((line) => line.startsWith("preserved"))).toEqual([]);
        runs.push(fake.calls.find((call) => call.argv[1] === "run")?.argv ?? []);
      }
      const scratch = (name: string, file: string) => join(work, ".scratch", name, file);
      expect(readFileSync(scratch("fix-a", "BRIEF.md"), "utf8")).toBe("# brief a\n");
      expect(readFileSync(scratch("fix-b", "BRIEF.md"), "utf8")).toBe("# brief b\n");
      expect(runs.map((argv) => argv.at(-1))).toEqual([
        `Read ${scratch("fix-a", "BRIEF.md")} and do what it says.`,
        `Read ${scratch("fix-b", "BRIEF.md")} and do what it says.`,
      ]);
      expect(
        read(path).items[0].delegates.map(
          (ref: { name: string; brief: string; report: string }) => [
            ref.name,
            ref.brief,
            ref.report,
          ],
        ),
      ).toEqual([
        ["fix-a", scratch("fix-a", "BRIEF.md"), scratch("fix-a", "REPORT.md")],
        ["fix-b", scratch("fix-b", "BRIEF.md"), scratch("fix-b", "REPORT.md")],
      ]);
    }),
  );

  it.effect("does not move an existing --cwd brief with identical content", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* started();
      const scratch = join(state, ".scratch", "fix-a");
      mkdirSync(scratch, { recursive: true });
      const existing = join(scratch, "BRIEF.md");
      const incoming = join(state, "incoming-brief.md");
      writeFileSync(existing, "# same\n");
      writeFileSync(incoming, "# same\n");
      const fake = fakeProc(herdrAnswers(COORDINATOR));
      yield* withProc(
        delegate(
          cfg,
          options({ cwd: state, item: "i1", message: { kind: "brief", path: incoming } }),
        ),
        fake.layer,
      );
      expect(readdirSync(scratch)).toEqual(["BRIEF.md"]);
      expect(readFileSync(existing, "utf8")).toBe("# same\n");
    }),
  );

  it.effect("refuses --item when a delegate starts a child", () =>
    Effect.gen(function* () {
      const { state, cfg, path } = yield* started();
      const before = readFileSync(path, "utf8");
      const fake = fakeProc(herdrAnswers(DELEGATE));
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, domain: "app", item: "i1" })),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "--item is for the coordinator; a delegate starting a child review passes no --item",
      );
      expect(fake.calls.filter((call) => call.argv[1] === "run").length).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("starts a child from a delegate unchanged and records nothing", () =>
    Effect.gen(function* () {
      const { state, cfg, path } = yield* started();
      const before = readFileSync(path, "utf8");
      const brief = join(state, "child-brief.md");
      writeFileSync(brief, "# review\n");
      const fake = fakeProc(herdrAnswers(DELEGATE));
      const lines = yield* withProc(
        delegate(
          cfg,
          options({
            cwd: state,
            domain: "app",
            role: undefined,
            message: { kind: "brief", path: brief },
          }),
        ),
        fake.layer,
      );
      expect(lines).toEqual([
        "started fix-a (t7)",
        `session ${sessionOfRun(fake.calls.map((call) => call.argv))} report ${join(state, ".scratch", "fix-a", "REPORT.md")}`,
      ]);
      expect(fake.calls.filter((call) => call.argv[1] === "run").length).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("exits 2 naming the started delegate when the document breaks after launch", () =>
    Effect.gen(function* () {
      const { state, cfg, path } = yield* started();
      const answer = herdrAnswers(COORDINATOR);
      const fake = fakeProc((argv) => {
        if (argv[1] === "run") writeFileSync(path, "not json");
        return answer(argv);
      });
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1" })),
        fake.layer,
      );
      const session = sessionOfRun(fake.calls.map((call) => call.argv));
      expect(error instanceof BacklogError).toBe(true);
      expect(
        messageOf(error).startsWith(
          `started fix-a (t7, session ${session}) but could not file it under i1: ${path} is not JSON`,
        ),
      ).toBe(true);
    }),
  );

  it.effect.each([
    ["with --item", "i1", undefined],
    ["without --item", undefined, "app"],
  ])(
    "exits 2, starting nothing, when hc get cannot answer for the caller (%s)",
    ([_name, item, domain]) =>
      Effect.gen(function* () {
        const { state, cfg, path } = yield* started();
        const before = readFileSync(path, "utf8");
        const answer = herdrAnswers(COORDINATOR);
        const fake = fakeProc((argv) =>
          argv[1] === "get" && argv[2] === "t1"
            ? {
                exitCode: 1,
                stdout: "",
                stderr: '{"error":{"kind":"unavailable","message":"herdr-core is not answering"}}',
              }
            : answer(argv),
        );
        const error = yield* failureIn(
          delegate(cfg, options({ cwd: state, item, domain })),
          fake.layer,
        );
        expect(tagOf(error)).toEqual(["HerdrError", "herdr-core is not answering"]);
        expect(fake.calls.filter((call) => call.argv[1] === "run").length).toBe(0);
        expect(readFileSync(path, "utf8")).toBe(before);
      }),
  );

  it.effect("exits 2, starting nothing, when HC_TERMINAL_ID is unset", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* started();
      delete process.env.HC_TERMINAL_ID;
      const fake = fakeProc(herdrAnswers(COORDINATOR));
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, domain: "app" })),
        fake.layer,
      );
      expect(tagOf(error)).toEqual([
        "Unchecked",
        "HC_TERMINAL_ID is unset, so this terminal's role cannot be checked: run this inside a Herdr terminal",
      ]);
      expect(fake.calls.filter((call) => call.argv[1] === "run").length).toBe(0);
    }),
  );

  it.effect("resumes without touching the backlog", () =>
    Effect.gen(function* () {
      const { state, cfg, path } = yield* started();
      yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1" })),
        fakeProc(herdrAnswers(COORDINATOR)).layer,
      );
      const before = readFileSync(path, "utf8");
      yield* writeEnded(state, {
        name: "fix-a",
        domain: "app",
        session: read(path).items[0].delegates[0].session,
        program: "pi",
        cwd: state,
        ended_at: NOW,
      });
      const lines = yield* withProc(
        resumeDelegate(cfg, "fix-a", false),
        fakeProc(herdrAnswers(COORDINATOR)).layer,
      );
      const session = read(path).items[0].delegates[0].session;
      expect(lines).toEqual([
        `resumed fix-a in t7 (resume 1 of session ${session})`,
        'send it what arrived: coordinate send fix-a "<message>"',
      ]);
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );
});

// Git and the setup's sh run for real; hc and herdr-app get the fake answers.
const setupWorld = () => {
  const calls: string[][] = [];
  const answer = herdrAnswers(COORDINATOR);
  const layer = Layer.succeed(
    Proc,
    Proc.of({
      run: (argv, runOptions) => {
        if (argv[0] === "git" || argv[0] === "sh")
          return realProc(process.env).run(argv, runOptions);
        calls.push([...argv]);
        return Effect.succeed(isCoreNameRead(argv) ? coreStatus(FAKE_CORE) : answer(argv));
      },
    }),
  );
  return { layer, calls };
};
const declaredRepo = (commands: string[]) => {
  const repo = initRepo();
  dirs.push(repo);
  mkdirSync(join(repo, ".claude"));
  writeFileSync(
    join(repo, ".claude", "coordinate.json"),
    JSON.stringify({ worktreeSetup: commands }),
  );
  g(repo, "add", ".claude/coordinate.json");
  g(repo, "commit", "-q", "-m", "declare setup");
  return repo;
};

describe("delegate --repo worktree setup", () => {
  it.effect("prefers a local default branch that is ahead of origin", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      const repo = initRepo();
      dirs.push(repo);
      const remoteSha = g(repo, "rev-parse", "HEAD");
      commitFile(repo, "default.txt", "default\n");
      const defaultSha = g(repo, "rev-parse", "HEAD");
      g(repo, "update-ref", "refs/remotes/origin/main", remoteSha);
      g(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      g(repo, "switch", "-c", "feature");
      commitFile(repo, "feature.txt", "feature\n");
      const world = setupWorld();
      const lines = yield* withProc(delegate(cfg, options({ repo, item: "i1" })), world.layer);

      const worktree = join(repo, ".claude", "worktrees", "fix-a");
      expect(g(worktree, "rev-parse", "HEAD")).toBe(defaultSha);
      expect(lines).toContain(`worktree ${worktree} on fix-a from main`);
      expect(g(repo, "branch", "--show-current")).toBe("feature");
    }),
  );

  it.effect(
    "falls back to the origin default ref before main when its local branch is missing",
    () =>
      Effect.gen(function* () {
        const { cfg } = yield* started();
        const repo = initRepo();
        dirs.push(repo);
        const mainSha = g(repo, "rev-parse", "HEAD");
        commitFile(repo, "origin-default.txt", "origin default\n");
        const remoteSha = g(repo, "rev-parse", "HEAD");
        g(repo, "switch", "-c", "feature");
        g(repo, "update-ref", "refs/heads/main", mainSha);
        g(repo, "update-ref", "refs/remotes/origin/stable", remoteSha);
        g(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable");
        const world = setupWorld();
        const lines = yield* withProc(delegate(cfg, options({ repo, item: "i1" })), world.layer);

        const worktree = join(repo, ".claude", "worktrees", "fix-a");
        expect(g(worktree, "rev-parse", "HEAD")).toBe(remoteSha);
        expect(lines).toContain(`worktree ${worktree} on fix-a from origin/stable`);
        expect(g(repo, "branch", "--show-current")).toBe("feature");
      }),
  );

  it.effect("runs the declared commands in the new worktree before starting the harness", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      const repo = declaredRepo(["echo ready > setup-ran.txt"]);
      const world = setupWorld();
      const lines = yield* withProc(delegate(cfg, options({ repo, item: "i1" })), world.layer);
      const worktree = join(repo, ".claude", "worktrees", "fix-a");
      expect(readFileSync(join(worktree, "setup-ran.txt"), "utf8")).toBe("ready\n");
      expect(lines).toContain(
        `ran 1 worktree setup command from .claude/coordinate.json, log ${worktree}/.scratch/setup.log`,
      );
      expect(world.calls.filter((argv) => argv[1] === "run").length).toBe(1);
    }),
  );

  it.effect("refuses when a command fails, keeping the worktree and starting no harness", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const repo = declaredRepo(["exit 3"]);
      const world = setupWorld();
      const error = yield* failureIn(delegate(cfg, options({ repo, item: "i1" })), world.layer);
      const worktree = join(repo, ".claude", "worktrees", "fix-a");
      expect(tagOf(error)).toEqual([
        "Refused",
        `worktree setup command 1 of 1 (exit 3) exited 3; output in ${worktree}/.scratch/setup.log; the worktree ${worktree} stays and no harness was started`,
      ]);
      expect(existsSync(worktree)).toBe(true);
      expect(world.calls.filter((argv) => argv[1] === "run").length).toBe(0);
      expect(read(path).items[0].status).toBe("open");
    }),
  );
});

describe("status finds delegates through refs and labels", () => {
  it.effect("adopts an unlabelled agent by item ref session, never by Markdown text", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* started();
      const fake = fakeProc(herdrAnswers(COORDINATOR));
      yield* withProc(delegate(cfg, options({ cwd: state, item: "i1" })), fake.layer);
      const session = sessionOfRun(fake.calls.map((call) => call.argv));
      mkdirSync(join(state, "md"));
      writeFileSync(join(state, "md", "app-backlog.md"), "## Open\n- old s-md-0000-named here\n");
      const status = fakeProc((argv) => {
        if (argv[1] === "ls" && argv.includes("--label")) return ok('{"terminals":[]}');
        if (argv[1] === "ls")
          return ok(
            JSON.stringify({
              terminals: [
                { address: "t4", state: "live", status: "idle" },
                { address: "t5", state: "live", status: "idle" },
              ],
            }),
          );
        if (argv[1] === "get")
          return ok(
            JSON.stringify({
              address: argv[2],
              name: argv[2] === "t4" ? "ref-a" : "md-a",
              state: "live",
              status: { state: "idle" },
              labels: {
                "fleet.session": argv[2] === "t4" ? session : "s-md-0000-named",
                "fleet.branch": "wyattjoh/x",
              },
            }),
          );
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });
      expect(
        yield* withProc(domainStatus(cfg, "app", false, Date.parse(NOW)), status.layer),
      ).toEqual([
        "app: 1 live delegates, 0 ended",
        "  ref-a t4 idle ? (by item ref) · no repo · next: coordinator: read its REPORT.md",
      ]);
    }),
  );
});
