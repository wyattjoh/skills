import { afterAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "./lib/cli-fixture.ts";
import {
  cliEnv,
  eachBackend,
  FINDING_DETAIL,
  g,
  initRepo,
  readState,
  stateSnapshot,
  tempDir,
  writeState,
} from "./lib/fixture.ts";
import { keys } from "./lib/state-store.ts";

const made: string[] = [];
// Every page goes under a fixture's temp dir; a wiki path that resolved to "" once wrote pages
// into the checkout running the tests, so the file ends by checking that dir is unchanged.
const runDir = process.cwd();
const runDirBefore = readdirSync(runDir).toSorted();
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
  const added = readdirSync(runDir)
    .filter((name) => !runDirBefore.includes(name))
    .toSorted();
  if (added.length > 0) throw new Error(`wiki tests wrote into ${runDir}: ${added.join(", ")}`);
});

type Result = { exit: number; stdout: string; stderr: string };

const sandbox = (domain = "app") => {
  const state = tempDir("coordinate-wiki-cli-");
  made.push(state);
  const env = cliEnv(state, { "fleet.role": "coordinator", "fleet.domain": domain });
  const run = (args: string[]) =>
    Effect.map(cli(args, env), ({ exit, stdout, stderr }) => ({ exit, stdout, stderr }));
  return { state, env, run };
};

const log = (dir: string): string[] => g(dir, "log", "--format=%s").split("\n");

/**
 * Create the app wiki through the CLI, failing the test unless it answers with the wiki under the
 * sandbox's state dir, so pages are never written against an empty path (the cwd).
 */
const appWiki = ({
  state,
  run,
}: {
  state: string;
  run: (args: string[]) => Effect.Effect<Result>;
}) =>
  Effect.gen(function* () {
    const wiki = join(state, "wiki", "app");
    expect(yield* run(["wiki", "path"])).toEqual({ exit: 0, stdout: `${wiki}\n`, stderr: "" });
    return wiki;
  });

describe("coordinate domain names at the CLI boundary", () => {
  it.effect("refuses a domain with a path separator for wiki path and backlog show", () =>
    Effect.gen(function* () {
      const { state, run } = sandbox();
      const refusal = "refused: ../evil is not a domain name: lowercase letters, digits, . _ -\n";
      expect(yield* run(["wiki", "path", "--domain", "../evil"])).toEqual({
        exit: 1,
        stdout: "",
        stderr: refusal,
      });
      expect(yield* run(["backlog", "show", "--domain", "../evil"])).toEqual({
        exit: 1,
        stdout: "",
        stderr: refusal,
      });
      expect(readdirSync(state).includes("evil")).toBe(false);
    }),
  );
});

describe("coordinate wiki path", () => {
  it.effect("creates and git-initializes the domain wiki once and prints its path", () =>
    Effect.gen(function* () {
      const { state, run } = sandbox();
      const first = yield* run(["wiki", "path"]);
      expect(first).toEqual({ exit: 0, stdout: `${state}/wiki/app\n`, stderr: "" });
      const wiki = join(state, "wiki", "app");
      expect(readFileSync(join(wiki, "index.md"), "utf8")).toBe("# app wiki\n");
      expect(readFileSync(join(wiki, ".gitignore"), "utf8")).toBe(".scratch/\n");
      expect(log(wiki)).toEqual(["start the app wiki"]);
      expect((yield* run(["wiki", "path"])).stdout).toBe(`${wiki}\n`);
      expect(log(wiki)).toEqual(["start the app wiki"]);
      expect(JSON.parse((yield* run(["wiki", "path", "--json"])).stdout)).toEqual({
        domain: "app",
        shared: false,
        path: wiki,
      });
    }),
  );

  it.effect("lets only the manager coordinator create the shared wiki", () =>
    Effect.gen(function* () {
      const app = sandbox();
      const refused = yield* app.run(["wiki", "path", "--shared"]);
      expect(refused.exit).toBe(1);
      expect(refused.stderr).toContain(
        `refused: there is no shared wiki at ${app.state}/wiki/_shared yet; only the manager coordinator creates and writes it\n`,
      );
      const manager = sandbox("manager");
      const shared = join(manager.state, "wiki", "_shared");
      expect((yield* manager.run(["wiki", "path", "--shared"])).stdout).toBe(`${shared}\n`);
      expect(log(shared)).toEqual(["start the shared wiki"]);
      expect(readFileSync(join(shared, "index.md"), "utf8")).toBe("# shared wiki\n");
    }),
  );

  it.effect("prints an existing shared wiki's path to any coordinator for reading", () =>
    Effect.gen(function* () {
      const app = sandbox();
      mkdirSync(join(app.state, "wiki", "_shared"), { recursive: true });
      expect(yield* app.run(["wiki", "path", "--shared"])).toEqual({
        exit: 0,
        stdout: `${app.state}/wiki/_shared\n`,
        stderr: "",
      });
    }),
  );
});

const page = (fields: Record<string, unknown>, body: string): string =>
  `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join("\n")}\n---\n\n${body}`;

