# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this
repository.

## Overview

This repository is a public collection of Claude Code skills and agents for software
development workflows. There is no application to build: skills are Markdown (`SKILL.md`)
with optional Bun/TypeScript helper scripts, and agents are single Markdown files.

For how Claude Code auto-loads skills, agents, rules, and memory, see
[`.claude/references/claude-code-loading.md`](.claude/references/claude-code-loading.md).

## Repository structure

```
skills/              # one directory per published skill, each with a SKILL.md (plus optional scripts/ and references/)
agents/              # one Markdown file per agent
plugins/             # optional plugins beside the root one (e.g. to-code: a Claude Code mod plus a pi extension); plugins/coordinate/herdr holds Herdr mods, not a plugin
.claude-plugin/      # plugin.json and marketplace.json, so the repo installs as a Claude Code plugin
.claude/skills/      # skills internal to this repo, not published (e.g. writing-skills-update)
.claude/references/  # shared reference docs for authoring in this repo, plus pinned dependency submodules
.claude/rules/       # path-scoped authoring conventions for this repo
package.json         # Bun workspace root (workspaces: ["skills/*", "plugins/*"])
justfile             # symlink management for installing agents/ into ~/.claude/agents/
```

Skills under `skills/` are the published collection and belong in the `README.md`
table. Skills under `.claude/skills/` are repo-internal tooling: they load
automatically when working in this repository and are not listed in `README.md`.

## Path-scoped rules

Conformance rules live in `.claude/rules/` and auto-activate via `paths:` frontmatter when
Claude edits matching files:

| Rule                                     | Scope            | Purpose                                                      |
| ---------------------------------------- | ---------------- | ------------------------------------------------------------ |
| [`skills.md`](.claude/rules/skills.md)   | `skills/**`      | SKILL.md format, Bun/TypeScript scripts, directory structure |
| [`agents.md`](.claude/rules/agents.md)   | `agents/**/*.md` | Agent frontmatter fields, reload behavior, validation        |
| [`plugins.md`](.claude/rules/plugins.md) | `plugins/**`     | Shared mod/pi core, adapters, the two test runners           |
| [`testing.md`](.claude/rules/testing.md) | All files        | Positive, exact test expectations instead of negated chains  |

## Authoring skills

- Invoke the `skills-skill` skill before creating or editing a skill.
- One directory per skill under `skills/`, containing a `SKILL.md`. Co-locate `scripts/`
  and `references/` inside the skill directory as needed.
- Frontmatter requires `name` and a `description` with trigger phrases so the skill
  activates reliably.
- Helper scripts use Bun + TypeScript. Run `bun run test` to exercise their tests.

## Authoring agents

- One Markdown file per agent under `agents/`. Restart Claude Code to load agent changes.
- Follow the frontmatter conventions in [`.claude/rules/agents.md`](.claude/rules/agents.md).

## Coordinate MCP pilot

`.mcp.json` registers the coordinate MCP server (`skills/coordinate/scripts/mcp-server.ts`) for this repo only, as a pilot, over stdio. Its typed tools call the same library code as the CLI: reads `backlog_show` (open records by default, `done` adds closed ones, `id` reads one, `policies` adds policies), `policy_list`, `status` (ended delegates only counted unless `ended`) and `retro_list` (running retros unless `done`); writes `item_add` and `item_update` (both take `pr` to link pull requests, which subscribes them; `item_update` also `removePr`), `item_ask`, `item_answer`, `item_close`, `finding_add`, `finding_close`, `finding_promote`, `retro_close` and `backlog_focus`. `domain` is optional everywhere and defaults from the calling terminal's `fleet.domain` label, as in the CLI. Every Markdown prose parameter carries the `Markdown` suffix (`questionMarkdown`, `contextMarkdown`, `whyMarkdown`, `noteMarkdown`, `answerMarkdown`, `decisionsMarkdown`, `detailMarkdown`, `outcomeMarkdown`, `focusMarkdown`), as the CLI's `-md` flags do; labels and ids stay plain. `item_ask` and `item_answer` also take a finding id (`f2`): a finding answer needs `askId` and a plain `answer`, as `finding answer` does. `finding_add`, `finding add` and `scripts/outbox.ts validate` (a standalone copy of the check, kept identical by a test) refuse a Markdown detail missing any of **What**, **Where**, **Why it matters**, **Suggested fix**. The CLI stays canonical for delegates, the panel, the question hook and remote outboxes.

## Plugin packaging

The repository root is a Claude Code plugin (`wyattjoh`) and the marketplace
(`wyattjoh-skills`), defined in `.claude-plugin/`. The marketplace also lists each optional
plugin under `plugins/` (except `plugins/coordinate`, which ships Herdr mods only), so installing `wyattjoh` never pulls them in. It also lists plugins from other repositories as unpinned `github` sources (the README table names them). An entry's `name` must match that repo's own `plugin.json` name; a repo with only a `skills/` folder and no `plugin.json` takes `"strict": false`. The root plugin relies on the default
`skills/` and `agents/` directories, so new skills and agents ship without manifest
edits. `version` is intentionally omitted so installs track the commit SHA. Run
`claude plugin validate .` after touching either manifest.

