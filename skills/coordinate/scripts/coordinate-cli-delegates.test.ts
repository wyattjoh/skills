import { expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  cliEnv,
  COORDINATOR,
  coordinateCli as cli,
  eachBackend,
  readState,
  removeAfterAll,
  tempDir,
  writeState,
  type CliResult as Result,
} from "./lib/fixture.ts";
import { FAKE_CORE } from "./lib/proc.ts";
import { DEFAULT_DELEGATE_ROLES } from "./lib/harness-policy.ts";
import { keys } from "./lib/state-store.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI harness policy", () => {
  it("accepts an omitted harness flag and refuses when legacy state has no default", () => {
    const state = tempDir("coordinate-harness-cli-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[]): Result => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return {
        args,
        exit: result.exitCode ?? 1,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    expect(run(["start", "app"]).exit).toBe(0);
    expect(run(["item", "add", "work", "--domain", "app"]).exit).toBe(0);
    const refused = run([
      "delegate",
      "fix-a",
      "--task",
      "test policy default",
      "--cwd",
      state,
      "--skill",
      "implement",
      "--domain",
      "app",
      "--item",
      "i1",
    ]);
    expect(refused.exit).toBe(1);
    expect(refused.stderr).toContain(
      "refused: no harness was selected for app: pass --harness pi|claude or configure an enabled default with coordinate harness-policy",
    );
    const calls = readFileSync(join(state, "bin", "calls.log"), "utf8").split("\n");
    expect(calls.filter((call) => call.includes("fix-a"))).toEqual([]);
  }, 120_000);
});