const fields = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `about ${name}`,
  type: "subsystem",
  created: "2026-11-20",
  updated: "2026-11-21",
  sources: ["item:i1"],
  supersedes: [],
  ...extra,
});

/**
 * A domain whose Boundary owns a repo with an origin remote and `src/a.ts`, and whose wiki exists.
 */
const linted = () =>
  Effect.gen(function* () {
    const box = sandbox();
    const repo = initRepo();
    made.push(repo);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "a.ts"), "export {};\n");
    g(repo, "remote", "add", "origin", "git@github.com:Acme/Widgets.git");
    const root = tempDir("coordinate-wiki-root-");
    made.push(root);
    mkdirSync(join(root, "herdr"));
    writeFileSync(join(root, "herdr", "x.toml"), "");
    expect((yield* box.run(["start", "app"])).exit).toBe(0);
    expect((yield* box.run(["backlog", "boundary", "add", repo])).exit).toBe(0);
    return { ...box, repo, root, wiki: yield* appWiki(box) };
  });

eachBackend("coordinate wiki lint", () => {
  it.effect("passes a wiki whose pages are indexed, linked, dated and covered", () =>
    Effect.gen(function* () {
      const { run, wiki, root } = yield* linted();
      writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[alpha]]\n- [[beta]]\n");
      writeFileSync(
        join(wiki, "alpha.md"),
        page(
          fields("alpha", {
            covers: [
              { repo: "github.com/acme/widgets", globs: ["src/*.ts"] },
              { root, globs: ["herdr/*.toml"] },
            ],
          }),
          "As of 2026-11-21 (abc1234), `watch.ts` polls every 5s. See [[beta]].\n\n```ts\nconst x = 1; // this is code\n```\n",
        ),
      );
      writeFileSync(
        join(wiki, "beta.md"),
        page(fields("beta", { type: "decision" }), "Back to [[alpha|the subsystem]].\n"),
      );
      const clean = yield* run(["wiki", "lint"]);
      expect(clean).toEqual({
        exit: 0,
        stdout: `wiki lint: ${wiki} is clean (2 pages)\n`,
        stderr: "",
      });
      expect(JSON.parse((yield* run(["wiki", "lint", "--json"])).stdout)).toEqual({
        path: wiki,
        pages: 2,
        problems: [],
      });
    }),
  );

  it.effect("reports each problem with an exact message and exits 1", () =>
    Effect.gen(function* () {
      const { state, run, wiki, root } = yield* linted();
      writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[alpha]]\n- [[bad]]\n- [[ghost]]\n");
      writeFileSync(
        join(wiki, "alpha.md"),
        page(
          fields("alpha", {
            covers: [
              { repo: "github.com/acme/widgets", globs: ["src/*.ts", "lib/*.ts"] },
              { repo: "github.com/acme/missing", globs: ["*"] },
              { root, globs: ["nix/*.nix"] },
            ],
          }),
          "# Watcher\n\nThe watcher in `watch.ts` uses a 5s interval.\nSee [[gamma]] and [[nowhere]].\n",
        ),
      );
      writeFileSync(
        join(wiki, "bad.md"),
        page(fields("bad", { type: "rumor", description: "" }), "Text.\n"),
      );
      writeFileSync(join(wiki, "gamma.md"), page(fields("gamma"), "Linked, not indexed.\n"));
      writeFileSync(join(wiki, "delta.md"), page(fields("delta"), "Nobody links here.\n"));
      writeFileSync(join(wiki, "plain.md"), "No frontmatter.\n");
      const claimLine =
        readFileSync(join(wiki, "alpha.md"), "utf8")
          .split("\n")
          .indexOf("The watcher in `watch.ts` uses a 5s interval.") + 1;
      expect(
        (yield* run([
          "finding",
          "add",
          "old thing",
          "--kind",
          "issue",
          "--detail-md",
          FINDING_DETAIL,
        ])).exit,
      ).toBe(0);
      expect(
        (yield* run([
          "finding",
          "add",
          "new thing",
          "--kind",
          "opportunity",
          "--detail-md",
          FINDING_DETAIL,
        ])).exit,
      ).toBe(0);
      const document = readState(state, keys.backlog("app"));
      expect(document.findings[1].createdAt).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
      const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
      document.findings[0].createdAt = old;
      writeState(state, keys.backlog("app"), document);

      const expected = [
        "invalid frontmatter: bad.md: description must be one non-empty line",
        "invalid frontmatter: bad.md: type must be one of decision, problem, subsystem, preference, retro",
        "invalid frontmatter: plain.md: the page does not start with a --- frontmatter block",
        "orphan: delta.md: no page and no index.md entry links to [[delta]]",
        "orphan: plain.md: no page and no index.md entry links to [[plain]]",
        "not in index: gamma.md: index.md does not link to [[gamma]]",
        "broken link: alpha.md: [[nowhere]] names no page",
        "broken link: index.md: [[ghost]] names no page",
        `undated claim: alpha.md:${claimLine}: date it or cite a commit: The watcher in \`watch.ts\` uses a 5s interval.`,
        "covers: alpha.md: github.com/acme/widgets lib/*.ts matches no files",
        `covers: alpha.md: ${root} nix/*.nix matches no files`,
        `stale finding: f1 has been open since ${old.slice(0, 10)}, over 14 days: close or promote it`,
      ];
      const failed = yield* run(["wiki", "lint"]);
      expect(failed).toEqual({
        exit: 1,
        stdout: `${[...expected, `wiki lint: ${expected.length} problems in ${wiki}`].join("\n")}\n`,
        stderr: "",
      });
      const json = yield* run(["wiki", "lint", "--json"]);
      expect(json.exit).toBe(1);
      expect(
        JSON.parse(json.stdout).problems.map(
          (problem: { kind: string; message: string }) => `${problem.kind}: ${problem.message}`,
        ),
      ).toEqual(expected);
    }),
  );
});

