import { afterAll, describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { Effect, Layer } from "effect";
import { resolveConfig } from "./config.ts";
import {
  commitFile,
  g,
  gitAndFake,
  initRepo,
  processMachine,
  withProc,
  tempDir,
} from "./fixture.ts";
import {
  coreStatus,
  FAKE_CORE,
  isCoreNameRead,
  ok,
  Platform,
  Proc,
  realProc,
  type RunOutput,
} from "./proc.ts";
import type { RemoteSweepWire } from "./remote-sweep.ts";
import type { PullRequest } from "./forge.ts";
import { real } from "./git.ts";
import { herdrCorePids, parseLsof, parsePs, type StopOptions } from "./processes.ts";
import {
  context,
  pruneBranches,
  pruneEnded,
  prunableBranches,
  removeMany,
  report,
  stopDeletedFolders,
} from "./sweep.ts";

const STOP: StopOptions = { graceMs: 0, pollMs: 0, selfPid: "999999" };
const STARTED = "Mon Nov 23 04:50:09 2026";
const ps = (lines: ReadonlyArray<readonly [number, number, string]>): string =>
  lines.map(([pid, ppid, args]) => `${pid} ${ppid} ${STARTED} ${args}\n`).join("");

const made: string[] = [];
const track = (path: string): string => {
  made.push(path);
  return path;
};
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const config = (state: string) =>
  resolveConfig({ state_dir: state, backlog_dir: join(state, "b") }, "/c");

const fakes =
  (
    sessions: Array<{ address: string; cwd: string }> = [],
    processPath: string | undefined = undefined,
  ) =>
  (argv: readonly string[]): RunOutput => {
    if (argv[0] === "hc")
      return ok(
        JSON.stringify({
          terminals: sessions.map((session) => ({
            ...session,
            agent: "pi",
            status: "idle",
            state: "live",
          })),
        }),
      );
    if (argv[0] === "lsof")
      return ok(processPath ? `p1\ncnode\nn${processPath}\n` : "p1\ncbash\nn/\n");
    if (argv[0] === "herdr-app") return ok('{"spaces":[]}');
    return ok("");
  };

/**
 * A repo whose main ignores .devenv/ and .scratch/, with a worktree x on branch x holding one commit.
 */
const repoWithWorktree = (): { repo: string; wt: string } => {
  const repo = track(initRepo());
  commitFile(repo, ".gitignore", ".devenv/\n.scratch/\n");
  const wt = join(repo, ".claude", "worktrees", "x");
  g(repo, "worktree", "add", "-q", wt, "-b", "x");
  commitFile(wt, "feature.txt", "feature\n");
  return { repo, wt };
};

const repoWithEmptyWorktree = (): { repo: string; wt: string } => {
  const repo = track(initRepo());
  commitFile(repo, ".gitignore", ".devenv/\n.scratch/\n");
  const wt = join(repo, ".claude", "worktrees", "x");
  g(repo, "worktree", "add", "-q", wt, "-b", "x");
  return { repo, wt };
};

const squashIntoMain = (repo: string): void => {
  commitFile(repo, "other.txt", "o\n");
  g(repo, "merge", "-q", "--squash", "x");
  g(repo, "commit", "-q", "-m", "squash x");
};

const worktreeRows = (
  repo: string,
  sessions: Array<{ address: string; cwd: string }> = [],
  ended: { cwd: string; branch: string } | undefined = undefined,
  processPath: string | undefined = undefined,
  pr: PullRequest | undefined = undefined,
) =>
  Effect.gen(function* () {
    const state = track(tempDir());
    if (ended) {
      mkdirSync(join(state, "ended"), { recursive: true });
      writeFileSync(
        join(state, "ended", "session.json"),
        JSON.stringify({
          name: "ended",
          domain: "app",
          session: "session",
          cwd: ended.cwd,
          branch: ended.branch,
          ended_at: "2026-11-18T00:00:00Z",
        }),
      );
    }
    if (pr !== undefined) {
      if (g(repo, "remote"))
        g(repo, "remote", "set-url", "origin", "https://github.com/example/repo.git");
      else g(repo, "remote", "add", "origin", "https://github.com/example/repo.git");
    }
    const fake = gitAndFake((argv) => {
      if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "list")
        return ok(
          JSON.stringify([
            {
              number: pr?.number,
              url: pr?.url,
              state: "OPEN",
              headRefName: pr?.headRef,
              headRefOid: pr?.headSha,
              baseRefName: pr?.base,
            },
          ]),
        );
      if (
        argv[0] === "gh" &&
        argv[1] === "api" &&
        argv.some((arg) => arg.includes("repos/example/repo/pulls?state=open&per_page=100"))
      )
        return ok(
          `${pr?.number}${String.fromCharCode(9)}${pr?.url}${String.fromCharCode(9)}${pr?.headRef}${String.fromCharCode(9)}${pr?.headSha}${String.fromCharCode(9)}${pr?.base}${String.fromCharCode(10)}`,
        );
      if (
        argv[0] === "gh" &&
        argv[1] === "api" &&
        argv.some((arg) => arg.includes(`pulls/${pr?.number}/commits`))
      )
        return ok(
          (pr?.history ?? [])
            .map(({ sha, treeSha }) => `${sha}${String.fromCharCode(9)}${treeSha}`)
            .join(String.fromCharCode(10)),
        );
      return fakes(sessions, processPath)(argv);
    });
    const rows = yield* withProc(
      report(yield* config(state), [repo], {
        bases: [],
        keep: [],
        sizes: false,
        nowMs: Date.now(),
      }),
      fake.layer,
    );
    return rows.filter((row) => row.text.startsWith("worktree "));
  });