## Available scripts

| Command                | Description                                            |
| ---------------------- | ------------------------------------------------------ |
| `bun run verify`       | The gate (pre-push and CI): see below                  |
| `bun run test`         | Run the vitest suite on Bun (`vitest.config.ts`)       |
| `bun run check`        | Type-check skill TypeScript files (`tsc --noEmit`)     |
| `bun run lint`         | Lint with oxlint, any warning fails (`.oxlintrc.json`) |
| `bun run format`       | Format with oxfmt (config: `.oxfmtrc.json`)            |
| `bun run format:check` | Verify formatting without writing                      |
| `bun run knip`         | Find unused files, deps, and exports (`knip.json`)     |
| `just link`            | Symlink `agents/*.md` into `~/.claude/agents/`         |
| `just unlink`          | Remove agent symlinks pointing at this checkout        |

`bun run verify` (`scripts/verify.ts`) is the one gate: the pre-push hook and CI run it, and
a passing run is what a commit or brief stop point means by "checks pass". It runs
`bun install --frozen-lockfile` in the root and `plugins/coordinate/herdr` every time (a no-op
install is well under a second, and it updates a stale `node_modules` after a dependency
bump), then runs format:check, lint, knip, check, the vitest suite (`bun run test`), `just check` in
`plugins/coordinate/herdr` and the to-code Claude mod suite (`claude plugin test .` in
`plugins/to-code`). It runs every step, prints a pass/fail table and writes each step's log to
`.scratch/verify/`. CI and Claude Code cloud sessions (`CLAUDE_CODE_REMOTE=true`) have no
Herdr, so there the Herdr step runs only its tests and render-sync, and the mod suite is skipped there (no Claude Code) and wherever `claude` is
not on PATH.

## Documentation

Update `README.md` whenever a skill or agent is added, removed, or renamed, so the
agents and skills tables match the actual contents of `agents/` and `skills/`.

## Dependency References

Upstream repositories are registered as pinned git submodules under `.claude/references/`.
They are for read-only reference only; do not edit files inside these paths.

| Dependency              | Version / Tag    | Path                                               | Repository                                                       | Pin (commit SHA)                           |
| ----------------------- | ---------------- | -------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------ |
| Catppuccin              | `v0.2.0`         | `.claude/references/catppuccin`                    | https://github.com/catppuccin/catppuccin.git                     | `9de299f8f1702fe4fb4e439adfd04b5623e7b77f` |
| Composable Architecture | `1.26.2`         | `.claude/references/swift-composable-architecture` | https://github.com/pointfreeco/swift-composable-architecture.git | `377da4061db10d26337a71bb279c506bb951f50f` |
| Effect                  | `effect@4.2.0`   | `.claude/references/effect`                        | https://github.com/Effect-TS/effect.git                          | `b16fde22dd9ade441a56c0b05006b171cf3a31a8` |
| jev-doc-search          | main@7b1008c     | `.claude/references/jev-doc-search`                | https://github.com/VectifyAI/jev-doc-search.git                  | `7b1008c437c8c9a88da8a427a76052fb0454977a` |
| Varlock                 | `varlock@1.26.0` | `.claude/references/varlock`                       | https://github.com/dmno-dev/varlock.git                          | `a2089ccdf2c598321efc266d889d34b0e053230a` |

The `effect` reference is a documentation snapshot of the exact release documented by the
`effect` skill. Runtime scripts target the current Alchemy-compatible stable release separately from
that documentation corpus. For script API changes, use the skill's package manifest and matching installed
Effect source. The checkout carries upstream `MIGRATION.md`, `migration/`, `LLMS.md`, and `ai-docs/`
directories.

The `alchemy` and `effect` skills must always target the same Effect release. The source of truth is
upstream alchemy's exact pin (`overrides.effect` in its `pnpm-workspace.yaml`), which
`skills/alchemy/scripts/build-skill.ts` records as `source.effectVersion` in
`skills/alchemy/references/manifest.json`. `skills/alchemy/scripts/effect-version.test.ts` fails unless every
Effect version in `skills/effect/` and the documented `effect` submodule release match it, so after regenerating
the alchemy corpus, bump the `effect` skill and the `effect` submodule together in the same change.

To populate locally after a fresh clone:

```sh
git submodule sync
git submodule update --init --depth 1
```

## Conventions

- Use [Conventional Commits](https://www.conventionalcommits.org/): `<type>[scope]: <description>`.
- Never use em dashes in written output, including comments, commit messages, and docs. Use
  commas, parentheses, or separate sentences instead.