eachBackend("coordinate wiki lint --mark", () => {
  it.effect("records the last-lint date only when lint passes, for the domain wiki only", () =>
    Effect.gen(function* () {
      const { state, run, wiki } = yield* linted();
      const clock = join(state, "wiki-lint", "app.json");
      writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[ghost]]\n");
      expect(yield* run(["wiki", "lint", "--mark"])).toEqual({
        exit: 1,
        stdout: `broken link: index.md: [[ghost]] names no page\nwiki lint: 1 problems in ${wiki}\n`,
        stderr: "",
      });
      expect(existsSync(clock)).toBe(false);

      writeFileSync(join(wiki, "index.md"), "# app wiki\n");
      const today = new Date().toISOString().slice(0, 10);
      expect(yield* run(["wiki", "lint", "--mark"])).toEqual({
        exit: 0,
        stdout: `wiki lint: ${wiki} is clean (0 pages)\nrecorded the last lint as ${today}; the watcher's next lint-due is 7 days later\n`,
        stderr: "",
      });
      expect(JSON.parse(readFileSync(clock, "utf8"))).toEqual({ lastLint: today });
      expect(JSON.parse((yield* run(["wiki", "lint", "--mark", "--json"])).stdout)).toEqual({
        path: wiki,
        pages: 0,
        problems: [],
        marked: today,
      });

      mkdirSync(join(state, "wiki", "_shared"), { recursive: true });
      const shared = yield* run(["wiki", "lint", "--mark", "--shared"]);
      expect([shared.exit, shared.stdout]).toEqual([1, ""]);
      expect(shared.stderr).toContain(
        "refused: --mark records the domain wiki's lint clock; run it without --shared\n",
      );
    }),
  );
});

