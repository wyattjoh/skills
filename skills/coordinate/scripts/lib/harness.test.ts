import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentArgv, firstMessage, harnessOf, inLoginShell, skillPrefix } from "./harness.ts";

describe("skill prefix", () => {
  it("uses /name for Claude and /skill:name for pi", () => {
    expect(skillPrefix("claude", "implement")).toBe("/implement");
    expect(skillPrefix("pi", "implement-spec")).toBe("/skill:implement-spec");
    expect(
      firstMessage("pi", { kind: "skill", skill: "implement", args: ".scratch/spec.md" }),
    ).toBe("/skill:implement .scratch/spec.md");
    expect(
      firstMessage("claude", {
        kind: "skill",
        skill: "implement-spec",
        args: "3f2a via Tasks MCP. Keep one integration branch.",
        brief: "/w/.scratch/BRIEF.md",
      }),
    ).toBe(
      "/implement-spec 3f2a via Tasks MCP. Keep one integration branch. Also read /w/.scratch/BRIEF.md and follow its Boundary, Stop points and Report sections.",
    );
    expect(firstMessage("claude", { kind: "skill", skill: "pr-review", args: "42" })).toBe(
      "/pr-review 42",
    );
    expect(firstMessage("pi", { kind: "skill", skill: "pr-review", args: "42" })).toBe(
      "/skill:pr-review 42",
    );
    expect(firstMessage("claude", { kind: "brief", path: "/w/.scratch/BRIEF.md" })).toBe(
      "Read /w/.scratch/BRIEF.md and do what it says.",
    );
  });

  it("starts a coordinator with the domain as the coordinate skill's argument", () => {
    expect(firstMessage("claude", { kind: "skill", skill: "coordinate", args: "tasks" })).toBe(
      "/coordinate tasks",
    );
    expect(firstMessage("pi", { kind: "skill", skill: "coordinate", args: "tasks" })).toBe(
      "/skill:coordinate tasks",
    );
  });
});

describe("agentArgv", () => {
  const base = {
    name: "fix-a",
    session: "s-1",
    model: "openai/gpt",
    effort: "high",
    extraArgs: ["--x"],
    disableQuestionTool: true,
    message: "go",
  };

  it("starts a delegate pi with its question tool disabled, session id and thinking level", () => {
    expect(agentArgv({ ...base, harness: "pi", resume: false })).toEqual([
      "pi",
      "--exclude-tools",
      "ask_user_question",
      "--session-id",
      "s-1",
      "--name",
      "fix-a",
      "--model",
      "openai/gpt",
      "--thinking",
      "high",
      "--x",
      "go",
    ]);
  });

  it("resumes pi with the same session id flag", () => {
    expect(
      agentArgv({ ...base, harness: "pi", resume: true, message: undefined, effort: undefined }),
    ).toEqual([
      "pi",
      "--exclude-tools",
      "ask_user_question",
      "--session-id",
      "s-1",
      "--name",
      "fix-a",
      "--model",
      "openai/gpt",
      "--x",
    ]);
  });

  it("starts and resumes Claude delegates with AskUserQuestion disabled", () => {
    expect(agentArgv({ ...base, harness: "claude", model: "opus", resume: false })).toEqual([
      "claude",
      "--disallowedTools",
      "AskUserQuestion",
      "--session-id",
      "s-1",
      "--name",
      "fix-a",
      "--model",
      "opus",
      "--effort",
      "high",
      "--x",
      "go",
    ]);
    expect(
      agentArgv({
        ...base,
        harness: "claude",
        model: undefined,
        effort: undefined,
        resume: true,
        message: undefined,
      }),
    ).toEqual([
      "claude",
      "--disallowedTools",
      "AskUserQuestion",
      "--resume",
      "s-1",
      "--name",
      "fix-a",
      "--x",
    ]);
  });

  it("leaves question tools available for coordinator launches", () => {
    expect(
      agentArgv({
        ...base,
        harness: "claude",
        disableQuestionTool: false,
        extraArgs: [],
        resume: false,
      }),
    ).toEqual([
      "claude",
      "--session-id",
      "s-1",
      "--name",
      "fix-a",
      "--model",
      "openai/gpt",
      "--effort",
      "high",
      "go",
    ]);
    expect(
      agentArgv({
        ...base,
        harness: "pi",
        disableQuestionTool: false,
        extraArgs: [],
        resume: false,
      }),
    ).toEqual([
      "pi",
      "--session-id",
      "s-1",
      "--name",
      "fix-a",
      "--model",
      "openai/gpt",
      "--thinking",
      "high",
      "go",
    ]);
  });
});

describe("inLoginShell", () => {
  it("keeps the agent argv in a POSIX login shell", () => {
    expect(inLoginShell("/bin/zsh", ["pi"])).toEqual([
      "/bin/zsh",
      "-lic",
      expect.any(String),
      "/bin/zsh",
      "pi",
    ]);
    expect(inLoginShell("/usr/bin/fish", ["pi"])).toEqual([
      "/bin/sh",
      "-lic",
      expect.any(String),
      "/bin/sh",
      "pi",
    ]);
  });

  it("falls back only when direnv is missing and never retries a refused launch", () => {
    const bin = mkdtempSync(join(tmpdir(), "coordinate-direnv-"));
    try {
      writeFileSync(join(bin, "pi"), '#!/bin/sh\nprintf "agent:%s\\n" "$@"\n', { mode: 0o700 });
      const [, , script = "", ...args] = inLoginShell("/bin/sh", ["pi", "a single argument"]);
      // Skip login startup files so only the fixture's PATH decides what is installed.
      const launch = (blocked = "") =>
        Bun.spawnSync(["/bin/sh", "-c", script, ...args], {
          env: { PATH: bin, BLOCK_DIRENV: blocked },
        });

      const missing = launch();
      expect(missing.exitCode).toBe(0);
      expect(missing.stdout.toString()).toBe("agent:a single argument\n");

      writeFileSync(
        join(bin, "direnv"),
        '#!/bin/sh\n[ -z "$BLOCK_DIRENV" ] || exit 7\nprintf "direnv:%s:%s\\n" "$1" "$2"\nshift 2\nexec "$@"\n',
        { mode: 0o700 },
      );
      const installed = launch();
      expect(installed.exitCode).toBe(0);
      expect(installed.stdout.toString()).toBe("direnv:exec:.\nagent:a single argument\n");

      const blocked = launch("1");
      expect(blocked.exitCode).toBe(7);
      expect(blocked.stdout.toString()).toBe("");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("harnessOf", () => {
  it("maps hc app names", () => {
    expect([harnessOf("pi"), harnessOf("claude-code"), harnessOf("codex")]).toEqual([
      "pi",
      "claude",
      undefined,
    ]);
  });
});