const verdicts = (repo: string, sessions: Array<{ address: string; cwd: string }> = []) =>
  Effect.gen(function* () {
    return (yield* worktreeRows(repo, sessions)).map((row) => row.verdict);
  });

it.effect("reports stale scratch directories but keeps old directories containing fresh logs", () =>
  Effect.gen(function* () {
    const repo = track(initRepo());
    commitFile(repo, ".gitignore", ".scratch/\n");
    const scratch = join(repo, ".scratch");
    const now = new Date("2026-12-03T12:00:00Z");
    const old = new Date("2026-11-23T12:00:00Z");
    for (const [name, logTime] of [
      ["verify", now],
      ["old-logs", old],
    ] as const) {
      const dir = join(scratch, name);
      const nested = join(dir, "steps");
      const log = join(nested, "check.log");
      mkdirSync(nested, { recursive: true });
      writeFileSync(log, "check passed\n");
      utimesSync(log, logTime, logTime);
      utimesSync(nested, old, old);
      utimesSync(dir, old, old);
    }

    const rows = yield* withProc(
      report(yield* config(track(tempDir())), [repo], {
        bases: [],
        keep: [],
        sizes: false,
        nowMs: +now,
      }),
      gitAndFake(fakes()).layer,
    );
    expect(rows.filter((row) => row.path === scratch)).toEqual([
      {
        verdict: "ASK",
        path: scratch,
        stop: [],
        text: `scratch ${scratch}: 1 entries untouched 7+ days: old-logs`,
      },
    ]);
  }),
);

describe("parseLsof", () => {
  it("reads pid, command, fd and name fields", () => {
    expect(parseLsof("p12\ncnode\nfcwd\nn/a\nftxt\nn/b\np13\ncsh\nn/c\n")).toEqual([
      { pid: "12", command: "node", fd: "cwd", path: "/a" },
      { pid: "12", command: "node", fd: "txt", path: "/b" },
      { pid: "13", command: "sh", fd: "", path: "/c" },
    ]);
  });
});

const LAUNCHD = "/Users/u/.local/bin/hc --hc-launchd /tmp/hc-launchd-54939-17954-72c8/ready";
const HOLD =
  "/Users/u/.local/share/herdr-core/active/Herdr Core.app/Contents/MacOS/herdr-core hold --socket /Users/u/.local/state/herdr-core/default/default.holder.21004f95.sock";

describe("herdrCorePids", () => {
  it("names the launchd server, its ssh children, hold and connect, and leaves the rest", () => {
    const held = [
      { pid: "10", command: "hc", fd: "cwd", path: "/gone" },
      { pid: "11", command: "ssh", fd: "cwd", path: "/gone" },
      { pid: "12", command: "herdr-core", fd: "cwd", path: "/gone" },
      { pid: "13", command: "herdr-core", fd: "cwd", path: "/gone" },
      { pid: "14", command: "zsh", fd: "cwd", path: "/gone" },
      { pid: "15", command: "hc", fd: "cwd", path: "/gone" },
      { pid: "16", command: "node", fd: "cwd", path: "/gone" },
    ];
    const rows = parsePs(
      ps([
        [10, 1, LAUNCHD],
        [11, 10, "ssh -T fake-remote sh -c 'exec herdr-core connect'"],
        [12, 10, HOLD],
        [13, 9, "/Users/u/.local/bin/herdr-core connect"],
        [14, 12, "/bin/zsh"],
        [15, 14, "hc wait t1 --timeout 60"],
        [16, 14, "node server.js --hc-launchd"],
      ]),
    );
    expect([...herdrCorePids(held, rows)].toSorted()).toEqual(["10", "11", "12", "13"]);
  });
});

const deletedFolderRows = (lsof: string, psText: string, endedName?: string) =>
  Effect.gen(function* () {
    const repo = track(initRepo());
    const root = join(repo, ".claude", "worktrees");
    mkdirSync(root, { recursive: true });
    const gone = join(real(root), "gone");
    const state = track(tempDir());
    if (endedName) {
      mkdirSync(join(state, "ended"), { recursive: true });
      writeFileSync(
        join(state, "ended", `${endedName}.json`),
        endedRecord(endedName, gone, "0123456789abcdef0123456789abcdef01234567"),
      );
    }
    const fake = gitAndFake((argv) => {
      if (argv[0] === "lsof") return ok(lsof.replaceAll("<gone>", gone));
      if (argv[0] === "ps") return ok(psText);
      return fakes()(argv);
    });
    const all = yield* withProc(
      report(yield* config(state), [repo], {
        bases: [],
        keep: [],
        sizes: false,
        nowMs: Date.now(),
      }),
      fake.layer,
    );
    const rows = all.filter((row) => row.text.startsWith("processes in deleted folder"));
    return {
      gone,
      fake,
      found: rows,
      rows: rows.map((row) => [row.verdict, row.text]),
    };
  });