eachBackend("coordinate wiki commit", () => {
  it.effect("refuses lint problems in staged pages and commits once those problems are fixed", () =>
    Effect.gen(function* () {
      const { run, wiki, env } = yield* linted();
      writeFileSync(join(wiki, "alpha.md"), page(fields("alpha"), "First notes.\n"));
      const refused = yield* run(["wiki", "commit", "-m", "add alpha"]);
      expect(refused).toEqual({
        exit: 1,
        stdout: "orphan: alpha.md: no page and no index.md entry links to [[alpha]]\n",
        stderr: `refused: wiki lint found 1 problems in ${wiki}, nothing committed\n`,
      });
      expect(log(wiki)).toEqual(["start the app wiki"]);

      writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[alpha]]\n");
      // A hook inside a linked worktree exports GIT_DIR; the wiki commit must not follow it.
      const decoy = initRepo();
      made.push(decoy);
      const committed = yield* cli(["wiki", "commit", "-m", "add alpha"], {
        ...env,
        GIT_DIR: join(decoy, ".git"),
        GIT_WORK_TREE: decoy,
      });
      const sha = g(wiki, "rev-parse", "--short", "HEAD");
      expect([committed.exit, committed.stdout]).toEqual([
        0,
        `committed ${sha} in ${wiki}: add alpha\n`,
      ]);
      expect(log(wiki)).toEqual(["add alpha", "start the app wiki"]);
      expect(g(wiki, "status", "--porcelain")).toBe("");
      expect(log(decoy)).toEqual(["init"]);

      expect(yield* run(["wiki", "commit", "--message", "again"])).toEqual({
        exit: 0,
        stdout: `nothing to commit in ${wiki}\n`,
        stderr: "",
      });
      writeFileSync(join(wiki, "alpha.md"), page(fields("alpha"), "Second notes.\n"));
      const json = yield* run(["wiki", "commit", "-m", "revise alpha", "--json"]);
      expect([json.exit, JSON.parse(json.stdout)]).toEqual([
        0,
        {
          path: wiki,
          committed: g(wiki, "rev-parse", "--short", "HEAD"),
          problems: [],
          warnings: [],
        },
      ]);
    }),
  );

  it.effect(
    "commits a clean changed page and warns about stale findings and covers on unchanged pages",
    () =>
      Effect.gen(function* () {
        const { state, repo, run, wiki } = yield* linted();
        writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[alpha]]\n- [[beta]]\n");
        writeFileSync(join(wiki, "alpha.md"), page(fields("alpha"), "First notes.\n"));
        writeFileSync(
          join(wiki, "beta.md"),
          page(
            fields("beta", { covers: [{ repo: "github.com/acme/widgets", globs: ["src/*.ts"] }] }),
            "Covered notes.\n",
          ),
        );
        expect((yield* run(["wiki", "commit", "-m", "add both pages"])).exit).toBe(0);
        rmSync(join(repo, "src", "a.ts"));
        expect(
          (yield* run([
            "finding",
            "add",
            "old thing",
            "--kind",
            "issue",
            "--detail-md",
            FINDING_DETAIL,
          ])).exit,
        ).toBe(0);
        const old = "2000-01-01T00:00:00.000Z";
        const document = readState(state, keys.backlog("app"));
        document.findings[0].createdAt = old;
        writeState(state, keys.backlog("app"), document);
        writeFileSync(join(wiki, "alpha.md"), page(fields("alpha"), "Second notes.\n"));

        const warnings = [
          { kind: "covers", message: "beta.md: github.com/acme/widgets src/*.ts matches no files" },
          {
            kind: "stale finding",
            message: "f1 has been open since 2000-01-01, over 14 days: close or promote it",
          },
        ];
        const committed = yield* run(["wiki", "commit", "-m", "revise alpha"]);
        const sha = g(wiki, "rev-parse", "--short", "HEAD");
        expect([committed.exit, committed.stdout]).toEqual([
          0,
          `committed ${sha} in ${wiki}: revise alpha\n`,
        ]);
        expect(log(wiki)).toEqual(["revise alpha", "add both pages", "start the app wiki"]);
        expect(g(wiki, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")).toBe(
          "alpha.md",
        );
        const json = yield* run(["wiki", "commit", "-m", "again", "--json"]);
        expect([json.exit, JSON.parse(json.stdout), json.stderr]).toEqual([
          0,
          { path: wiki, committed: null, problems: [], warnings },
          "",
        ]);
        const lint = yield* run(["wiki", "lint", "--json"]);
        expect([lint.exit, JSON.parse(lint.stdout)]).toEqual([
          1,
          { path: wiki, pages: 2, problems: warnings },
        ]);
        expect(committed.stderr).toBe(
          `${[
            ...warnings.map(({ kind, message }) => `warning: ${kind}: ${message}`),
            `wiki lint: 2 warnings in ${wiki}`,
          ].join("\n")}\n`,
        );
      }),
  );

  it.effect("refuses to delete a page that unchanged pages still link to", () =>
    Effect.gen(function* () {
      const { run, wiki } = yield* linted();
      writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[alpha]]\n- [[beta]]\n");
      writeFileSync(join(wiki, "alpha.md"), page(fields("alpha"), "See [[beta]].\n"));
      writeFileSync(join(wiki, "beta.md"), page(fields("beta"), "Second page.\n"));
      expect((yield* run(["wiki", "commit", "-m", "add both pages"])).exit).toBe(0);
      rmSync(join(wiki, "beta.md"));
      expect(yield* run(["wiki", "commit", "-m", "remove beta"])).toEqual({
        exit: 1,
        stdout:
          "broken link: alpha.md: [[beta]] names no page\nbroken link: index.md: [[beta]] names no page\n",
        stderr: `refused: wiki lint found 2 problems in ${wiki}, nothing committed\n`,
      });
      expect(log(wiki)).toEqual(["add both pages", "start the app wiki"]);
    }),
  );

  it.effect("prints the problems as JSON when lint refuses the commit", () =>
    Effect.gen(function* () {
      const { run, wiki } = yield* linted();
      writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[ghost]]\n");
      const refused = yield* run(["wiki", "commit", "-m", "x", "--json"]);
      expect([refused.exit, JSON.parse(refused.stdout)]).toEqual([
        1,
        {
          path: wiki,
          committed: null,
          problems: [{ kind: "broken link", message: "index.md: [[ghost]] names no page" }],
          warnings: [],
        },
      ]);
    }),
  );

  it.effect("refuses the shared wiki to any coordinator but the manager", () =>
    Effect.gen(function* () {
      const { run, state } = yield* linted();
      mkdirSync(join(state, "wiki", "_shared"), { recursive: true });
      const refused = yield* run(["wiki", "commit", "--shared", "-m", "x"]);
      expect([refused.exit, refused.stdout]).toEqual([1, ""]);
      expect(refused.stderr).toContain(
        'refused: only the manager coordinator writes the shared wiki; request the change as an item in the manager domain: coordinate item add "<change> (from app)" --domain manager\n',
      );
    }),
  );
});

const DELEGATE_TERMINALS = {
  "t-watch": { address: "t-watch", state: "live", status: { state: "working" }, labels: {} },
};

/**
 * A coordinator of app whose domain wiki and shared wiki both hold pages, and whose fake hc answers
 * the new delegate terminal as working, so `delegate` returns at once.
 */
