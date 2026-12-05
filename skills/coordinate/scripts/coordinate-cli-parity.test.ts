import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cli } from "./lib/cli-fixture.ts";
import {
  asFileAddresses,
  cliEnv,
  COORDINATOR,
  eachBackend,
  outsideGitDir,
  removeAfterAll,
  tempDir,
} from "./lib/fixture.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI parity", () => {
  it.effect("records representative invocations across every command", () =>
    Effect.gen(function* () {
      // Outside Git wherever TMPDIR sits: the parity record expects "<state> is not a Git checkout".
      const state = outsideGitDir("coordinate-cli-parity-");
      made.push(state);
      const other = join(state, "other");
      mkdirSync(other);
      const run = (
        args: string[],
        labels: Record<string, string> = COORDINATOR,
        terminals: Record<string, unknown> = {},
        terminalId = true,
      ) => {
        const env = cliEnv(state, labels, undefined, terminals);
        if (!terminalId) delete env.HC_TERMINAL_ID;
        return cli(args, env);
      };

      const results = [
        yield* run(["start", "app"]),
        yield* run([
          "delegate",
          "fix-a",
          "--task",
          "check parser",
          "--role",
          "implementer",
          "--harness",
          "pi",
          "--model",
          "test/model",
          "--effort",
          "low",
          "--skill",
          "implement",
          "--args",
          "--verbose",
          "--domain",
          "app",
          "--item",
          "i1",
          "--over-budget",
          "--no-space",
        ]),
        yield* run(["send", "gone", "--", "--text"], COORDINATOR, {
          gone: { address: "gone", name: "gone", state: "ended", labels: {} },
        }),
        yield* run(["notify", "done, report at /tmp/report"], { "fleet.domain": "app" }),
        yield* run(["end", "t1", "--now", "--item-status", "parked"]),
        yield* run(["resume", "missing", "--no-space"]),
        yield* run(["status", "--domain", "app", "--resume"]),
        yield* run(["backlog", "show", "--domain", "app", "--json"]),
        yield* run(["backlog", "rename", "app", "--domain", "app", "--json"]),
        yield* run([
          "backlog",
          "boundary",
          "add",
          state,
          "--adjacent",
          "--domain",
          "app",
          "--json",
        ]),
        yield* run(["backlog", "boundary", "rm", state, "--adjacent", "--domain", "app", "--json"]),
        yield* run([
          "backlog",
          "standing",
          "add",
          "ship it",
          "--at",
          "2026-11-19",
          "--domain",
          "app",
          "--json",
        ]),
        yield* run(["backlog", "focus", "parser parity", "--domain", "app"]),
        yield* run(["backlog", "focus", "--clear", "--domain", "app", "--json"]),
        yield* run(["item", "add", "fix parser", "--domain", "app"]),
        yield* run([
          "delegate",
          "fix-b",
          "--task",
          "check cwd",
          "--role",
          "implementer",
          "--harness",
          "claude",
          "--model",
          "claude-sonnet",
          "--effort",
          "low",
          "--brief",
          join(state, "brief.md"),
          "--cwd",
          join(state, "missing"),
          "--domain",
          "app",
          "--item",
          "i1",
          "--over-budget",
        ]),
        yield* run([
          "delegate",
          "fix-c",
          "--task",
          "check repo",
          "--role",
          "implementer",
          "--harness",
          "pi",
          "--repo",
          state,
          "--base",
          "main",
          "--brief",
          join(state, "brief.md"),
          "--domain",
          "app",
          "--item",
          "i1",
        ]),
        yield* run([
          "item",
          "update",
          "i1",
          "--status",
          "waiting-user",
          "--decided",
          "first decision",
          "--decided",
          "second decision",
          "--touch",
          state,
          "--touch",
          other,
          "--due",
          "2026-12-01",
          "--no-due",
          "--ask",
          "which provider?",
          "--context",
          "migration",
          "--option",
          "-none-",
          "--option",
          "okta",
          "--option",
          "a :: b",
          "--rec",
          "a",
          "--why",
          "approved provider",
          "--domain",
          "app",
        ]),
        yield* run(["item", "update", "i1", "--untouch", other, "--domain", "app"]),
        yield* run(["item", "answer", "--domain", "app", "--", "i1", "-none-"], {}, {}, false),
        yield* run(["item", "add", "close me", "--domain", "app"]),
        yield* run([
          "item",
          "close",
          "i2",
          "--outcome",
          "not needed",
          "--dismissed",
          "--domain",
          "app",
        ]),
        yield* run([
          "item",
          "attach",
          "i1",
          "t1",
          "--session",
          "session-1",
          "--domain",
          "app",
          "--json",
        ]),
        yield* run(["item", "detach", "i1", "missing", "--domain", "app", "--json"]),
        yield* run([
          "finding",
          "add",
          "ignored option",
          "--kind",
          "issue",
          "--detail",
          "preserve this flag",
          "--path",
          state,
          "--from",
          "i1",
          "--domain",
          "app",
        ]),
        yield* run([
          "finding",
          "close",
          "f3",
          "--outcome",
          "documented",
          "--dismissed",
          "--domain",
          "app",
        ]),
        yield* run([
          "watch",
          "--domain",
          "app",
          "--interval",
          "1",
          "--forge-interval",
          "2",
          "--max-minutes",
          "0",
          "--replace",
        ]),
        yield* run([
          "sweep",
          "report",
          "--domain",
          "app",
          "--base",
          "main",
          "--base",
          "trunk",
          "--keep",
          state,
          "--keep",
          other,
          "--sizes",
        ]),
        yield* run([
          "sweep",
          "remove",
          "--all-safe",
          "--repo",
          state,
          "--repo",
          other,
          "--base",
          "main",
          "--base",
          "trunk",
          "--domain",
          "app",
        ]),
        yield* run([
          "sweep",
          "prune-branches",
          state,
          "unlanded",
          "another",
          "--list",
          "--base",
          "main",
          "--base",
          "trunk",
        ]),
        yield* run(["sweep", "prune-ended"]),
      ];

      const observed = results.map(({ exit, stdout, stderr }) => ({
        exit,
        stdout: asFileAddresses(stdout, state)
          .replaceAll(state, "<state>")
          .replaceAll(/"expiry": "[^"]+"/g, '"expiry": "<time>"')
          .replaceAll("\n", "\\n"),
        stderr: asFileAddresses(stderr, state).replaceAll(state, "<state>").replaceAll("\n", "\\n"),
      }));
      expect(observed).toEqual([
        {
          exit: 0,
          stdout:
            "labelled t1: fleet.role=coordinator fleet.domain=app\\ncreated backlog <state>/backlogs/app.json\\nwatcher starting (t-watch)\\nharness policy revision 0 (<state>/delegate-harness-policy.json)\\nglobal (legacy): enabled pi, claude; default none\\ndomain app (inherit): enabled pi, claude; default none\\n\\napp: 0 live delegates, 0 ended\\n\\nsweep:\\nrun coordinate sweep report for the full worktree and branch review\\n\\nno delegate of app has been quiet for 24h\\nshort name coordinate unavailable: <state>/home/.local/bin is not on PATH; add it and run coordinate start again\\n",
          stderr: "",
        },
        {
          exit: 1,
          stdout: "",
          stderr:
            "refused: pass exactly one of --repo (new worktree), --worktree (existing linked worktree), or --cwd (a folder with no repo work)\\n",
        },
        { exit: 1, stdout: "", stderr: "refused: no live terminal gone\\n" },
        {
          exit: 0,
          stdout: "no live coordinator for app; nothing sent: done, report at /tmp/report\\n",
          stderr: "",
        },
        { exit: 1, stdout: "", stderr: "refused: t1 is a coordinator\\n" },
        {
          exit: 1,
          stdout: "",
          stderr: "refused: no ended record for missing in <state>/ended\\n",
        },
        {
          exit: 0,
          stdout:
            "app: 0 live delegates, 0 ended\\n\\n# app backlog\\n\\n## Boundary\\n\\n- Owned: (none)\\n- Adjacent: (none)\\n\\n## Policies\\n\\n(none)\\n\\n## Open\\n\\n(none)\\n\\n## Findings\\n\\n(none)\\n\\n## Done\\n\\nharness policy revision 0 (<state>/delegate-harness-policy.json)\\nglobal (legacy): enabled pi, claude; default none\\ndomain app (inherit): enabled pi, claude; default none\\n\\nwatcher starting (t-watch)\\nshort name coordinate unavailable: <state>/home/.local/bin is not on PATH; add it and run coordinate start again\\n",
          stderr: "",
        },
        {
          exit: 0,
          stdout:
            '{\\n  "schemaVersion": 1,\\n  "minimumReaderVersion": 1,\\n  "domain": "app",\\n  "focus": null,\\n  "legacy": null,\\n  "boundary": {\\n    "owned": [],\\n    "adjacent": []\\n  },\\n  "policies": [],\\n  "items": [],\\n  "findings": [],\\n  "nextId": 1,\\n  "nextPolicyId": 1,\\n  "lease": {\\n    "machine": "fake-core",\\n    "address": "t1",\\n    "expiry": "<time>"\\n  }\\n}\\n',
          stderr: "",
        },
        { exit: 1, stdout: "", stderr: "refused: app is already named app\\n" },
        {
          exit: 0,
          stdout: '{\\n  "owned": [],\\n  "adjacent": [\\n    "<state>"\\n  ]\\n}\\n',
          stderr: "",
        },
        {
          exit: 0,
          stdout: '{\\n  "owned": [],\\n  "adjacent": []\\n}\\n',
          stderr: "",
        },
        {
          exit: 0,
          stdout: '{\\n  "id": "p1",\\n  "text": "ship it",\\n  "at": "2026-11-19"\\n}\\n',
          stderr: "",
        },
        { exit: 0, stdout: "focus: parser parity\\n", stderr: "" },
        { exit: 0, stdout: '{\\n  "focus": null\\n}\\n', stderr: "" },
        { exit: 0, stdout: "added i1: fix parser\\n", stderr: "" },
        { exit: 1, stdout: "", stderr: "refused: <state>/missing does not exist\\n" },
        { exit: 1, stdout: "", stderr: "refused: <state> is not a Git checkout\\n" },
        { exit: 0, stdout: "updated i1 [waiting-user] fix parser\\n", stderr: "" },
        { exit: 0, stdout: "updated i1 [waiting-user] fix parser\\n", stderr: "" },
        { exit: 0, stdout: "updated i1 [answered] fix parser\\n", stderr: "" },
        { exit: 0, stdout: "added i2: close me\\n", stderr: "" },
        { exit: 0, stdout: "dismissed i2: not needed\\n", stderr: "" },
        { exit: 1, stdout: "", stderr: "refused: t1 is a coordinator, not a delegate\\n" },
        { exit: 1, stdout: "", stderr: "refused: i1 has no delegate missing\\n" },
        { exit: 0, stdout: "added f3: ignored option\\n", stderr: "" },
        { exit: 0, stdout: "dismissed f3: documented\\n", stderr: "" },
        {
          exit: 0,
          stdout:
            '<event id="e1" kind="answered" item="i1"><title>fix parser</title><answer>Re "which provider?": -none-</answer></event>\\n',
          stderr: "",
        },
        {
          exit: 0,
          stdout:
            "nothing to sweep: no worktrees, landed branches, stale scratch or stray processes\\n",
          stderr: "",
        },
        {
          exit: 1,
          stdout: "",
          stderr: "refused: <state> is not a Git checkout\\n",
        },
        {
          exit: 1,
          stdout: "",
          stderr: "refused: <state> is not a Git checkout\\n",
        },
        { exit: 0, stdout: "pruned 0 of 0 ended records whose folder is gone\\n", stderr: "" },
      ]);
    }),
  );
});