describe("report processes in deleted folders", () => {
  it.effect("offers to kill a stray dev server but never Herdr core", () =>
    Effect.gen(function* () {
      const { gone, rows } = yield* deletedFolderRows(
        "p10\nchc\nn<gone>\np11\ncssh\nn<gone>\np12\ncherdr-core\nn<gone>\np16\ncnode\nn<gone>/web\n",
        ps([
          [10, 1, LAUNCHD],
          [11, 10, "ssh -T fake-remote"],
          [12, 10, HOLD],
          [16, 12, "node server.js"],
        ]),
      );
      expect(rows).toEqual([
        ["SAFE", `processes in deleted folder ${gone}: 16 node · stop them: kill 16`],
      ]);
    }),
  );

  it.effect("lists no row when only Herdr core holds the deleted folder", () =>
    Effect.gen(function* () {
      const { rows } = yield* deletedFolderRows(
        "p10\nchc\nn<gone>\np12\ncherdr-core\nn<gone>\n",
        ps([
          [10, 1, LAUNCHD],
          [12, 10, HOLD],
        ]),
      );
      expect(rows).toEqual([]);
    }),
  );
});

describe("report", () => {
  it.effect("shows a remote prunable worktree as an actionable row", () =>
    Effect.gen(function* () {
      const { repo } = repoWithEmptyWorktree();
      const checkout = "/remote/repo";
      const path = `${checkout}/.claude/worktrees/review-sdkpy-256-s/.scratch/pr256`;
      const wire: RemoteSweepWire = {
        table: { held: [], ps: [], core: [] },
        tableError: undefined,
        checkouts: [
          {
            checkout,
            bases: ["main"],
            error: undefined,
            facts: [],
            worktrees: [
              { path: checkout, head: "aaa", branch: "main", prunable: false },
              { path, head: "bbb", branch: undefined, prunable: true },
            ],
          },
        ],
      };
      const baseFake = fakes();
      const fake = gitAndFake((argv) => {
        if (argv[0] === "hc" && argv[1] === "exec" && argv.includes("--json")) {
          return ok(
            JSON.stringify({
              code: 0,
              stdout: Buffer.from(JSON.stringify(wire)).toString("base64"),
              stderr: "",
              timed_out: false,
            }),
          );
        }
        return baseFake(argv);
      });
      const rows = yield* withProc(
        report(
          yield* config(track(tempDir())),
          [repo],
          {
            bases: [],
            keep: [],
            sizes: false,
            nowMs: Date.now(),
          },
          [{ repo, machine: "fake-remote", checkout }],
        ),
        fake.layer,
      );

      expect(
        rows
          .filter((row) => row.path === `fake-remote:${path}`)
          .map((row) => [row.verdict, row.text]),
      ).toEqual([
        [
          "ASK",
          `worktree fake-remote:${path} [detached] prunable; run git worktree prune on fake-remote`,
        ],
      ]);
    }),
  );

  it.effect("sees a squash-merged worktree under .claude/worktrees as SAFE", () =>
    Effect.gen(function* () {
      const { repo } = repoWithWorktree();
      squashIntoMain(repo);
      expect(yield* verdicts(repo)).toEqual(["SAFE"]);
    }),
  );

  it.effect("keeps a live worktree with no commits and labels it no commits yet", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithEmptyWorktree();
      expect((yield* worktreeRows(repo)).map((row) => [row.verdict, row.text])).toEqual([
        ["KEEP", `worktree ${wt} [x] PRs unknown: no remote · no commits yet`],
      ]);
    }),
  );

  it.effect("asks about a worktree whose folder is gone, naming it gone", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithEmptyWorktree();
      rmSync(wt, { recursive: true, force: true });
      expect((yield* worktreeRows(repo)).map((row) => [row.verdict, row.text])).toEqual([
        ["ASK", `worktree ${wt} [x] PRs unknown: no remote · no commits yet · folder gone here`],
      ]);
    }),
  );

  it.effect(
    "keeps a clean mirrored PR worktree despite its unsaved local commit, but still asks for dirty or active work",
    () =>
      Effect.gen(function* () {
        const { repo, wt } = repoWithWorktree();
        const sha = g(wt, "rev-parse", "HEAD");
        const treeSha = g(wt, "rev-parse", "HEAD^{tree}");
        const pr: PullRequest = {
          number: 42,
          url: "https://github.com/example/repo/pull/42",
          state: "open",
          headRef: "feature",
          headSha: "f".repeat(40),
          base: "main",
          checks: "none",
          review: "none",
          history: [{ sha, treeSha }],
        };
        const clean = yield* worktreeRows(repo, [], undefined, undefined, pr);
        expect(clean.map((row) => [row.verdict, row.text])).toEqual([
          ["KEEP", `worktree ${wt} [x] mirrored by #42`],
        ]);

        writeFileSync(join(wt, "feature.txt"), "edited\n");
        expect(
          (yield* worktreeRows(repo, [], undefined, undefined, pr)).map((row) => row.verdict),
        ).toEqual(["ASK"]);
        writeFileSync(join(wt, "feature.txt"), "feature\n");
        expect(
          (yield* worktreeRows(repo, [], undefined, wt, pr)).map((row) => row.verdict),
        ).toEqual(["ASK"]);
      }),
  );

  it.effect("asks about an unpushed, unlanded commit", () =>
    Effect.gen(function* () {
      const { repo } = repoWithWorktree();
      expect(yield* verdicts(repo)).toEqual(["ASK"]);
    }),
  );

  it.effect("asks about a dirty worktree, and keeps one a session runs in", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      squashIntoMain(repo);
      writeFileSync(join(wt, "feature.txt"), "edited\n");
      expect(yield* verdicts(repo)).toEqual(["ASK"]);
      expect(yield* verdicts(repo, [{ address: "t2", cwd: wt }])).toEqual(["KEEP"]);
    }),
  );

  it.effect("closes a finished worktree whose session still runs", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      squashIntoMain(repo);
      expect(yield* verdicts(repo, [{ address: "t2", cwd: wt }])).toEqual(["CLOSE"]);
    }),
  );

  it.effect("marks an ended clean worktree with no commits SAFE", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithEmptyWorktree();
      expect(
        (yield* worktreeRows(repo, [], { cwd: wt, branch: "x" })).map((row) => [
          row.verdict,
          row.text,
        ]),
      ).toEqual([
        [
          "SAFE",
          `worktree ${wt} [x] PRs unknown: no remote · no commits (nothing to land) · ended delegate record`,
        ],
      ]);
    }),
  );

  it.effect("asks before sweeping an ended worktree with uncommitted files", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithEmptyWorktree();
      writeFileSync(join(wt, "unfinished.txt"), "unfinished\n");
      expect(
        (yield* worktreeRows(repo, [], { cwd: wt, branch: "x" })).map((row) => [
          row.verdict,
          row.text,
        ]),
      ).toEqual([
        [
          "ASK",
          `worktree ${wt} [x] PRs unknown: no remote · no commits (nothing to land) · 1 uncommitted · ended delegate record`,
        ],
      ]);
    }),
  );

  it.effect("keeps an ended empty worktree while a session still runs there", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithEmptyWorktree();
      expect(
        (yield* worktreeRows(repo, [{ address: "t2", cwd: wt }], { cwd: wt, branch: "x" })).map(
          (row) => [row.verdict, row.text],
        ),
      ).toEqual([
        [
          "KEEP",
          `worktree ${wt} [x] PRs unknown: no remote · no commits (nothing to land) · session t2 in "no tab" · ended delegate record`,
        ],
      ]);
    }),
  );

  it.effect("keeps an ended empty worktree while a process still runs there", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithEmptyWorktree();
      expect(
        (yield* worktreeRows(repo, [], { cwd: wt, branch: "x" }, wt)).map((row) => [
          row.verdict,
          row.text,
        ]),
      ).toEqual([
        [
          "KEEP",
          `worktree ${wt} [x] PRs unknown: no remote · no commits (nothing to land) · processes: 1 node · ended delegate record`,
        ],
      ]);
    }),
  );
});