const launching = () =>
  Effect.gen(function* () {
    const state = tempDir("coordinate-wiki-launch-");
    made.push(state);
    const env = cliEnv(
      state,
      { "fleet.role": "coordinator", "fleet.domain": "app" },
      undefined,
      DELEGATE_TERMINALS,
    );
    const run = (args: string[]) =>
      Effect.map(cli(args, env), ({ exit, stdout, stderr }) => ({ exit, stdout, stderr }));
    expect((yield* run(["start", "app"])).exit).toBe(0);
    expect((yield* run(["item", "add", "work"])).exit).toBe(0);
    const wiki = join(state, "wiki", "app");
    const shared = join(state, "wiki", "_shared");
    mkdirSync(wiki, { recursive: true });
    mkdirSync(shared, { recursive: true });
    const firstMessage = (): string => {
      const calls = readFileSync(join(state, "bin", "calls.log"), "utf8").split("\n");
      return calls.find((line) => line.startsWith("run ") && line.includes(" --name fix-")) ?? "";
    };
    return { state, run, wiki, shared, firstMessage };
  });

eachBackend("coordinate delegate WIKI.md", () => {
  it.effect(
    "lists the domain and shared pages covering a --repo delegate's repo beside its brief",
    () =>
      Effect.gen(function* () {
        const { state, run, wiki, shared, firstMessage } = yield* launching();
        const repo = initRepo();
        made.push(repo);
        g(repo, "remote", "add", "origin", "git@github.com:Acme/Widgets.git");
        const root = tempDir("coordinate-wiki-root-");
        made.push(root);
        writeFileSync(
          join(wiki, "alpha.md"),
          page(
            fields("alpha", {
              covers: [
                { repo: "github.com/acme/widgets", globs: ["src/*.ts", "lib/*.ts"] },
                { root, globs: ["herdr/*.toml"] },
              ],
            }),
            "Alpha.\n",
          ),
        );
        writeFileSync(
          join(wiki, "beta.md"),
          page(
            fields("beta", { covers: [{ repo: "github.com/acme/other", globs: ["*"] }] }),
            "B.\n",
          ),
        );
        writeFileSync(join(wiki, "gamma.md"), page(fields("gamma"), "Unscoped.\n"));
        writeFileSync(
          join(shared, "house-style.md"),
          page(
            fields("house-style", {
              type: "preference",
              covers: [{ repo: "https://github.com/acme/widgets.git", globs: ["**/*.md"] }],
            }),
            "Style.\n",
          ),
        );
        const source = join(state, "brief.md");
        writeFileSync(source, "# Brief\n");
        const started = yield* run([
          "delegate",
          "fix-a",
          "--task",
          "fix a",
          "--role",
          "implementer",
          "--repo",
          repo,
          "--harness",
          "claude",
          "--brief",
          source,
          "--item",
          "i1",
          "--no-space",
        ]);
        expect([started.exit, started.stderr]).toEqual([0, ""]);
        const scratch = join(repo, ".claude", "worktrees", "fix-a", ".scratch");
        expect(readFileSync(join(scratch, "WIKI.md"), "utf8")).toBe(
          [
            "# Wiki pages for fix-a",
            "",
            "Pages from the app and shared wikis whose covers name github.com/acme/widgets. Open a page before you change the files its globs match. If a claim looks stale, say so in your report: only the coordinator edits the wiki.",
            "",
            "## app wiki",
            "",
            `- ${join(wiki, "alpha.md")}: about alpha`,
            "  - globs: src/*.ts, lib/*.ts",
            "",
            "## shared wiki",
            "",
            `- ${join(shared, "house-style.md")}: about house-style`,
            "  - globs: **/*.md",
            "",
          ].join("\n"),
        );
        const launched = firstMessage();
        expect(launched.slice(launched.indexOf("Read "))).toBe(
          `Read ${join(scratch, "BRIEF.md")} and do what it says. The wiki pages that cover this work are listed in ${join(scratch, "WIKI.md")}; open the ones your task touches.`,
        );
      }),
  );

  it.effect("matches root covers containing a --cwd delegate's folder for a pi skill start", () =>
    Effect.gen(function* () {
      const { run, wiki, shared, firstMessage } = yield* launching();
      const root = tempDir("coordinate-wiki-root-");
      made.push(root);
      const cwd = join(root, "herdr");
      mkdirSync(cwd);
      writeFileSync(
        join(wiki, "alpha.md"),
        page(
          fields("alpha", {
            covers: [
              { repo: "github.com/acme/widgets", globs: ["src/*.ts"] },
              { root, globs: ["herdr/*.toml"] },
            ],
          }),
          "Alpha.\n",
        ),
      );
      writeFileSync(
        join(wiki, "beta.md"),
        page(fields("beta", { covers: [{ root: join(root, "elsewhere"), globs: ["*"] }] }), "B.\n"),
      );
      writeFileSync(
        join(shared, "infra.md"),
        page(fields("infra", { covers: [{ root: cwd, globs: ["*.toml"] }] }), "I.\n"),
      );
      const started = yield* run([
        "delegate",
        "fix-b",
        "--task",
        "fix b",
        "--role",
        "implementer",
        "--cwd",
        cwd,
        "--harness",
        "pi",
        "--skill",
        "implement",
        "--args",
        "the ticket",
        "--item",
        "i1",
        "--no-space",
      ]);
      expect([started.exit, started.stderr]).toEqual([0, ""]);
      const scratch = join(cwd, ".scratch", "fix-b");
      expect(readFileSync(join(scratch, "WIKI.md"), "utf8")).toBe(
        [
          "# Wiki pages for fix-b",
          "",
          `Pages from the app and shared wikis whose covers name ${cwd}. Open a page before you change the files its globs match. If a claim looks stale, say so in your report: only the coordinator edits the wiki.`,
          "",
          "## app wiki",
          "",
          `- ${join(wiki, "alpha.md")}: about alpha`,
          "  - globs: herdr/*.toml",
          "",
          "## shared wiki",
          "",
          `- ${join(shared, "infra.md")}: about infra`,
          "  - globs: *.toml",
          "",
        ].join("\n"),
      );
      const launched = firstMessage();
      expect(launched.slice(launched.indexOf("/skill:"))).toBe(
        `/skill:implement the ticket The wiki pages that cover this work are listed in ${join(scratch, "WIKI.md")}; open the ones your task touches.`,
      );
    }),
  );

  it.effect("writes no WIKI.md and adds no pointer when no page covers the delegate", () =>
    Effect.gen(function* () {
      const { state, run, wiki, firstMessage } = yield* launching();
      const repo = initRepo();
      made.push(repo);
      writeFileSync(join(wiki, "gamma.md"), page(fields("gamma"), "Unscoped.\n"));
      writeFileSync(
        join(wiki, "beta.md"),
        page(fields("beta", { covers: [{ repo: "github.com/acme/other", globs: ["*"] }] }), "B.\n"),
      );
      const source = join(state, "brief.md");
      writeFileSync(source, "# Brief\n");
      const started = yield* run([
        "delegate",
        "fix-c",
        "--task",
        "fix c",
        "--role",
        "implementer",
        "--repo",
        repo,
        "--harness",
        "claude",
        "--skill",
        "implement-spec",
        "--args",
        "spec 1",
        "--brief",
        source,
        "--item",
        "i1",
        "--no-space",
      ]);
      expect([started.exit, started.stderr]).toEqual([0, ""]);
      const scratch = join(repo, ".claude", "worktrees", "fix-c", ".scratch");
      expect(readdirSync(scratch)).toEqual(["BRIEF.md"]);
      const launched = firstMessage();
      expect(launched.slice(launched.indexOf("/implement-spec"))).toBe(
        `/implement-spec spec 1 Also read ${join(scratch, "BRIEF.md")} and follow its Boundary, Stop points and Report sections.`,
      );
    }),
  );

  it.effect("starts a delegate with any skill name, such as pr-review", () =>
    Effect.gen(function* () {
      const { state, run, firstMessage } = yield* launching();
      const cwd = join(state, "review");
      mkdirSync(cwd);
      const started = yield* run([
        "delegate",
        "fix-d",
        "--task",
        "review pr",
        "--role",
        "reviewer",
        "--cwd",
        cwd,
        "--harness",
        "claude",
        "--skill",
        "pr-review",
        "--args",
        "42",
        "--item",
        "i1",
        "--no-space",
      ]);
      expect([started.exit, started.stderr]).toEqual([0, ""]);
      const launched = firstMessage();
      expect(launched.slice(launched.indexOf("/pr-review"))).toBe("/pr-review 42");
    }),
  );
});

