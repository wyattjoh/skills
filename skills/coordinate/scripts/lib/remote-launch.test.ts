import { describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { cleanGitEnv } from "./git-env.ts";
import { commitFile, g, initRepo, tempDir, failureIn } from "./fixture.ts";
import { fakeProc, Proc, type RunOutput, SpawnError } from "./proc.ts";
import { Refused } from "./fleet.ts";
import { preflightRemote, remoteBrief, remoteProc, remoteWorktree } from "./remote-launch.ts";

// A local Proc that answers `hc exec --on <m> --json ... -- argv` by running argv here, as hc does
// on the machine, and printing hc's JSON result.
const hereAsRemote: Proc["Service"] = {
  run: (argv) =>
    Effect.sync((): RunOutput => {
      const command = argv.slice(argv.indexOf("--") + 1);
      const done = Bun.spawnSync(command, {
        env: cleanGitEnv(process.env),
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          code: done.exitCode,
          stdout: done.stdout.toString("base64"),
          stderr: done.stderr.toString("base64"),
          timed_out: false,
        }),
        stderr: "",
      };
    }),
};

describe("remoteBrief", () => {
  it("runs the generated file-backed finding flow without interpreting Markdown shell syntax", () => {
    const dir = tempDir();
    try {
      const helper = join(dir, "outbox.ts");
      const detailFile = join(dir, "finding-detail.md");
      const outbox = join(dir, "OUTBOX.jsonl");
      const markdown =
        "**What** preserve `literal` and $(printf unsafe) exactly.\n**Where** a\n**Why it matters** b\n**Suggested fix** c\n";
      const helperSource = readFileSync(new URL("../outbox.ts", import.meta.url), "utf8");
      writeFileSync(helper, helperSource);
      writeFileSync(detailFile, markdown);

      const make = Bun.spawnSync(
        ["bun", helper, "finding", "issue", "test", "--detail-file", detailFile],
        { env: process.env, stdout: "pipe", stderr: "pipe" },
      );
      expect(make.exitCode).toBe(0);
      const line = make.stdout.toString().trimEnd();
      const validate = Bun.spawnSync(["bun", helper, "validate", line], {
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(validate.exitCode).toBe(0);
      writeFileSync(outbox, `${line}\n`);
      expect(JSON.parse(readFileSync(outbox, "utf8")).detailMarkdown).toBe(markdown);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("instructs the delegate to create, validate, then append using the installed helper", () => {
    const brief = remoteBrief(
      "# Task\n",
      "fake-remote",
      "/w/.scratch/OUTBOX.jsonl",
      "/w/.scratch/outbox.ts",
    );
    expect(brief).toContain("which has no coordinate CLI");
    expect(brief).toContain(
      "The helper is self-contained at `/w/.scratch/outbox.ts`; it was copied into this worktree by the remote launch.",
    );
    expect(brief).toContain("Write finding Markdown to a file with your file-writing tool");
    expect(brief).toContain(
      "detail_file=.scratch/finding-detail.md; line=$(bun '/w/.scratch/outbox.ts' finding issue '<title>' --detail-file \"$detail_file\" --path '<path>')",
    );
    expect(brief).toContain(
      "Backticks and shell substitutions in the Markdown are read literally from the file.",
    );
    expect(brief).toContain("bun '/w/.scratch/outbox.ts' validate \"$line\" && printf");
    expect(brief).toContain(">> '/w/.scratch/OUTBOX.jsonl'");
    expect(brief.indexOf('validate "$line"')).toBeLessThan(brief.indexOf(">>"));
  });

  it("adds the item's id to finding commands when the brief is filed under an item", () => {
    const brief = remoteBrief(
      "# Task\n",
      "fake-remote",
      "/w/.scratch/OUTBOX.jsonl",
      "/w/.scratch/outbox.ts",
      "i123",
    );
    expect(brief).toContain("--detail-file \"$detail_file\" --from 'i123' --path '<path>'");
  });

  it("leaves the source option out when the brief has no item", () => {
    const brief = remoteBrief(
      "# Task\n",
      "fake-remote",
      "/w/.scratch/OUTBOX.jsonl",
      "/w/.scratch/outbox.ts",
    );
    expect(brief).toContain("--detail-file \"$detail_file\" --path '<path>'");
  });
});

describe("remoteProc", () => {
  it.effect("runs in the working folder there and returns the program's exit code and output", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      yield* Effect.gen(function* () {
        const out = yield* remoteProc("fake-remote", hereAsRemote).run(
          ["sh", "-c", "pwd; exit 3"],
          {
            cwd: dir,
            env: undefined,
            timeoutMs: 10_000,
          },
        );
        expect(out).toEqual({ exitCode: 3, stdout: `${dir}\n`, stderr: "" });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect("fails naming the working folder when it is missing there, unlike a git failure", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      yield* Effect.gen(function* () {
        const missing = join(dir, "gone");
        const failure = yield* remoteProc("fake-remote", hereAsRemote)
          .run(["git", "status"], { cwd: missing, env: undefined, timeoutMs: 10_000 })
          .pipe(Effect.flip);
        expect([failure instanceof SpawnError, failure.message]).toEqual([
          true,
          `working folder ${missing} does not exist on fake-remote`,
        ]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );
});

// A machine whose login PATH holds only the named tools (a stand-in harness among them): `hc exec`
// runs the preflight script here with that PATH, so its own checks decide.
const machineWith = (
  dir: string,
  tools: readonly string[],
  options: { os?: string; failGitVersion?: boolean } = {},
) => {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const tool of tools) {
    if (tool === "uname") {
      writeFileSync(
        join(bin, tool),
        `#!/bin/sh\necho ${options.os ?? (process.platform === "darwin" ? "Darwin" : "Linux")}\n`,
        { mode: 0o755 },
      );
      continue;
    }
    if (tool === "git" && options.failGitVersion) {
      writeFileSync(
        join(bin, tool),
        '#!/bin/sh\n[ "$1" = --version ] && exit 1\nexec /usr/bin/git "$@"\n',
        { mode: 0o755 },
      );
      continue;
    }
    if (tool === "lsof") {
      writeFileSync(join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
      continue;
    }
    if (tool === "claude") {
      writeFileSync(join(bin, tool), "#!/bin/sh\n", { mode: 0o755 });
      continue;
    }
    const found = Bun.which(tool);
    if (found !== null) symlinkSync(found, join(bin, tool));
  }
  return fakeProc((argv) => {
    const script = argv.at(-1) ?? "";
    const done = Bun.spawnSync(["/bin/sh", "-c", script], {
      env: { PATH: bin, HOME: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: done.exitCode, stdout: done.stdout.toString(), stderr: "" };
  });
};

const BASE_TOOLS = [
  "base64",
  "fold",
  "split",
  "mktemp",
  "shasum",
  "ps",
  "bun",
  "uname",
  "tr",
  "sed",
  "sleep",
  "wc",
  "cut",
  "tail",
  "dirname",
  "mkdir",
];
// Preflight mirrors the local host's supported process-scan requirements.
const linuxRequirement = existsSync("/proc/self")
  ? ""
  : ", and Linux /proc, which the process scan reads";

// Runs remoteWorktree's script here, as hc exec would on the machine.
const worktreeProc = () =>
  fakeProc((argv) => {
    const script = argv.at(-1) ?? "";
    const result = Bun.spawnSync(["/bin/sh", "-c", script], {
      env: cleanGitEnv(process.env),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  });

const makeRemoteWorktree = (checkout: string, base?: string, localSha?: string) => {
  const fake = worktreeProc();
  return remoteWorktree("fake-remote", {
    checkout,
    name: "fix-a",
    branch: "wyattjoh/fix-a",
    base,
    localSha,
  }).pipe(Effect.provide(fake.layer));
};

// A checkout cloned from a fresh upstream, then left behind by one upstream commit.
const behindCheckout = () => {
  const upstream = initRepo();
  const oldSha = g(upstream, "rev-parse", "HEAD");
  const checkout = tempDir("coordinate-remote-checkout-");
  g(checkout, "clone", "-q", upstream, ".");
  g(checkout, "config", "core.excludesFile", "/dev/null");
  commitFile(upstream, "new.txt", "new\n");
  return { upstream, checkout, oldSha, newSha: g(upstream, "rev-parse", "HEAD") };
};

describe("remoteWorktree", () => {
  it.effect("prefers a local default branch that is ahead of origin", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      yield* Effect.gen(function* () {
        const remoteSha = g(repo, "rev-parse", "HEAD");
        commitFile(repo, "default.txt", "default\n");
        const defaultSha = g(repo, "rev-parse", "HEAD");
        g(repo, "update-ref", "refs/remotes/origin/main", remoteSha);
        g(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        g(repo, "switch", "-c", "feature");
        commitFile(repo, "feature.txt", "feature\n");

        const made = yield* makeRemoteWorktree(repo);
        expect(made).toEqual({
          cwd: join(repo, ".claude", "worktrees", "fix-a"),
          baseSha: defaultSha,
          base: "main",
          remoteSha: undefined,
          excluded: true,
        });
        expect(g(made.cwd, "rev-parse", "HEAD")).toBe(defaultSha);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(repo, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect("resolves an explicit base from origin when its local branch is missing", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      yield* Effect.gen(function* () {
        const expected = g(repo, "rev-parse", "HEAD");
        g(repo, "update-ref", "refs/remotes/origin/v3", expected);

        const made = yield* makeRemoteWorktree(repo, "v3");
        expect(made).toEqual({
          cwd: join(repo, ".claude", "worktrees", "fix-a"),
          baseSha: expected,
          base: "origin/v3",
          remoteSha: undefined,
          excluded: true,
        });
        expect(g(made.cwd, "rev-parse", "HEAD")).toBe(expected);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(repo, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect(
    "falls back to the origin default ref before main when its local branch is missing",
    () =>
      Effect.gen(function* () {
        const repo = initRepo();
        yield* Effect.gen(function* () {
          const mainSha = g(repo, "rev-parse", "HEAD");
          commitFile(repo, "origin-default.txt", "origin default\n");
          const remoteSha = g(repo, "rev-parse", "HEAD");
          g(repo, "switch", "-c", "feature");
          g(repo, "update-ref", "refs/heads/main", mainSha);
          g(repo, "update-ref", "refs/remotes/origin/stable", remoteSha);
          g(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable");

          const made = yield* makeRemoteWorktree(repo);
          expect(made).toEqual({
            cwd: join(repo, ".claude", "worktrees", "fix-a"),
            baseSha: remoteSha,
            base: "origin/stable",
            remoteSha: undefined,
            excluded: true,
          });
          expect(g(made.cwd, "rev-parse", "HEAD")).toBe(remoteSha);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(repo, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect("starts from a pinned commit when the named base is absent", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      yield* Effect.gen(function* () {
        const sha = g(repo, "rev-parse", "HEAD");
        const made = yield* makeRemoteWorktree(repo, "review-branch", sha);
        expect(made).toEqual({
          cwd: join(repo, ".claude", "worktrees", "fix-a"),
          baseSha: sha,
          base: "review-branch",
          remoteSha: undefined,
          excluded: true,
        });
        expect(g(made.cwd, "rev-parse", "HEAD")).toBe(sha);
      }).pipe(Effect.ensuring(Effect.sync(() => rmSync(repo, { recursive: true, force: true }))));
    }),
  );

  it.effect("starts from its own base when that matches the local base commit", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      yield* Effect.gen(function* () {
        const sha = g(repo, "rev-parse", "HEAD");

        const made = yield* makeRemoteWorktree(repo, undefined, sha);
        expect(made).toEqual({
          cwd: join(repo, ".claude", "worktrees", "fix-a"),
          baseSha: sha,
          base: "main",
          remoteSha: undefined,
          excluded: true,
        });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(repo, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect(
    "fetches and starts from the local base commit when the checkout's base is behind",
    () =>
      Effect.gen(function* () {
        const { upstream, checkout, oldSha, newSha } = behindCheckout();
        yield* Effect.gen(function* () {
          const made = yield* makeRemoteWorktree(checkout, undefined, newSha);
          expect(made).toEqual({
            cwd: join(checkout, ".claude", "worktrees", "fix-a"),
            baseSha: newSha,
            base: "main",
            remoteSha: oldSha,
            excluded: true,
          });
          expect(g(made.cwd, "rev-parse", "HEAD")).toBe(newSha);
          // The fetch moves only origin's refs: the checkout's branch and working tree stay put.
          expect(g(checkout, "rev-parse", "main")).toBe(oldSha);
          expect(g(checkout, "rev-parse", "HEAD")).toBe(oldSha);
          expect(g(checkout, "status", "--porcelain", "--untracked-files=no")).toBe("");
          expect(g(checkout, "rev-parse", "origin/main")).toBe(newSha);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(upstream, { recursive: true, force: true });
              rmSync(checkout, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect(
    "refuses with both commits when the local base is missing there even after a fetch",
    () =>
      Effect.gen(function* () {
        const { upstream, checkout, oldSha } = behindCheckout();
        const local = initRepo();
        yield* Effect.gen(function* () {
          commitFile(local, "unpushed.txt", "unpushed\n");
          const localSha = g(local, "rev-parse", "HEAD");

          const failure = yield* failureIn(
            remoteWorktree("fake-remote", {
              checkout,
              name: "fix-a",
              branch: "wyattjoh/fix-a",
              base: undefined,
              localSha,
            }),
            worktreeProc().layer,
          );
          expect(failure).toEqual(
            new Refused({
              message: `main in ${checkout} on fake-remote is at ${oldSha}, but the local base is ${localSha}, which fake-remote lacks even after a fetch; update the checkout on fake-remote (push the local base, or fetch it there), or pick another machine with --machine`,
            }),
          );
          expect(existsSync(join(checkout, ".claude", "worktrees", "fix-a"))).toBe(false);
          expect(g(checkout, "rev-parse", "main")).toBe(oldSha);
          expect(g(checkout, "branch", "--list", "wyattjoh/fix-a")).toBe("");
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(upstream, { recursive: true, force: true });
              rmSync(checkout, { recursive: true, force: true });
              rmSync(local, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect("says so when the fetch there fails", () =>
    Effect.gen(function* () {
      const { upstream, checkout, oldSha } = behindCheckout();
      const local = initRepo();
      yield* Effect.gen(function* () {
        commitFile(local, "unpushed.txt", "unpushed\n");
        rmSync(upstream, { recursive: true, force: true });
        const localSha = g(local, "rev-parse", "HEAD");

        const failure = yield* failureIn(
          remoteWorktree("fake-remote", {
            checkout,
            name: "fix-a",
            branch: "wyattjoh/fix-a",
            base: undefined,
            localSha,
          }),
          worktreeProc().layer,
        );
        expect(failure).toEqual(
          new Refused({
            message: `main in ${checkout} on fake-remote is at ${oldSha}, but the local base is ${localSha}, which fake-remote lacks and could not fetch from origin; update the checkout on fake-remote (push the local base, or fetch it there), or pick another machine with --machine`,
          }),
        );
        expect(existsSync(join(checkout, ".claude", "worktrees", "fix-a"))).toBe(false);
        expect(g(checkout, "rev-parse", "main")).toBe(oldSha);
        expect(g(checkout, "branch", "--list", "wyattjoh/fix-a")).toBe("");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(upstream, { recursive: true, force: true });
            rmSync(checkout, { recursive: true, force: true });
            rmSync(local, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );
});

describe("preflightRemote", () => {
  it.effect(
    "passes a machine with the harness, git and the base tools, unless its process scan is unavailable",
    () =>
      Effect.gen(function* () {
        const dir = tempDir();
        yield* Effect.gen(function* () {
          const repo = initRepo();
          const fake = machineWith(dir, ["claude", "git", "readlink", ...BASE_TOOLS], {
            os: "Linux",
          });
          const got = yield* failureIn(preflightRemote("fake-remote", "claude", repo), fake.layer);
          rmSync(repo, { recursive: true, force: true });
          expect(got === "no failure" ? got : got.message).toBe(
            linuxRequirement === ""
              ? "no failure"
              : `fake-remote lacks Linux /proc, which the process scan reads; setting up fake-remote belongs to fake-remote's own domain, so file it there`,
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(dir, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect("accepts Darwin when lsof is available", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      yield* Effect.gen(function* () {
        const repo = initRepo();
        const fake = machineWith(dir, ["claude", "git", "id", "lsof", ...BASE_TOOLS], {
          os: "Darwin",
        });
        const got = yield* failureIn(preflightRemote("mac", "claude", repo), fake.layer);
        expect(got).toBe("no failure");
        rmSync(repo, { recursive: true, force: true });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect("refuses a missing process-scan command under an actual reduced PATH", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      yield* Effect.gen(function* () {
        const fake = machineWith(dir, ["claude", "git", ...BASE_TOOLS], { os: "Linux" });
        const failure = yield* failureIn(preflightRemote("reduced", "claude", dir), fake.layer);
        expect(failure === "no failure" ? failure : failure.message).toContain(
          "reduced lacks readlink on its login PATH",
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect("refuses unsupported operating systems", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      yield* Effect.gen(function* () {
        const repo = initRepo();
        const fake = machineWith(dir, ["claude", "git", "uname", ...BASE_TOOLS], {
          os: "FreeBSD",
        });
        const failure = yield* failureIn(preflightRemote("other", "claude", repo), fake.layer);
        expect(failure === "no failure" ? failure : failure.message).toContain(
          "other lacks a supported OS (Linux or macOS)",
        );
        rmSync(repo, { recursive: true, force: true });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect("refuses git that cannot report its version", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      yield* Effect.gen(function* () {
        const repo = initRepo();
        const fake = machineWith(dir, ["claude", "git", "uname", ...BASE_TOOLS], {
          os: "Linux",
          failGitVersion: true,
        });
        const failure = yield* failureIn(preflightRemote("broken", "claude", repo), fake.layer);
        expect(failure === "no failure" ? failure : failure.message).toContain(
          "a working git --version",
        );
        rmSync(repo, { recursive: true, force: true });
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect("refuses naming every base tool fetch and the process scan need", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      yield* Effect.gen(function* () {
        const fake = machineWith(dir, ["claude", "git", "uname"], { os: "Linux" });
        const failure = yield* failureIn(preflightRemote("fake-remote", "claude", dir), fake.layer);
        expect(failure === "no failure" ? failure : failure.message).toBe(
          `fake-remote lacks base64, fold, split, mktemp, ps, bun, tr, sed, sleep, wc, cut, tail, dirname, mkdir, sha256sum or shasum, and readlink on its login PATH${linuxRequirement}; setting up fake-remote belongs to fake-remote's own domain, so file it there`,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(dir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );
});