describe("remove", () => {
  it.effect("discards ignored files including .scratch and quietly keeps the squash branch", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      squashIntoMain(repo);
      mkdirSync(join(wt, ".devenv", "state"), { recursive: true });
      writeFileSync(join(wt, ".devenv", "state", "x"), "x");
      mkdirSync(join(wt, ".scratch"), { recursive: true });
      writeFileSync(join(wt, ".scratch", "REPORT.md"), "report\n");
      const cfg = yield* config(track(tempDir()));
      const fake = gitAndFake(fakes());
      const lines = yield* withProc(
        Effect.flatMap(context(cfg, [repo], [], []), (ctx) => removeMany(cfg, [wt], ctx, STOP)),
        fake.layer,
      );
      expect(lines[0]).toBe(`removed worktree ${wt}`);
      expect(lines[1]).toBe("  dropped build output: .devenv");
      expect(lines[2]).toBe("  discarded ignored files: .scratch");
      expect(lines[3]).toBe(`  kept branch x ${g(repo, "rev-parse", "--short", "x")}`);
      expect(lines.at(-1)).toBe("removed 1 of 1");
      expect(existsSync(wt)).toBe(false);
      expect(existsSync(join(repo, ".scratch", "parked", "x"))).toBe(false);
      expect(g(repo, "branch", "--list", "x")).toBe("x");
    }),
  );

  it.effect("refuses dirty worktrees even when .scratch is ignored", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      mkdirSync(join(wt, ".scratch"), { recursive: true });
      writeFileSync(join(wt, ".scratch", "REPORT.md"), "keep\n");
      writeFileSync(join(wt, "important.txt"), "keep\n");
      const cfg = yield* config(track(tempDir()));
      const fake = gitAndFake(fakes());
      const lines = yield* withProc(
        Effect.flatMap(context(cfg, [repo], [], []), (ctx) => removeMany(cfg, [wt], ctx, STOP)),
        fake.layer,
      );
      expect(lines[0]?.startsWith(`kept ${wt}: ASK,`)).toBe(true);
      expect(lines.at(-1)?.startsWith("removed 0 of 1; 1 kept because: ")).toBe(true);
      expect(existsSync(wt)).toBe(true);
    }),
  );

  it.effect("deletes a fast-forwarded branch with -d and leaves a GIT_DIR decoy untouched", () =>
    Effect.gen(function* () {
      const decoy = track(initRepo());
      const { repo, wt } = repoWithWorktree();
      g(repo, "merge", "-q", "--ff-only", "x");
      const cfg = yield* config(track(tempDir()));
      const fake = gitAndFake(fakes());
      const saved = process.env.GIT_DIR;
      process.env.GIT_DIR = join(decoy, ".git");
      let lines: string[] = [];
      try {
        lines = yield* withProc(
          Effect.flatMap(context(cfg, [repo], [], []), (ctx) => removeMany(cfg, [wt], ctx, STOP)),
          fake.layer,
        );
      } finally {
        if (saved === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = saved;
      }
      expect(lines.some((line) => line.startsWith("  deleted branch x "))).toBe(true);
      expect(g(decoy, "rev-list", "--count", "HEAD")).toBe("1");
      expect(g(decoy, "worktree", "list").split("\n").length).toBe(1);
    }),
  );
});