eachBackend("coordinate backlog policy add --wiki", () => {
  it.effect(
    "cites a domain or shared wiki page and shows the citation in show, ls and --json",
    () =>
      Effect.gen(function* () {
        const { state, run, wiki } = yield* linted();
        writeFileSync(join(wiki, "poll-interval.md"), page(fields("poll-interval"), "Why 5s.\n"));
        const shared = join(state, "wiki", "_shared");
        mkdirSync(shared, { recursive: true });
        writeFileSync(join(shared, "no-push.md"), page(fields("no-push"), "Why local only.\n"));

        expect(
          yield* run([
            "backlog",
            "policy",
            "add",
            "poll every 5s",
            "--at",
            "2026-11-23",
            "--wiki",
            "poll-interval",
          ]),
        ).toEqual({
          exit: 0,
          stdout: "added policy p1: poll every 5s (wiki: [[poll-interval]])\n",
          stderr: "",
        });
        const json = yield* run([
          "backlog",
          "policy",
          "add",
          "never push",
          "--at",
          "2026-11-23",
          "--wiki",
          "no-push",
          "--json",
        ]);
        expect([json.exit, JSON.parse(json.stdout)]).toEqual([
          0,
          { id: "p2", text: "never push", at: "2026-11-23", wiki: "no-push" },
        ]);
        expect((yield* run(["backlog", "policy", "add", "plain", "--at", "2026-11-23"])).exit).toBe(
          0,
        );

        const shown = yield* run(["backlog", "show"]);
        expect(shown.stdout.split("## Policies\n\n")[1]?.split("\n\n")[0]).toBe(
          [
            "- p1 2026-11-23: poll every 5s (wiki: [[poll-interval]])",
            "- p2 2026-11-23: never push (wiki: [[no-push]])",
            "- p3 2026-11-23: plain",
          ].join("\n"),
        );
        expect(JSON.parse((yield* run(["backlog", "show", "--json"])).stdout).policies).toEqual([
          { id: "p1", text: "poll every 5s", at: "2026-11-23", wiki: "poll-interval" },
          { id: "p2", text: "never push", at: "2026-11-23", wiki: "no-push" },
          { id: "p3", text: "plain", at: "2026-11-23" },
        ]);
        expect((yield* run(["backlog", "policy", "ls"])).stdout).toBe(
          "p1 2026-11-23: poll every 5s (wiki: [[poll-interval]])\np2 2026-11-23: never push (wiki: [[no-push]])\np3 2026-11-23: plain\n",
        );
        expect(
          (yield* run([
            "backlog",
            "policy",
            "replace",
            "p1",
            "poll every 10s",
            "--at",
            "2026-11-24",
          ])).stdout,
        ).toBe("replaced policy p1: poll every 10s (wiki: [[poll-interval]])\n");
      }),
  );

  it.effect("refuses a page missing from both wikis and leaves the backlog unchanged", () =>
    Effect.gen(function* () {
      const { state, run, wiki } = yield* linted();
      writeFileSync(join(wiki, "index.md"), "# app wiki\n\n- [[ghost]]\n");
      const before = stateSnapshot(state, keys.backlog("app"));
      const shared = join(state, "wiki", "_shared");
      for (const ref of ["ghost", "index", "../app/index"])
        expect(yield* run(["backlog", "policy", "add", "rule", "--wiki", ref])).toEqual({
          exit: 1,
          stdout: "",
          stderr: `refused: no page [[${ref}]] in the app wiki (${wiki}) or the shared wiki (${shared})\n`,
        });
      expect(stateSnapshot(state, keys.backlog("app"))).toBe(before);
      expect(existsSync(shared)).toBe(false);
    }),
  );

  it.effect("refuses a citation when no wiki exists yet, without creating one", () =>
    Effect.gen(function* () {
      const { state, run } = sandbox();
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const result = yield* run(["backlog", "policy", "add", "rule", "--wiki", "poll-interval"]);
      expect(result).toEqual({
        exit: 1,
        stdout: "",
        stderr: `refused: no page [[poll-interval]] in the app wiki (${state}/wiki/app) or the shared wiki (${state}/wiki/_shared)\n`,
      });
      expect(existsSync(join(state, "wiki"))).toBe(false);
      expect(JSON.parse((yield* run(["backlog", "show", "--json"])).stdout).policies).toEqual([]);
    }),
  );
});