eachBackend("coordinate CLI delegate --skill", () => {
  it("refuses coordinate, which only spawn starts with", () => {
    const state = tempDir("coordinate-skill-cli-");
    made.push(state);
    const result = Bun.spawnSync(
      [
        "bun",
        cli,
        "delegate",
        "fix-a",
        "--task",
        "t",
        "--cwd",
        state,
        "--harness",
        "claude",
        "--skill",
        "coordinate",
        "--args",
        "tasks",
        "--domain",
        "app",
        "--item",
        "i1",
      ],
      { env: cliEnv(state, COORDINATOR), stdout: "pipe", stderr: "pipe", timeout: 10_000 },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toBe(
      "refused: --skill coordinate starts a coordinator, which only coordinate spawn does\n",
    );
    expect(existsSync(join(state, "bin", "calls.log"))).toBe(false);
  }, 120_000);

  it("refuses a name with a leading slash or a space before any launch", () => {
    const state = tempDir("coordinate-skill-name-cli-");
    made.push(state);
    const refused = ["/pr-review", "pr review"].map((skill) => {
      const result = Bun.spawnSync(
        [
          "bun",
          cli,
          "delegate",
          "fix-a",
          "--task",
          "t",
          "--cwd",
          state,
          "--harness",
          "claude",
          "--skill",
          skill,
          "--domain",
          "app",
          "--item",
          "i1",
        ],
        { env: cliEnv(state, COORDINATOR), stdout: "pipe", stderr: "pipe", timeout: 10_000 },
      );
      return [result.exitCode, result.stderr.toString()];
    });
    expect(refused).toEqual([
      [
        1,
        'refused: --skill takes a bare skill name such as implement or pr-review, not "/pr-review" (no spaces, no leading /; the script adds the prefix)\n',
      ],
      [
        1,
        'refused: --skill takes a bare skill name such as implement or pr-review, not "pr review" (no spaces, no leading /; the script adds the prefix)\n',
      ],
    ]);
    expect(existsSync(join(state, "bin", "calls.log"))).toBe(false);
  }, 120_000);
});

eachBackend("coordinate CLI delegate help", () => {
  it("explains how to launch in an existing worktree", () => {
    const state = tempDir("coordinate-delegate-help-");
    made.push(state);
    const done = Bun.spawnSync(["bun", cli, "delegate", "--help"], {
      env: cliEnv(state, COORDINATOR),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(done.exitCode).toBe(0);
    expect(`${done.stdout.toString()}\n${done.stderr.toString()}`).toContain(
      "existing linked Git worktree to use without creating a branch",
    );
  });
});

eachBackend("coordinate CLI harness policy", () => {
  it("shows legacy state, uses revision checks, replaces domain policy, and resets to inheritance", () => {
    const state = tempDir("coordinate-harness-policy-cli-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[], commandEnv = env): Result => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env: commandEnv,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return {
        args,
        exit: result.exitCode ?? 1,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };

    expect(run(["start", "app"]).exit).toBe(0);
    const localEnv = { ...env };
    delete localEnv.HC_TERMINAL_ID;
    const legacy = JSON.parse(run(["harness-policy", "show", "--json"], localEnv).stdout);
    expect(legacy.revision).toBe(0);
    const anyMachine = { enabled: "any", default: null };
    expect(legacy.global).toEqual({
      source: "legacy",
      policy: {
        enabled: ["pi", "claude"],
        default: null,
        machines: anyMachine,
        roles: DEFAULT_DELEGATE_ROLES,
      },
      reenabledBy: [],
    });
    expect(legacy.machines).toEqual({
      local: FAKE_CORE,
      others: ["fake-remote"],
      states: { "fake-remote": "connected" },
    });

    const global = run(
      [
        "harness-policy",
        "global-set",
        "--enabled",
        "pi,claude",
        "--no-default",
        "--expected-revision",
        "0",
        "--json",
      ],
      localEnv,
    );
    expect(global.exit).toBe(0);
    expect(JSON.parse(global.stdout).revision).toBe(1);

    const domain = run(
      [
        "harness-policy",
        "domain-set",
        "app",
        "--enabled",
        "claude",
        "--default",
        "claude",
        "--expected-revision",
        "1",
        "--json",
      ],
      localEnv,
    );
    expect(domain.exit).toBe(0);
    expect(JSON.parse(domain.stdout).domain).toEqual({
      name: "app",
      mode: "replace",
      override: {
        enabled: ["claude"],
        default: "claude",
        machines: anyMachine,
        roles: DEFAULT_DELEGATE_ROLES,
      },
      effective: {
        enabled: ["claude"],
        default: "claude",
        machines: anyMachine,
        roles: DEFAULT_DELEGATE_ROLES,
      },
      reenabled: [],
      reenabledMachines: [],
    });

    const stale = run(
      [
        "harness-policy",
        "global-set",
        "--enabled",
        "pi",
        "--default",
        "pi",
        "--expected-revision",
        "1",
      ],
      localEnv,
    );
    expect(stale.exit).toBe(1);
    expect(stale.stderr).toContain("refused: stale harness policy revision: expected 1, current 2");

    const reset = run(
      ["harness-policy", "domain-reset", "app", "--expected-revision", "2", "--json"],
      localEnv,
    );
    expect(reset.exit).toBe(0);
    expect(JSON.parse(reset.stdout).domain.mode).toBe("inherit");
    expect(JSON.parse(reset.stdout).revision).toBe(3);

    const machines = run(
      [
        "harness-policy",
        "global-set",
        "--machines",
        "fake-remote,local",
        "--default-machine",
        "fake-remote",
        "--expected-revision",
        "3",
        "--json",
      ],
      localEnv,
    );
    expect(machines.exit).toBe(0);
    expect(JSON.parse(machines.stdout).global.policy).toEqual({
      enabled: ["pi", "claude"],
      default: null,
      machines: { enabled: [FAKE_CORE, "fake-remote"].toSorted(), default: "fake-remote" },
      roles: DEFAULT_DELEGATE_ROLES,
    });

    const roles = [{ name: "implementer", models: { pi: "openai/gpt-5", claude: "opus" } }];
    const roleSet = run(
      [
        "harness-policy",
        "global-set",
        "--roles-json",
        JSON.stringify(roles),
        "--expected-revision",
        "4",
        "--json",
      ],
      localEnv,
    );
    expect(roleSet.exit).toBe(0);
    expect(JSON.parse(roleSet.stdout).global.policy.roles).toEqual(roles);

    const unknown = run(
      [
        "harness-policy",
        "global-set",
        "--machines",
        "nowhere",
        "--no-default-machine",
        "--expected-revision",
        "5",
      ],
      localEnv,
    );
    expect(unknown.exit).toBe(1);
    expect(unknown.stderr).toBe(
      `refused: unknown Herdr machine nowhere; known machines: ${[FAKE_CORE, "fake-remote"].toSorted().join(", ")}\n`,
    );

    const lonely = run(
      [
        "harness-policy",
        "global-set",
        "--default-machine",
        "fake-remote",
        "--expected-revision",
        "5",
      ],
      localEnv,
    );
    expect(lonely.exit).toBe(1);
    expect(lonely.stderr).toBe(
      "refused: --default-machine and --no-default-machine need --machines\n",
    );
  }, 120_000);
});

const ENDED = (cwd: string) => ({
  name: "fix-a",
  domain: "app",
  session: "s-1",
  program: "pi",
  cwd,
  ended_at: "2026-11-20T00:00:00.000Z",
});
const setup = (prefix: string) => {
  const state = tempDir(prefix);
  made.push(state);
  const worktree = join(state, "wt");
  mkdirSync(worktree);
  const run = (
    args: string[],
    terminals: Record<string, unknown> = {},
    lists: Record<string, unknown[]> = {},
  ): Result => {
    const done = Bun.spawnSync(["bun", cli, ...args], {
      env: cliEnv(state, COORDINATOR, undefined, terminals, lists),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    return {
      args,
      exit: done.exitCode,
      stdout: done.stdout.toString(),
      stderr: done.stderr.toString(),
    };
  };
  expect(run(["start", "app"]).exit).toBe(0);
  return { state, worktree, run };
};
const seedEnded = (state: string, record: Record<string, unknown>) =>
  writeState(state, keys.ended(String(record.session)), record);
const readEndedFile = (state: string, session: string) => readState(state, keys.ended(session));
const stamped = (verdict: { at: string } | null): unknown =>
  verdict === null
    ? null
    : { ...verdict, at: /^\d{4}-\d\d-\d\dT/.test(verdict.at) ? "<iso>" : verdict.at };

eachBackend("coordinate CLI verify verdicts and resume counts", () => {
  it("records a problem verdict for an ended delegate in its ended record and status --json", () => {
    const { state, worktree, run } = setup("coordinate-verify-ended-");
    seedEnded(state, ENDED(worktree));

    const verified = run(["verify", "fix-a", "--problem", "crossed the push stop point"]);
    expect([verified.exit, verified.stdout, verified.stderr]).toEqual([
      0,
      "recorded problem for fix-a (session s-1): crossed the push stop point\n",
      "",
    ]);
    const record = readEndedFile(state, "s-1");
    expect([stamped(record.verdict), record.resumes]).toEqual([
      { result: "problem", reason: "crossed the push stop point", at: "<iso>" },
      0,
    ]);

    const status = run(["status", "--domain", "app", "--json"]);
    expect([status.exit, status.stderr]).toEqual([0, ""]);
    const parsed = JSON.parse(status.stdout);
    expect(parsed.domain).toBe("app");
    expect(parsed.delegates).toEqual([]);
    expect(
      parsed.ended.map(
        (entry: {
          name: string;
          session: string;
          verdict: { at: string } | null;
          resumes: number;
        }) => [entry.name, entry.session, stamped(entry.verdict), entry.resumes],
      ),
    ).toEqual([
      [
        "fix-a",
        "s-1",
        { result: "problem", reason: "crossed the push stop point", at: "<iso>" },
        0,
      ],
    ]);

    const ok = run(["verify", "fix-a", "--ok", "--json"]);
    expect(ok.exit).toBe(0);
    const okJson = JSON.parse(ok.stdout);
    expect([okJson.session, stamped(okJson.verdict), okJson.resumes]).toEqual([
      "s-1",
      { result: "ok", reason: null, at: "<iso>" },
      0,
    ]);
    expect(stamped(readEndedFile(state, "s-1").verdict)).toEqual({
      result: "ok",
      reason: null,
      at: "<iso>",
    });
  }, 240_000);

  it("refuses an unknown delegate and a verdict that is not exactly one of --ok or --problem", () => {
    const { state, worktree, run } = setup("coordinate-verify-refuse-");
    seedEnded(state, ENDED(worktree));
    const outcomes = [
      run(["verify", "nobody", "--ok"]),
      run(["verify", "fix-a"]),
      run(["verify", "fix-a", "--ok", "--problem", "both"]),
      run(["verify", "fix-a", "--problem", " "]),
    ].map(({ exit, stdout, stderr }) => [exit, stdout, stderr]);
    expect(outcomes).toEqual([
      [
        1,
        "",
        "refused: no delegate nobody: no live delegate terminal or ended record has that name\n",
      ],
      [1, "", 'refused: pass exactly one of --ok or --problem "<why>"\n'],
      [1, "", 'refused: pass exactly one of --ok or --problem "<why>"\n'],
      [1, "", 'refused: --problem needs a reason: --problem "<why>"\n'],
    ]);
    expect(existsSync(join(state, "sessions"))).toBe(false);
  }, 240_000);

  it("records a verdict for a live delegate by name and shows it in status --json", () => {
    const { run } = setup("coordinate-verify-live-");
    const live = {
      address: "t5",
      name: "fix-b",
      state: "live",
      status: { state: "idle" },
      cwd: "/nonexistent/wt",
      labels: {
        "fleet.domain": "app",
        "fleet.session": "s-2",
        "fleet.task": "fix b",
        "fleet.branch": "wyattjoh/fix-b",
      },
    };
    const terminals = { "fix-b": live, t5: live };
    const verified = run(["verify", "fix-b", "--ok"], terminals);
    expect([verified.exit, verified.stdout, verified.stderr]).toEqual([
      0,
      "recorded ok for fix-b (session s-2)\n",
      "",
    ]);
    const status = run(["status", "--domain", "app", "--json"], terminals, {
      "fleet.domain=app": [{ address: "t5", name: "fix-b", state: "live", status: "idle" }],
    });
    expect([status.exit, status.stderr]).toEqual([0, ""]);
    const parsed = JSON.parse(status.stdout);
    expect(
      parsed.delegates.map((entry: { verdict: { at: string } | null }) => ({
        ...entry,
        verdict: stamped(entry.verdict),
      })),
    ).toEqual([
      {
        name: "fix-b",
        address: "t5",
        status: "idle",
        session: "s-2",
        task: "fix b",
        cwd: "/nonexistent/wt",
        machine: null,
        branch: "wyattjoh/fix-b",
        verdict: { result: "ok", reason: null, at: "<iso>" },
        resumes: 0,
      },
    ]);
    expect(parsed.ended).toEqual([]);
  }, 240_000);

  it("counts each resume of a session across end and resume, in ended records and status", () => {
    const { state, worktree, run } = setup("coordinate-resume-count-");
    seedEnded(state, ENDED(worktree));
    const launched = {
      address: "t-watch",
      name: "fix-a",
      state: "live",
      status: { state: "idle" },
      labels: {},
    };
    const running = {
      ...launched,
      cwd: worktree,
      labels: {
        "fleet.domain": "app",
        "fleet.session": "s-1",
        "fleet.harness": "pi",
        "fleet.worktree": worktree,
      },
    };
    const resume = () => run(["resume", "fix-a", "--no-space"], { "t-watch": launched });
    const end = () => run(["end", "fix-a"], { "fix-a": running });

    const first = resume();
    expect([first.exit, first.stdout, first.stderr]).toEqual([
      0,
      'resumed fix-a in t-watch (resume 1 of session s-1)\nsend it what arrived: coordinate send fix-a "<message>"\n',
      "",
    ]);
    expect(end().exit).toBe(0);
    expect(readEndedFile(state, "s-1").resumes).toBe(1);
    expect(run(["verify", "fix-a", "--problem", "needed a second resume"]).exit).toBe(0);
    expect(resume().stdout).toBe(
      'resumed fix-a in t-watch (resume 2 of session s-1)\nsend it what arrived: coordinate send fix-a "<message>"\n',
    );
    expect(end().exit).toBe(0);
    const record = readEndedFile(state, "s-1");
    expect([record.resumes, stamped(record.verdict)]).toEqual([
      2,
      { result: "problem", reason: "needed a second resume", at: "<iso>" },
    ]);
    const parsed = JSON.parse(run(["status", "--domain", "app", "--json"]).stdout);
    expect(
      parsed.ended.map(
        (entry: { name: string; verdict: { at: string } | null; resumes: number }) => [
          entry.name,
          stamped(entry.verdict),
          entry.resumes,
        ],
      ),
    ).toEqual([["fix-a", { result: "problem", reason: "needed a second resume", at: "<iso>" }, 2]]);
    const text = run(["status", "--domain", "app"]).stdout;
    expect(text.split("\n")[1]).toBe(
      `  fix-a ended ${record.ended_at.slice(0, 10)} · no branch · problem: needed a second resume · resumed 2x · resume: coordinate resume fix-a`,
    );
  }, 240_000);

  it("names another machine beside an ended remote delegate, never this one", () => {
    const { state, worktree, run } = setup("coordinate-status-machine-");
    seedEnded(state, { ...ENDED(worktree), machine: "fake-core" });
    seedEnded(state, {
      ...ENDED("/home/someone/app/.claude/worktrees/fix-r"),
      name: "fix-r",
      session: "s-2",
      machine: "fake-remote",
    });
    const text = run(["status", "--domain", "app"]).stdout;
    expect(text.split("\n").slice(1, 3)).toEqual([
      "  fix-a ended 2026-11-20 · no branch · resume: coordinate resume fix-a",
      "  fix-r [fake-remote] ended 2026-11-20 · no branch · resume: coordinate resume fix-r",
    ]);
    const parsed = JSON.parse(run(["status", "--domain", "app", "--json"]).stdout);
    expect(
      parsed.ended.map((entry: { name: string; machine: string | null }) => [
        entry.name,
        entry.machine,
      ]),
    ).toEqual([
      ["fix-a", null],
      ["fix-r", "fake-remote"],
    ]);
  }, 240_000);
});
