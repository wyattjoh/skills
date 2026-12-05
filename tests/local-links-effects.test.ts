import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  LocalLinkError,
  syncLocalLinks,
  syncLocalLinksEffect,
} from "../scripts/sync-local-links.ts";

const roots: string[] = [];
const fixture = (): string => {
  const root = mkdtempSync(join(tmpdir(), "effect-local-links-"));
  roots.push(root);
  mkdirSync(join(root, "skills", "example"), { recursive: true });
  mkdirSync(join(root, "agents"));
  writeFileSync(join(root, "skills", "example", "SKILL.md"), "# Example\n");
  writeFileSync(join(root, "agents", "example.md"), "# Agent\n");
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("local-link Effect pipeline", () => {
  it.effect("defers filesystem work until the effect runs and can rerun safely", () =>
    Effect.gen(function* () {
      const root = fixture();
      const program = syncLocalLinksEffect(root);
      expect(existsSync(join(root, ".claude"))).toBe(false);
      expect(yield* program).toEqual([
        "Created .claude/agents/example.md -> ../../agents/example.md",
        "Created .agents/skills -> ../.claude/skills",
      ]);
      expect(yield* program).toEqual([]);
    }),
  );

  it("preserves the synchronous compatibility API", () => {
    const root = fixture();
    expect(syncLocalLinks(root).length).toBe(2);
    expect(syncLocalLinks(root)).toEqual([]);
  });

  it.effect("returns typed ownership failures without modifying conflicting paths", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = join(root, ".claude", "agents", "example.md");
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "keep.md"), "Keep this file.\n");
      const failure = yield* Effect.flip(syncLocalLinksEffect(root));
      expect(failure instanceof LocalLinkError).toBe(true);
      expect(failure.message).toBe("Refusing to replace existing path: .claude/agents/example.md");
      expect(existsSync(join(path, "keep.md"))).toBe(true);
    }),
  );

  it("preserves unmanaged skill links", () => {
    const root = fixture();
    mkdirSync(join(root, ".claude", "skills"), { recursive: true });
    const path = join(root, ".claude", "skills", "example");
    symlinkSync("manual-target", path, "dir");

    syncLocalLinks(root);

    expect(readlinkSync(path)).toBe("manual-target");
  });

  it.effect("normalizes missing-source failures with the original filesystem cause", () =>
    Effect.gen(function* () {
      const root = fixture();
      rmSync(join(root, "agents"), { recursive: true });
      const failure = yield* Effect.flip(syncLocalLinksEffect(root));
      expect(failure instanceof LocalLinkError).toBe(true);
      expect(failure.cause instanceof Error).toBe(true);
      expect(existsSync(join(root, ".claude"))).toBe(false);
    }),
  );
});