// Run the CLI as the Backlog panel does: outside every Herdr terminal, HC_TERMINAL_ID unset.
const outside = (env: Record<string, string>, args: string[]) => {
  const { HC_TERMINAL_ID: _, ...rest } = env;
  return Effect.map(cli(args, rest), ({ exit, stdout, stderr }) => ({ exit, stdout, stderr }));
};

eachBackend("coordinate wiki list and show", () => {
  it.effect("lists no pages for a missing wiki and creates nothing", () =>
    Effect.gen(function* () {
      const { state, run, env } = sandbox();
      expect(JSON.parse((yield* run(["wiki", "list", "--json"])).stdout)).toEqual({
        domain: "app",
        path: join(state, "wiki", "app"),
        lastLint: null,
        pages: [],
        invalid: [],
      });
      expect(yield* run(["wiki", "list"])).toEqual({
        exit: 0,
        stdout: `no pages in the app wiki (${state}/wiki/app)\n`,
        stderr: "",
      });
      expect(yield* outside(env, ["wiki", "show", "poll-interval", "--domain", "app"])).toEqual({
        exit: 1,
        stdout: "",
        stderr: `refused: no page [[poll-interval]] in the app wiki (${state}/wiki/app)\n`,
      });
      expect(existsSync(join(state, "wiki"))).toBe(false);
    }),
  );

  it.effect(
    "lists pages in index order with their frontmatter and the last lint, from outside a terminal",
    () =>
      Effect.gen(function* () {
        const box = sandbox();
        const { state, env, run } = box;
        const wiki = yield* appWiki(box);
        writeFileSync(
          join(wiki, "index.md"),
          "# app wiki\n\n## problem\n\n- [[zeta]]: z\n\n## subsystem\n\n- [[alpha]]: a\n",
        );
        writeFileSync(join(wiki, "alpha.md"), page(fields("alpha"), "# Alpha\n\nSee [[zeta]].\n"));
        writeFileSync(
          join(wiki, "zeta.md"),
          page(
            fields("zeta", {
              type: "problem",
              covers: [{ repo: "github.com/acme/widgets", globs: ["src/*.ts"] }],
            }),
            "Zeta.\n",
          ),
        );
        writeFileSync(join(wiki, "middle.md"), page(fields("middle"), "Unindexed.\n"));
        writeFileSync(join(wiki, "broken.md"), "no frontmatter\n");
        mkdirSync(join(state, "wiki-lint"), { recursive: true });
        writeFileSync(join(state, "wiki-lint", "app.json"), '{"lastLint":"2026-11-22"}\n');

        const meta = (name: string, extra: Record<string, unknown> = {}) => ({
          ...fields(name),
          covers: [],
          ...extra,
        });
        const listed = yield* outside(env, ["wiki", "list", "--domain", "app", "--json"]);
        expect([listed.exit, JSON.parse(listed.stdout)]).toEqual([
          0,
          {
            domain: "app",
            path: wiki,
            lastLint: "2026-11-22",
            pages: [
              meta("zeta", {
                type: "problem",
                covers: [{ repo: "github.com/acme/widgets", globs: ["src/*.ts"] }],
              }),
              meta("alpha"),
              meta("middle"),
            ],
            invalid: ["broken"],
          },
        ]);
        expect(Object.keys(JSON.parse(listed.stdout).pages[1])).toEqual([
          "name",
          "description",
          "type",
          "covers",
          "created",
          "updated",
          "sources",
          "supersedes",
        ]);
        expect((yield* run(["wiki", "list"])).stdout).toBe(
          [
            "zeta (problem): about zeta",
            "alpha (subsystem): about alpha",
            "middle (subsystem): about middle",
            "broken: invalid frontmatter, run coordinate wiki lint",
            "last lint: 2026-11-22",
            "",
          ].join("\n"),
        );

        // The panel's form: flags first, then the name after --.
        const shown = yield* outside(env, [
          "wiki",
          "show",
          "--domain",
          "app",
          "--json",
          "--",
          "alpha",
        ]);
        expect([shown.exit, JSON.parse(shown.stdout)]).toEqual([
          0,
          {
            domain: "app",
            name: "alpha",
            file: join(wiki, "alpha.md"),
            meta: meta("alpha"),
            errors: [],
            body: "# Alpha\n\nSee [[zeta]].\n",
          },
        ]);
        expect((yield* run(["wiki", "show", "alpha"])).stdout).toBe(
          "alpha (subsystem): about alpha\ncreated 2026-11-20, updated 2026-11-21\n\n# Alpha\n\nSee [[zeta]].\n",
        );
        const invalid = JSON.parse((yield* run(["wiki", "show", "broken", "--json"])).stdout);
        expect([invalid.meta, invalid.errors, invalid.body]).toEqual([
          null,
          ["the page does not start with a --- frontmatter block"],
          "no frontmatter\n",
        ]);
        for (const ref of ["index", "../app/alpha", "ghost"])
          expect(yield* run(["wiki", "show", ref])).toEqual({
            exit: 1,
            stdout: "",
            stderr: `refused: no page [[${ref}]] in the app wiki (${wiki})\n`,
          });
      }),
  );
});