const snapshot = (
  checkout: string,
  dirty: string[] | undefined = [],
): RemoteSweepWire["checkouts"][number] => ({
  checkout,
  bases: ["main"],
  error: undefined,
  worktrees: [
    { path: checkout, branch: "main", head: "base", prunable: false },
    { path: `${checkout}/task`, branch: "task", head: "tip", prunable: false },
  ],
  facts: [
    [
      `${checkout}/task`,
      {
        processPath: `${checkout}/task`,
        exists: true,
        dirty,
        unsaved: 0,
        state: {
          tip: "tip",
          hasCommits: true,
          prs: [],
          prState: undefined,
          prLabel: "",
          landed: "squash",
        },
      },
    ],
  ],
});
const envelope = (wire: RemoteSweepWire): RunOutput =>
  ok(
    JSON.stringify({
      code: 0,
      timed_out: false,
      stderr: "",
      stdout: Buffer.from(JSON.stringify(wire)).toString("base64"),
    }),
  );

describe("remote report batching", () => {
  it.effect("uses one hc exec per machine across multiple recorded checkouts", () =>
    Effect.gen(function* () {
      const repos = [track(initRepo()), track(initRepo())];
      const remotes = [
        { repo: repos[0]!, machine: "fake-remote", checkout: "/remote/one" },
        { repo: repos[1]!, machine: "fake-remote", checkout: "/remote/two" },
        { repo: repos[0]!, machine: "nigelsheldon", checkout: "/remote/three" },
      ];
      const calls: string[] = [];
      const fake = gitAndFake((argv) => {
        if (argv[0] !== "hc" || argv[1] !== "exec") return fakes()(argv);
        const machine = argv[argv.indexOf("--on") + 1]!;
        calls.push(machine);
        return envelope({
          table: { held: [], ps: [], core: [] },
          tableError: undefined,
          checkouts: remotes
            .filter((remote) => remote.machine === machine)
            .map((remote) => snapshot(remote.checkout)),
        });
      });
      const rows = yield* withProc(
        report(
          yield* config(track(tempDir())),
          repos,
          { bases: [], keep: [], sizes: false, nowMs: Date.now() },
          remotes,
        ),
        fake.layer,
      );
      expect(calls).toEqual(["fake-remote", "nigelsheldon"]);
      expect(
        rows
          .filter((row) => row.text.startsWith("worktree "))
          .map((row) => [row.path, row.verdict]),
      ).toEqual([
        ["fake-remote:/remote/one/task", "SAFE"],
        ["nigelsheldon:/remote/three/task", "SAFE"],
        ["fake-remote:/remote/two/task", "SAFE"],
      ]);
    }),
  );

  it.effect("keeps failed Git facts unknown without retrying remote calls", () =>
    Effect.gen(function* () {
      const repo = track(initRepo());
      let calls = 0;
      const wire = snapshot("/remote/one");
      wire.facts[0]![1].dirty = undefined;
      const unknown = gitAndFake((argv) => {
        if (argv[0] !== "hc" || argv[1] !== "exec") return fakes()(argv);
        calls++;
        return envelope({
          table: { held: [], ps: [], core: [] },
          tableError: undefined,
          checkouts: [wire],
        });
      });
      const rows = yield* withProc(
        report(
          yield* config(track(tempDir())),
          [repo],
          { bases: [], keep: [], sizes: false, nowMs: Date.now() },
          [{ repo, machine: "fake-remote", checkout: "/remote/one" }],
        ),
        unknown.layer,
      );
      expect(calls).toBe(1);
      expect(
        rows.filter((row) => row.text.startsWith("worktree ")).map((row) => row.verdict),
      ).toEqual(["ASK"]);
    }),
  );

  it.effect("keeps remote worktrees when the machine's process table is unreadable", () =>
    Effect.gen(function* () {
      const repo = track(initRepo());
      let calls = 0;
      const fake = gitAndFake((argv) => {
        if (argv[0] !== "hc" || argv[1] !== "exec") return fakes()(argv);
        calls++;
        return envelope({
          table: undefined,
          tableError: "lsof denied",
          checkouts: [snapshot("/remote/one")],
        });
      });
      const rows = yield* withProc(
        report(
          yield* config(track(tempDir())),
          [repo],
          { bases: [], keep: [], sizes: false, nowMs: Date.now() },
          [{ repo, machine: "fake-remote", checkout: "/remote/one" }],
        ),
        fake.layer,
      );
      expect(calls).toBe(1);
      expect(
        rows.filter((row) => row.text.startsWith("worktree ")).map((row) => row.verdict),
      ).toEqual(["ASK"]);
    }),
  );

  it.effect("reports a failed machine once per checkout without additional hc exec calls", () =>
    Effect.gen(function* () {
      const repo = track(initRepo());
      let calls = 0;
      const fake = gitAndFake((argv) => {
        if (argv[0] !== "hc" || argv[1] !== "exec") return fakes()(argv);
        calls++;
        return { exitCode: 1, stdout: "", stderr: "machine offline" };
      });
      const rows = yield* withProc(
        report(
          yield* config(track(tempDir())),
          [repo],
          { bases: [], keep: [], sizes: false, nowMs: Date.now() },
          ["one", "two"].map((name) => ({
            repo,
            machine: "fake-remote",
            checkout: `/remote/${name}`,
          })),
        ),
        fake.layer,
      );
      expect(calls).toBe(1);
      expect(
        rows.filter((row) => row.text.includes("did not answer")).map((row) => row.verdict),
      ).toEqual(["INFO", "INFO"]);
      expect(rows.filter((row) => row.text.startsWith("worktree "))).toEqual([]);
    }),
  );
});

