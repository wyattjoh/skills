import { afterAll, describe, expect, it } from "@effect/vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { shouldTrustWorktree } from "./claude-trust.ts";
import { Proc } from "./proc.ts";
import type { SetupHost } from "./worktree-setup.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "coordinate-trust-"));
  roots.push(root);
  const main = join(root, "main");
  const worktree = join(root, "worktree");
  const config = join(root, ".claude.json");
  mkdirSync(main);
  mkdirSync(worktree);
  for (const path of [main, worktree]) {
    mkdirSync(join(path, ".claude"));
    for (const file of [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"])
      writeFileSync(join(path, file), "same\n");
  }
  writeFileSync(
    config,
    JSON.stringify({
      projects: { [main]: { hasTrustDialogAccepted: true }, unrelated: { value: 1 } },
    }),
  );
  const host: SetupHost = {
    read: (path) =>
      Effect.sync(() => {
        try {
          return readFileSync(path, "utf8");
        } catch {
          return undefined;
        }
      }),
    readBytes: (path) =>
      Effect.sync(() => {
        try {
          return { kind: "present" as const, base64: readFileSync(path).toString("base64") };
        } catch {
          return { kind: "missing" as const };
        }
      }),
    run: {
      run: (argv) =>
        Effect.sync(() => {
          if (argv[0] === "sh") return { exitCode: 0, stdout: root, stderr: "" };
          const result = Bun.spawnSync([...argv], {
            env: { ...process.env, CLAUDE_CONFIG_DIR: root },
          });
          return {
            exitCode: result.exitCode,
            stdout: result.stdout.toString(),
            stderr: result.stderr.toString(),
          };
        }),
    } as SetupHost["run"],
  };
  const run = (effect: ReturnType<typeof shouldTrustWorktree>) =>
    Effect.provideService(effect, Proc, Proc.of({ run: host.run.run }));
  return { root, main, worktree, config, host, run };
};

describe("Claude worktree trust", () => {
  it.effect("trusts only when the main checkout is trusted and project files match", () =>
    Effect.gen(function* () {
      const f = fixture();
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(true);
      const doc = JSON.parse(readFileSync(f.config, "utf8"));
      expect(doc.projects[f.worktree].hasTrustDialogAccepted).toBe(true);
      expect(doc.projects.unrelated).toEqual({ value: 1 });
    }),
  );

  it.effect("preserves an unrelated concurrent rewrite immediately before writing", () =>
    Effect.gen(function* () {
      const f = fixture();
      const originalRun = f.host.run.run;
      f.host.run = {
        run: (argv, options) =>
          Effect.gen(function* () {
            if (argv[0] === "bun") {
              writeFileSync(
                f.config,
                JSON.stringify({
                  projects: {
                    [f.main]: { hasTrustDialogAccepted: true },
                    concurrent: { keep: true },
                  },
                }),
              );
            }
            return yield* originalRun(argv, options);
          }),
      } as SetupHost["run"];
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(true);
      const projects = JSON.parse(readFileSync(f.config, "utf8")).projects;
      expect(projects.concurrent).toEqual({ keep: true });
      expect(projects[f.worktree].hasTrustDialogAccepted).toBe(true);
    }),
  );

  it.effect("compares invalid UTF-8 settings by their original bytes", () =>
    Effect.gen(function* () {
      const f = fixture();
      writeFileSync(join(f.main, ".mcp.json"), Buffer.from([0xff, 0xfe]));
      writeFileSync(join(f.worktree, ".mcp.json"), Buffer.from([0xff, 0xfd]));
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(false);
    }),
  );

  it.effect("treats a settings file missing from both roots as equivalent", () =>
    Effect.gen(function* () {
      const f = fixture();
      for (const path of [f.main, f.worktree]) rmSync(join(path, ".mcp.json"));
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(true);
    }),
  );

  it.effect("treats settings under missing directories as missing", () =>
    Effect.gen(function* () {
      const f = fixture();
      for (const path of [f.main, f.worktree]) rmSync(join(path, ".claude"), { recursive: true });
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(true);
    }),
  );

  it.effect("does not trust a worktree when an additional ancestor has MCP config", () =>
    Effect.gen(function* () {
      const f = fixture();
      mkdirSync(join(f.main, ".claude", "worktrees"), { recursive: true });
      writeFileSync(join(f.main, ".claude", ".mcp.json"), "ancestor config");
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(false);
    }),
  );

  it.effect("does not trust a worktree when the main checkout is not trusted", () =>
    Effect.gen(function* () {
      const f = fixture();
      writeFileSync(
        f.config,
        JSON.stringify({ projects: { [f.main]: { hasTrustDialogAccepted: false } } }),
      );
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(false);
      expect(JSON.parse(readFileSync(f.config, "utf8")).projects[f.worktree]).toBeUndefined();
    }),
  );

  it.effect("leaves malformed config untouched", () =>
    Effect.gen(function* () {
      const f = fixture();
      writeFileSync(f.config, "{");
      expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(false);
      expect(readFileSync(f.config, "utf8")).toBe("{");
    }),
  );

  it.effect.each([".claude/settings.json", ".claude/settings.local.json", ".mcp.json"])(
    "does not trust a worktree when %s differs",
    (file) =>
      Effect.gen(function* () {
        const f = fixture();
        writeFileSync(join(f.worktree, file), "different\n");
        expect(yield* f.run(shouldTrustWorktree(f.host, f.main, f.worktree))).toBe(false);
        expect(JSON.parse(readFileSync(f.config, "utf8")).projects[f.worktree]).toBeUndefined();
      }),
  );
});
