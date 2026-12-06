---
description: Skill authoring conventions including SKILL.md format, Bun-only scripts, and file organization
paths:
  - "skills/**"
alwaysApply: false
---

When creating, modifying, or reviewing any files in `skills/*/`, invoke the `skills-skill` skill first. It carries the goal-first writing style and the harness references (Claude Code and Codex) that keep frontmatter and structure matching what each harness loads. For an on-demand skill-doc review, account for every changed instruction: keep shared rules in one scope covering every branch, put one-time backlog actions in the handoff, keep branch-specific detail beside its trigger, and check newly described CLI behavior against leaf `--help`.

## SKILL.md frontmatter

Each skill lives at `skills/<name>/SKILL.md` with YAML frontmatter:

- `name`: Skill identifier
- `description`: Trigger phrases and conditions for auto-activation
- `allowed-tools`: Optional prompt-free permission grants for the invocation turn, not tool restrictions; use `disallowed-tools` to remove tools from the pool

Skills can have a `references/` subdirectory for supporting documentation.

When you create or edit a user-invoked skill (`disable-model-invocation: true`), give it `agents/openai.yaml` with `policy.allow_implicit_invocation: false`, so Codex (which reads this collection through `.agents/skills`) treats it as user-invoked too.

## Directory structure

```
skills/<name>/
├── SKILL.md                    # Main skill definition
├── package.json                # Workspace member (name, version, type:module, deps, scripts)
├── scripts/                    # Executable scripts (Claude runs these)
│   ├── main-script.ts          # Primary script
│   ├── main-script.test.ts     # Test file (same directory, .test.ts suffix)
│   ├── helper.ts               # Additional scripts
│   └── testdata/               # Static test fixtures
└── references/                 # Documentation, templates, static data (NOT executable)
    └── *.md
```

## Standards

| Aspect            | Standard                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Location**      | All executable scripts go in `scripts/` subdirectory                                                                                        |
| **Runtime**       | Bun + TypeScript; no bash scripts. Prefer Effect-TS for nontrivial script logic. Each skill has its own `package.json` in `skills/<name>/`. |
| **Path notation** | Use `$SKILL_DIR` in documentation to reference the skill root                                                                               |
| **Tests**         | Place test files alongside scripts with `.test.ts` suffix; vitest via `bun run test`                                                        |
| **Test fixtures** | Use `scripts/testdata/` directory. Excluded from lint/fmt via `package.json`                                                                |
| **Separation**    | `scripts/` = executable code, `references/` = docs/templates/static data                                                                    |
| **File naming**   | Use lowercase with hyphens for all reference files (e.g., `error-patterns.md`)                                                              |

All skill scripts are written in Bun (TypeScript); bash scripts are not allowed. This ensures:

- Cross-platform compatibility (macOS, Linux, Windows)
- Type safety and better error handling
- Consistent runtime environment
- Easier testing and maintenance

Prefer Effect-TS in scripts that perform meaningful I/O, shell commands,
parsing, branching, retries, cleanup, or user-facing error handling. Add
`effect` to the skill package, model expected failures with typed errors, compose
logic with `Effect.gen`, and run effects at the CLI boundary. Plain Bun
functions are acceptable for tiny pure helpers where Effect would add ceremony
without improving control flow or errors.

## Example SKILL.md script section

````markdown
## Scripts

Run the analysis script:

```bash
bun $SKILL_DIR/scripts/analyze.ts <input> [options]
```

Where `$SKILL_DIR` is the base directory Claude Code reports when the skill loads.
````

## Tests

Tests run on vitest on Bun (`vitest.config.ts` at the root). Import plain test
utilities from `vitest` and Effect tests from `@effect/vitest`:

```ts
import { describe, expect, vi } from "vitest";
import { it, layer } from "@effect/vitest";
```

Run tests for one skill, from the skill folder or the root:

```bash
cd skills/<name> && bun run test
bun --bun vitest run skills/<name>/
```

A skill CLI exposes a run Effect that takes argv: env through Effect `Config`,
output through `Console`, exit codes as a typed `CliExit` failure, and only the
entry point calls `process.exit`. Tests drive it in-process with layers; see
`.claude/rules/testing.md`.

## What goes where

| Content Type            | Location            | Examples                                      |
| ----------------------- | ------------------- | --------------------------------------------- |
| Scripts Claude executes | `scripts/`          | `analyze.ts`, `check-updates.ts`, `export.ts` |
| Script tests            | `scripts/`          | `analyze.test.ts`, `check-updates.test.ts`    |
| Test fixtures           | `scripts/testdata/` | Static fixture files for deterministic tests  |
| Documentation           | `references/`       | `architecture.md`, `api-guide.md`             |
| Templates/schemas       | `references/`       | `manifest-schema.md`, `templates/*.yml`       |
| Static data             | `references/`       | `patterns/*.md`, `examples/`                  |

## Workspace registration

Skills with executable scripts are workspace members via the root `package.json` workspaces glob (`["skills/*"]`). Any skill directory that contains its own `package.json` is automatically discovered. No manual registration is required.

## Hot reload

Skills hot-reload immediately after edits (no Claude Code restart needed). This means changes to `SKILL.md` or `scripts/*.ts` take effect on the next invocation without restarting Claude Code.

## Documentation sync

When adding or removing a skill, update the skills table in `README.md` so the documented skill list stays in sync with the actual contents of `skills/`.