describe("read-only report", () => {
  it.effect("persists negative landing verdicts without changing the report", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      const state = track(tempDir());
      const cfg = yield* config(state);
      const answer = fakes();
      let cherryCalls = 0;
      let logCalls = 0;
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            if (argv[0] === "git") {
              if (argv.includes("cherry")) cherryCalls += 1;
              if (argv.includes("log")) logCalls += 1;
              return realProc(process.env).run(argv, options);
            }
            if (isCoreNameRead(argv)) return Effect.succeed(coreStatus(FAKE_CORE));
            return Effect.succeed(answer(argv));
          },
        }),
      );
      const runReport = () =>
        withProc(
          report(cfg, [repo], { bases: [], keep: [], sizes: false, nowMs: Date.now() }),
          // This fake answers lsof, so the scan reads as on macOS on any host.
          Layer.merge(layer, Layer.succeed(Platform, "darwin")),
        );
      const firstRows = yield* runReport();
      const firstCounts = [cherryCalls, logCalls];
      expect(firstCounts[0]).toBeGreaterThan(0);
      expect(firstCounts[1]).toBeGreaterThan(0);
      expect(firstRows.filter((row) => row.path === real(wt)).map((row) => row.verdict)).toEqual([
        "ASK",
      ]);
      const cached = JSON.parse(
        readFileSync(join(state, "landing-verdicts.json"), "utf8"),
      ) as unknown[];
      expect(cached.some((entry) => Array.isArray(entry) && entry[1] === null)).toBe(true);

      const secondRows = yield* runReport();
      expect(secondRows.filter((row) => row.path === real(wt)).map((row) => row.verdict)).toEqual([
        "ASK",
      ]);
      expect([cherryCalls, logCalls]).toEqual(firstCounts);
    }),
  );

  it.effect("leaves the fixture's Git object count unchanged after a squash verdict", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      commitFile(wt, "second.txt", "second\n");
      squashIntoMain(repo);
      const before = g(repo, "count-objects", "-v");
      const rows = yield* worktreeRows(repo);
      expect(rows.map((row) => row.verdict)).toEqual(["SAFE"]);
      expect(rows[0]?.text.includes("on base (squash)")).toBe(true);
      expect(g(repo, "count-objects", "-v")).toBe(before);
    }),
  );
});

describe("prunableBranches", () => {
  it.effect("lists local branch tips contained in a remote or open PR without deleting them", () =>
    Effect.gen(function* () {
      const repo = track(initRepo());
      commitFile(repo, "base.txt", "base\n");
      g(repo, "branch", "backup/restack-run");
      g(repo, "branch", "protect-review-2");
      g(repo, "update-ref", "refs/remotes/origin/main", "refs/heads/main");
      g(repo, "checkout", "-q", "-b", "pr-42-review");
      commitFile(repo, "review.txt", "review\n");
      const prHead = g(repo, "rev-parse", "HEAD");
      const cfg = yield* config(track(tempDir()));
      const fake = gitAndFake(fakes());
      const result = yield* withProc(
        Effect.flatMap(context(cfg, [repo], [], []), (ctx) => {
          const entry = ctx.repos.get(repo);
          if (entry)
            ctx.repos.set(repo, {
              ...entry,
              prs: {
                ok: true,
                repo,
                ref: { host: "github.com", slug: "acme/widgets" },
                kind: "github",
                prs: [
                  {
                    number: 42,
                    url: "",
                    state: "open",
                    headRef: "feature",
                    headSha: prHead,
                    base: "main",
                    checks: "none",
                    review: "none",
                  },
                ],
              },
            });
          return prunableBranches(repo, ctx);
        }),
        fake.layer,
      );
      expect(result.map(({ branch, containedBy }) => [branch, containedBy])).toEqual([
        ["backup/restack-run", "origin/main"],
        ["pr-42-review", "PR #42"],
        ["protect-review-2", "origin/main"],
      ]);
      expect(g(repo, "branch", "--list", "backup/restack-run")).toBe("backup/restack-run");
    }),
  );
});