it.effect("prints help for every command", () =>
  Effect.gen(function* () {
    const state = tempDir("coordinate-cli-help-");
    made.push(state);
    const run = (args: string[]) => cli(args, cliEnv(state, COORDINATOR));
    const helpCases: Array<[string[], string[]]> = [
      [["start"], ["domain", "refuse another live coordinator or lease holder"]],
      [["takeover"], ["domain", "acknowledged coordinator handoff"]],
      [["handoff-ack"], ["domain", "token", "--report"]],
      [["delegate"], ["name", "--task", "--harness", "--no-space"]],
      [
        ["spawn"],
        [
          "domain",
          "--cwd",
          "--harness",
          "--model",
          "--effort",
          "--item",
          "--json",
          "from a coordinator",
        ],
      ],
      [["send"], ["target", "text"]],
      [["notify"], ["text", "one line"]],
      [["end"], ["target", "--now", "--item-status", "--list-idle"]],
      [["resume"], ["name", "--space", "--no-space"]],
      [["status"], ["--domain", "--resume", "--verbose", "--json"]],
      [["verify"], ["delegate", "--ok", "--problem", "--json"]],
      [
        ["backlog", "show"],
        ["--domain", "--json", "--verbose"],
      ],
      [
        ["backlog", "rename"],
        ["new", "--domain", "--json"],
      ],
      [
        ["backlog", "boundary", "add"],
        ["path", "--adjacent", "--json"],
      ],
      [
        ["backlog", "boundary", "rm"],
        ["path", "--adjacent", "--json"],
      ],
      [["backlog"], ["policy", "boundary", "focus"]],
      [
        ["backlog", "policy", "add"],
        ["text", "--at", "--domain"],
      ],
      [
        ["backlog", "policy", "ls"],
        ["--domain", "--json"],
      ],
      [
        ["backlog", "policy", "rm"],
        ["id", "--domain", "--json"],
      ],
      [
        ["backlog", "policy", "replace"],
        ["id", "text", "--at", "--domain", "--json"],
      ],
      [
        ["backlog", "focus"],
        ["text", "--clear", "--json"],
      ],
      [
        ["item", "add"],
        ["title", "--domain", "--json"],
      ],
      [
        ["item", "update"],
        [
          "id",
          "--status",
          "--decided",
          "--untouch",
          "--no-due",
          "--answer",
          "optionally '<label> :: <detail>'",
          "recommended option label",
          "Discuss",
        ],
      ],
      [
        ["item", "answer"],
        ["id", "answer", "--domain", "--json", "Discuss"],
      ],
      [
        ["item", "close"],
        ["id", "--outcome", "--dismissed", "--json"],
      ],
      [
        ["item", "start"],
        ["id", "--domain", "--json", "start event"],
      ],
      [
        ["item", "attach"],
        ["id", "delegate", "--session", "--json"],
      ],
      [
        ["item", "detach"],
        ["id", "delegate", "--domain", "--json"],
      ],
      [
        ["finding", "add"],
        ["title", "--kind", "--detail", "--from"],
      ],
      [
        ["finding", "close"],
        ["id", "--outcome", "--dismissed", "--json"],
      ],
      [
        ["finding", "promote"],
        ["id", "--title", "--domain", "--json", "promoted to"],
      ],
      [
        ["panel", "snapshot"],
        ["--domain", "--json", "batched read-only panel snapshot"],
      ],
      [
        ["watch"],
        ["--interval", "--forge-interval", "--max-minutes", "--follow", "--replace", "--role"],
      ],
      [
        ["sweep", "report"],
        ["repos", "--base", "--keep", "--sizes"],
      ],
      [
        ["sweep", "remove"],
        ["worktrees", "--all-safe", "--repo", "--base"],
      ],
      [
        ["sweep", "prune-branches"],
        ["repo", "branches", "--list", "--base"],
      ],
      [["sweep", "prune-ended"], ["delete ended-delegate records"]],
      [
        ["state", "migrate"],
        ["--to", "herdr-doc", "files-backup", "config is not edited"],
      ],
    ];
    for (const [path, markers] of helpCases) {
      const args = [...path, "--help"];
      const result = yield* run(args);
      expect({ args, exit: result.exit }).toEqual({ args, exit: 0 });
      const help = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, " ");
      for (const marker of markers) expect(help).toContain(marker);
    }
    const backlogHelp = yield* run(["backlog", "--help"]);
    const visibleBacklogHelp = `${backlogHelp.stdout}\n${backlogHelp.stderr}`;
    expect(backlogHelp.exit).toBe(0);
    expect(visibleBacklogHelp.match(/\bstanding\b/gi) ?? []).toEqual([]);

    const shortHelp = yield* run(["start", "-h"]);
    expect(shortHelp.exit).toBe(0);
    expect(shortHelp.stdout).toContain("label this terminal");
  }),
);