eachBackend("coordinate backlog policy replace --wiki", () => {
  it.effect(
    "cites a new page, keeps the citation without the flag, and refuses an unknown page",
    () =>
      Effect.gen(function* () {
        const { state, run, wiki } = yield* linted();
        writeFileSync(join(wiki, "old-reason.md"), page(fields("old-reason"), "Old.\n"));
        writeFileSync(join(wiki, "new-reason.md"), page(fields("new-reason"), "New.\n"));
        expect(
          (yield* run([
            "backlog",
            "policy",
            "add",
            "rule",
            "--at",
            "2026-11-23",
            "--wiki",
            "old-reason",
          ])).exit,
        ).toBe(0);
        expect((yield* run(["backlog", "policy", "add", "plain", "--at", "2026-11-23"])).exit).toBe(
          0,
        );

        const before = stateSnapshot(state, keys.backlog("app"));
        const shared = join(state, "wiki", "_shared");
        for (const ref of ["ghost", "index"])
          expect(
            yield* run(["backlog", "policy", "replace", "p1", "rule 2", "--wiki", ref]),
          ).toEqual({
            exit: 1,
            stdout: "",
            stderr: `refused: no page [[${ref}]] in the app wiki (${wiki}) or the shared wiki (${shared})\n`,
          });
        expect(stateSnapshot(state, keys.backlog("app"))).toBe(before);

        expect(
          yield* run([
            "backlog",
            "policy",
            "replace",
            "p1",
            "rule 2",
            "--at",
            "2026-11-24",
            "--wiki",
            "new-reason",
          ]),
        ).toEqual({
          exit: 0,
          stdout: "replaced policy p1: rule 2 (wiki: [[new-reason]])\n",
          stderr: "",
        });
        const cited = yield* run([
          "backlog",
          "policy",
          "replace",
          "p2",
          "plain 2",
          "--at",
          "2026-11-24",
          "--wiki",
          "old-reason",
          "--json",
        ]);
        expect(JSON.parse(cited.stdout)).toEqual({
          id: "p2",
          text: "plain 2",
          at: "2026-11-24",
          wiki: "old-reason",
        });
        expect(
          (yield* run(["backlog", "policy", "replace", "p1", "rule 3", "--at", "2026-11-25"]))
            .stdout,
        ).toBe("replaced policy p1: rule 3 (wiki: [[new-reason]])\n");
      }),
  );
});