describe("pruneBranches", () => {
  it.effect("lists a squash-landed branch and keeps it when -d refuses", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      squashIntoMain(repo);
      g(repo, "worktree", "remove", wt);
      const cfg = yield* config(track(tempDir()));
      const fake = gitAndFake(fakes());
      const run = (branches: string[], list: boolean) =>
        withProc(
          Effect.flatMap(context(cfg, [repo], [], []), (ctx) =>
            pruneBranches(repo, branches, list, ctx),
          ),
          fake.layer,
        );
      const rows = yield* withProc(
        report(cfg, [repo], { bases: [], keep: [], sizes: false, nowMs: Date.now() }),
        fake.layer,
      );
      expect(rows.map((row) => [row.verdict, row.text])).toEqual([
        ["INFO", `1 landed branches kept in ${repo}`],
        ["INFO", `PRs for ${repo} unknown: no remote`],
      ]);
      const listed = yield* run([], true);
      expect(listed.length).toBe(1);
      // One squashed commit carries the same patch as the branch's one commit, so git cherry sees it first.
      expect(listed[0]?.endsWith("on base (rebase)")).toBe(true);
      const deleted = yield* run(["x"], false);
      const sha = g(repo, "rev-parse", "--short", "x");
      expect(deleted).toEqual([`kept x ${sha}: git branch -d refused (on base (rebase))`]);
    }),
  );
});

const endedRecord = (name: string, cwd: string, baseSha: string | null = null) =>
  JSON.stringify({
    name,
    domain: "app",
    session: name,
    cwd,
    ended_at: "2026-11-16T00:00:00Z",
    repo: null,
    branch: null,
    base_sha: baseSha,
  });

const named = (name: string, cwd: string, machine: string) =>
  JSON.stringify({ ...JSON.parse(endedRecord(name, cwd)), machine });

describe("pruneEnded", () => {
  it.effect("prunes records whose folder is gone, PRs or not", () =>
    Effect.gen(function* () {
      const state = track(tempDir());
      mkdirSync(join(state, "ended"), { recursive: true });
      writeFileSync(join(state, "ended", "gone.json"), endedRecord("gone", "/nonexistent/folder"));
      writeFileSync(join(state, "ended", "here.json"), endedRecord("here", state));
      const lines = yield* withProc(pruneEnded(yield* config(state)));
      expect(lines).toEqual(["pruned 1 of 2 ended records whose folder is gone", "  gone"]);
      expect(existsSync(join(state, "ended", "here.json"))).toBe(true);
    }),
  );

  it.effect(
    "keeps a remote record whose machine does not answer, and judges this core's by its disk",
    () =>
      Effect.gen(function* () {
        const state = track(tempDir());
        mkdirSync(join(state, "ended"), { recursive: true });
        writeFileSync(
          join(state, "ended", "local.json"),
          named("local", "/nonexistent/a", "fake-core"),
        );
        const remote = `${hostname()}-remote`;
        writeFileSync(join(state, "ended", "r1.json"), named("r1", "/nonexistent/b", remote));
        writeFileSync(join(state, "ended", "r2.json"), named("r2", "/nonexistent/c", remote));
        const fake = gitAndFake((argv) =>
          argv[1] === "exec"
            ? { exitCode: 1, stdout: "", stderr: "machine fake-remote is not connected" }
            : ok(""),
        );
        const lines = yield* withProc(pruneEnded(yield* config(state)), fake.layer);
        expect(lines).toEqual([
          "pruned 1 of 3 ended records whose folder is gone",
          "  local",
          `  folder unknown, left in place: r1 (${remote} did not answer), r2 (${remote} did not answer)`,
        ]);
        expect(fake.calls.filter((argv) => argv[1] === "exec").length).toBe(1);
        expect(
          ["local", "r1", "r2"].map((name) => existsSync(join(state, "ended", `${name}.json`))),
        ).toEqual([false, true, true]);
      }),
  );
});

/**
 * State holding one ended record for `cwd`; with `coordinateMade`, as `delegate --repo` records it (a creation
 * base), otherwise as for a --cwd or attached delegate (none).
 */
const endedState = (cwd: string, coordinateMade = true): string => {
  const state = track(tempDir());
  mkdirSync(join(state, "ended"), { recursive: true });
  writeFileSync(
    join(state, "ended", "fix-a.json"),
    endedRecord("fix-a", cwd, coordinateMade ? g(cwd, "rev-parse", "HEAD~1") : null),
  );
  return state;
};

