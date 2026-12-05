import { afterEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditWorkspace } from "./audit.ts";
import { renderClaudeMd } from "./generate.ts";
import { spawnGit } from "./git-env.ts";
import { GitExec } from "./git.ts";
import { loadManifest } from "./manifest.ts";

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const makeMemberRepo = (parent: string, name: string): string => {
  const dir = join(parent, name);
  const init = spawnGit(["init", "-q", "-b", "main", dir]);
  expect(init.exitCode).toBe(0);
  const commit = spawnGit([
    "-C",
    dir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-q",
    "-m",
    "init",
  ]);
  expect(commit.exitCode).toBe(0);
  return dir;
};

/**
 * Scaffolds a fully healthy workspace hub with one real member repo and
 * returns the hub root.
 */
const makeWorkspace = () =>
  Effect.gen(function* () {
    const parent = mkdtempSync(join(tmpdir(), "workspaces-audit-"));
    created.push(parent);
    makeMemberRepo(parent, "app");

    const root = join(parent, "demo-workspace");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(
      join(root, "workspace.yaml"),
      [
        "version: 1",
        "name: Demo",
        "slug: demo",
        "description: Demo workspace.",
        "members:",
        "  - name: app",
        "    path: ../app",
        "context:",
        "  layers:",
        "    - name: constitution",
        "      path: docs/constitution.md",
        "      description: Invariant principles",
        "",
      ].join("\n"),
    );
    writeFileSync(join(root, "docs", "constitution.md"), "# Constitution\n");
    writeFileSync(join(root, "docs", "index.md"), "- [Constitution](constitution.md)\n");
    writeFileSync(join(root, "JOURNAL.md"), "# Journal\n");
    mkdirSync(join(root, ".claude", "memory"), { recursive: true });
    writeFileSync(join(root, ".claude", "memory", "MEMORY.md"), "# Memory index\n");
    const manifest = yield* loadManifest(root);
    writeFileSync(join(root, "CLAUDE.md"), renderClaudeMd(manifest));
    symlinkSync("CLAUDE.md", join(root, "AGENTS.md"));
    return root;
  });

layer(GitExec.layer(process.env))("auditWorkspace", (test) => {
  test.effect("returns no findings for a healthy workspace", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      expect(yield* auditWorkspace(root)).toEqual([]);
    }),
  );

  test.effect("flags a stale CLAUDE.md", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      writeFileSync(join(root, "CLAUDE.md"), "# Hand edited\n");
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["claude-md-stale"]);
      expect(findings[0]?.level).toBe("error");
    }),
  );

  test.effect("flags a missing layer", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      rmSync(join(root, "docs", "constitution.md"));
      writeFileSync(join(root, "docs", "index.md"), "(empty index)\n");
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["layer-missing"]);
    }),
  );

  test.effect("flags an existing layer that has no link in the index", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      // Index contains no Markdown link to constitution.md
      writeFileSync(join(root, "docs", "index.md"), "# Index\n\nNo links here.\n");
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["layer-unindexed"]);
      expect(findings[0]?.level).toBe("warn");
    }),
  );

  test.effect("resolves a directory link for a directory layer", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      mkdirSync(join(root, "docs", "adr"), { recursive: true });
      writeFileSync(join(root, "docs", "adr", "0001-init.md"), "# ADR 0001\n");
      writeFileSync(
        join(root, "workspace.yaml"),
        [
          "version: 1",
          "name: Demo",
          "slug: demo",
          "description: Demo workspace.",
          "members:",
          "  - name: app",
          "    path: ../app",
          "context:",
          "  layers:",
          "    - name: constitution",
          "      path: docs/constitution.md",
          "      description: Invariant principles",
          "    - name: adr",
          "      path: docs/adr/",
          "      description: Architecture decisions",
          "",
        ].join("\n"),
      );
      // Both layers linked using destination-relative paths from docs/index.md
      writeFileSync(
        join(root, "docs", "index.md"),
        "- [Constitution](constitution.md)\n- [ADR directory](adr/)\n",
      );
      const manifest = yield* loadManifest(root);
      writeFileSync(join(root, "CLAUDE.md"), renderClaudeMd(manifest));
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual([]);
    }),
  );

  test.effect("does not treat anchors or external URLs as layer references", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      // Index has anchors and external URLs that mention constitution.md but no
      // local relative link to it; the layer must still be flagged as unindexed
      writeFileSync(
        join(root, "docs", "index.md"),
        [
          "- [Anchor only](#constitution.md)",
          "- [External](https://example.com/docs/constitution.md)",
          "- plain text mention of docs/constitution.md",
          "",
        ].join("\n"),
      );
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["layer-unindexed"]);
    }),
  );

  test.effect("flags a missing member repo", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      rmSync(join(root, "..", "app"), { recursive: true, force: true });
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["member-missing"]);
    }),
  );

  test.effect("flags an ADR archive that has no mapping manifest", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      mkdirSync(join(root, "docs", "adr", "archive"), { recursive: true });
      writeFileSync(join(root, "docs", "adr", "archive", "0001-old.md"), "# Old decision\n");
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["adr-archive-unmanifested"]);
      expect(findings[0]?.level).toBe("warn");
    }),
  );

  test.effect("accepts an ADR archive that carries a README mapping manifest", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      mkdirSync(join(root, "docs", "adr", "archive"), { recursive: true });
      writeFileSync(join(root, "docs", "adr", "archive", "0001-old.md"), "# Old decision\n");
      writeFileSync(
        join(root, "docs", "adr", "archive", "README.md"),
        "# Archive\n\n0001 → dropped\n",
      );
      expect(yield* auditWorkspace(root)).toEqual([]);
    }),
  );

  test.effect("flags a hub with no memory index", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      rmSync(join(root, ".claude", "memory"), { recursive: true });
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["memory-missing"]);
      expect(findings[0]?.level).toBe("warn");
    }),
  );

  test.effect("flags a memory entry not referenced by the index", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      writeFileSync(
        join(root, ".claude", "memory", "orphan-fact.md"),
        "# Orphan fact\n\nA fact nobody indexed.\n",
      );
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual(["memory-unindexed"]);
      expect(findings[0]?.level).toBe("warn");
      expect(findings[0]?.message).toContain("orphan-fact.md");
    }),
  );

  test.effect("accepts a memory entry referenced by the index", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      writeFileSync(
        join(root, ".claude", "memory", "known-fact.md"),
        "# Known fact\n\nA fact with an index line.\n",
      );
      writeFileSync(
        join(root, ".claude", "memory", "MEMORY.md"),
        "# Memory index\n\n- [Known fact](known-fact.md) — a fact\n",
      );
      expect(yield* auditWorkspace(root)).toEqual([]);
    }),
  );

  test.effect("flags missing journal and broken AGENTS.md link as errors", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      rmSync(join(root, "JOURNAL.md"));
      rmSync(join(root, "AGENTS.md"));
      writeFileSync(join(root, "AGENTS.md"), "not a symlink\n");
      const findings = yield* auditWorkspace(root);
      expect(findings.map((finding) => finding.id)).toEqual([
        "agents-md-not-link",
        "journal-missing",
      ]);
    }),
  );
});