describe("ended delegate processes", () => {
  it.effect("removes a landed worktree after stopping the processes its ended delegate left", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      squashIntoMain(repo);
      const machine = processMachine(
        [
          { pid: 20, ppid: 1, args: "sh -c pnpm dev", cwd: real(wt) },
          { pid: 21, ppid: 20, args: "node wrangler dev", cwd: join(real(wt), "apps") },
        ],
        {},
        fakes(),
      );
      const cfg = yield* config(endedState(wt));
      const fake = gitAndFake(machine.answer);
      const rows = yield* withProc(
        report(cfg, [repo], { bases: [], keep: [], sizes: false, nowMs: Date.now() }),
        fake.layer,
      );
      expect(
        rows.filter((row) => row.path === real(wt)).map((row) => [row.verdict, row.text]),
      ).toEqual([
        [
          "SAFE",
          `worktree ${real(wt)} [x] PRs unknown: no remote · on base (rebase) · ended delegate's processes, sweep remove stops them: 20 sh; 21 node · ended delegate record`,
        ],
      ]);
      const lines = yield* withProc(
        Effect.flatMap(context(cfg, [repo], [], []), (ctx) => removeMany(cfg, [wt], ctx, STOP)),
        fake.layer,
      );
      expect(lines.slice(0, 3)).toEqual([
        `removed worktree ${real(wt)}`,
        "  stopped 20 sh -c pnpm dev",
        "  stopped 21 node wrangler dev",
      ]);
      expect(machine.kills).toEqual([["kill", "-TERM", "20", "21"]]);
      expect(existsSync(wt)).toBe(false);
    }),
  );

  it.effect("still asks about a process a live terminal runs in an ended delegate's worktree", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      squashIntoMain(repo);
      const machine = processMachine(
        [
          { pid: 5, ppid: 1, args: HOLD, cwd: "/" },
          { pid: 60, ppid: 5, args: "sh preview", cwd: real(wt) },
        ],
        {},
        fakes(),
      );
      const cfg = yield* config(endedState(wt));
      const fake = gitAndFake((argv) => {
        const out = machine.answer(argv);
        return argv[0] === "lsof"
          ? { ...out, stdout: out.stdout.replace(/^c\/Users\/u\/.*$/m, "cherdr-core") }
          : out;
      });
      const lines = yield* withProc(
        Effect.flatMap(context(cfg, [repo], [], []), (ctx) => removeMany(cfg, [wt], ctx, STOP)),
        fake.layer,
      );
      expect(lines[0]).toBe(
        `kept ${real(wt)}: ASK, [x] PRs unknown: no remote · on base (rebase) · processes: 60 sh · ended delegate record`,
      );
      expect(machine.kills).toEqual([]);
      expect(existsSync(wt)).toBe(true);
    }),
  );

  it.effect(
    "still asks about an orphan unless coordinate made the worktree for a delegate that ended",
    () =>
      Effect.gen(function* () {
        for (const state of [() => track(tempDir()), (wt: string) => endedState(wt, false)]) {
          const { repo, wt } = repoWithWorktree();
          squashIntoMain(repo);
          const machine = processMachine(
            [{ pid: 20, ppid: 1, args: "pnpm dev", cwd: real(wt) }],
            {},
            fakes(),
          );
          const cfg = yield* config(state(wt));
          const fake = gitAndFake(machine.answer);
          const lines = yield* withProc(
            Effect.flatMap(context(cfg, [repo], [], []), (ctx) => removeMany(cfg, [wt], ctx, STOP)),
            fake.layer,
          );
          expect(lines[0]?.startsWith(`kept ${real(wt)}: ASK,`)).toBe(true);
          expect(lines[0]?.includes("processes: 20 pnpm")).toBe(true);
          expect(machine.kills).toEqual([]);
          expect(existsSync(wt)).toBe(true);
        }
      }),
  );

  it.effect("keeps the worktree when a process outlives SIGKILL", () =>
    Effect.gen(function* () {
      const { repo, wt } = repoWithWorktree();
      squashIntoMain(repo);
      const machine = processMachine(
        [{ pid: 20, ppid: 1, args: "bun stubborn.ts", cwd: real(wt) }],
        { TERM: [20], KILL: [20] },
        fakes(),
      );
      const cfg = yield* config(endedState(wt));
      const fake = gitAndFake(machine.answer);
      const lines = yield* withProc(
        Effect.flatMap(context(cfg, [repo], [], []), (ctx) => removeMany(cfg, [wt], ctx, STOP)),
        fake.layer,
      );
      expect(lines.slice(0, 2)).toEqual([
        `kept ${real(wt)}: 1 of its ended delegate's processes still run`,
        "  could not stop 20 bun stubborn.ts: still running after SIGKILL",
      ]);
      expect(existsSync(wt)).toBe(true);
    }),
  );

  it.effect("signals only an ended delegate's own processes in its deleted folder", () =>
    Effect.gen(function* () {
      const { gone, found, rows, fake } = yield* deletedFolderRows(
        "p20\ncnode\nfcwd\nn<gone>\np30\ncnode\nfcwd\nn<gone>\np31\nczsh\nfcwd\nn/\n",
        ps([
          [20, 1, "node dev"],
          [31, 1, "zsh"],
          [30, 31, "node other"],
        ]),
        "fix-a",
      );
      expect(rows).toEqual([
        [
          "SAFE",
          `processes in deleted folder ${gone}: 20 node, 30 node · stop them: kill 20 30 · an ended delegate's: sweep remove --all-safe stops them`,
        ],
      ]);
      const lines = yield* withProc(stopDeletedFolders(found, STOP), fake.layer);
      expect(lines).toEqual([
        `ended delegate's processes in deleted folder ${gone}:`,
        "  could not stop 20 node dev: still running after SIGKILL",
      ]);
      expect(fake.calls.filter((argv) => argv[0] === "kill")).toEqual([
        ["kill", "-TERM", "20"],
        ["kill", "-KILL", "20"],
      ]);
    }),
  );
});
