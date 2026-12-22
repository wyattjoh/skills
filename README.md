# Agent Skills

<p align="center">
  <img src="icons/icon.png" alt="Agent Skills icon" width="256" height="256" />
</p>

A curated public collection of reusable [Agent Skills](https://agentskills.io/) and
[Claude Code](https://claude.ai/code) agents for software development workflows.

The skills cover code review, pull requests, release automation, dependency management,
iOS development, research, workspace orchestration, and other repeatable engineering
tasks. Each skill is self-contained, inspectable, and installable on its own.

## Install as a Claude Code plugin

This repository is also a Claude Code plugin marketplace. Installing the `wyattjoh` plugin
loads every skill under `skills/` and every agent under `agents/` in one step, and
`/plugin update` keeps them current:

```bash
claude plugin marketplace add wyattjoh/skills
claude plugin install wyattjoh@wyattjoh-skills
```

Inside a Claude Code session, the equivalent commands are
`/plugin marketplace add wyattjoh/skills` and `/plugin install wyattjoh@wyattjoh-skills`.

Plugin skills are namespaced by the plugin name, so `pr-create` runs as
`/wyattjoh:pr-create`. Claude Code ignores `permissionMode` in plugin-shipped agents, so
agents such as `researcher` that start in plan mode when linked with `just link` start in
the session's mode when loaded from the plugin. The manifests live in
[`.claude-plugin/`](.claude-plugin/).

### Optional plugins from other repositories

The marketplace also lists these plugins as `github` sources that track each repository's default branch, so they install without adding another marketplace. Installing `wyattjoh` never pulls them in:

| Plugin              | Repository                                                          | What it adds                                                                    |
| ------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `mattpocock-skills` | [mattpocock/skills](https://github.com/mattpocock/skills)           | Matt Pocock's engineering skills: grilling, specs and tickets, TDD, code review |
| `pando`             | [wyattjoh/pando](https://github.com/wyattjoh/pando)                 | The `pando` CLI for Git worktrees                                               |
| `forgejo`           | [wyattjoh/forgejo](https://github.com/wyattjoh/forgejo)             | The `forgejo` CLI in agent mode                                                 |
| `herdr-kit`         | [wyattjoh/herdr-kit](https://github.com/wyattjoh/herdr-kit)         | Herdr mod screens built from `@wyattjoh/herdr-ui`                               |
| `devenv-agents`     | [wyattjoh/devenv-agents](https://github.com/wyattjoh/devenv-agents) | The shared `devenv-agents` module for devenv projects                           |
| `gh-stack`          | [github/gh-stack](https://github.com/github/gh-stack)               | Stacked pull requests with `gh stack`                                           |
| `improve`           | [shadcn/improve](https://github.com/shadcn/improve)                 | Codebase audits that produce plans for other agents to execute                  |
| `cloudflare`        | [cloudflare/skills](https://github.com/cloudflare/skills)           | Cloudflare platform skills and the Cloudflare MCP server                        |
| `clerk`             | [clerk/skills](https://github.com/clerk/skills)                     | Clerk authentication skills and the Clerk MCP server                            |

```sh
claude plugin install <plugin>@wyattjoh-skills
```

### Optional `to-code` plugin (Claude Code and pi)

[`plugins/to-code/`](plugins/to-code/) gives the agent model-callable herdr fleet tools: `fleet_setup`, `fleet_status`, `fleet_wait`, `fleet_read`,
`fleet_send`, and `fleet_watch`. Call `fleet_setup({ panes: ["w1:p2"] })` to get a
session-local `fleetId`, then pass it to other fleet tools to scope results and targets.
A fleet includes all agents in the selected panes' Herdr workspaces, including new workers,
and excludes the coordinator. Keep unrelated workers in separate workspaces. Omitting
`fleetId` preserves global calls; watches and dispatch baselines are independent per fleet.

A watched pane wakes the session when it settles, with its fleet ID in the wake.
A turn that dispatched herdr work with nothing watching it is kept going once.
It does nothing outside herdr. IDs belong to the current
coordinator's memory: recreate fleets and watches after a Pi extension reload or coordinator
handoff, and recreate unknown IDs rather than falling back to global calls.

```bash
claude plugin install to-code@wyattjoh-skills        # Claude Code (a function-hooks mod)
pi install /path/to/skills/plugins/to-code            # pi extension
```

In Claude Code, `watchIntervalMs` and `stopGate` are settable from `/config`.

### Optional coordinate Backlog panel (Herdr)

The `coordinate` skill keeps each domain's backlog as a structured JSON document that its CLI alone writes (`coordinate backlog show` renders it). [`plugins/coordinate/herdr/`](plugins/coordinate/herdr/) builds two Herdr mods that display it: `coordinate-backlog-panel`, the Backlog panel that follows the focused terminal's domain with live delegate status, and `coordinate-backlog-status`, a status block for domains that need attention. The names avoid the hosted Coordinate project's `coordinate-panel` and `coordinate-status` mods, which install into the same Herdr mods folder. It is not a Claude Code plugin and has no marketplace entry. Both mods use `@wyattjoh/herdr-ui` 0.5.0 for shared visual components; their staged builds copy its icons, license, and third-party notices.

```bash
cd plugins/coordinate/herdr
just check      # tests, typecheck and a staged herdr-app check; never touches the live Herdr home
just install    # copies the mods into $HERDR_APP_HOME/mods and adds the key binding
```

## Install skills

Use the open source [Skills CLI](https://github.com/vercel-labs/skills) to browse and
install skills from this repository. The interactive flow lets you choose skills, target
agents, and project or global scope.

With Bun:

```bash
bunx skills@latest add wyattjoh/skills
```

With npm:

```bash
npx skills@latest add wyattjoh/skills
```

Useful variations:

```bash
# List the available skills without installing them
bunx skills@latest add wyattjoh/skills --list

# Install one skill globally for Claude Code
bunx skills@latest add wyattjoh/skills --skill pr-create --global --agent claude-code

# Install every skill globally for Claude Code without prompts
bunx skills@latest add wyattjoh/skills --skill '*' --global --agent claude-code --yes
```

Replace `bunx` with `npx` in any example if you prefer npm.

Some skills use agent-specific features or require an external CLI. Check the selected
skill's `SKILL.md` for its requirements before installing it.

## Install Claude Code agents

The Skills CLI installs the entries under `skills/`. The definitions under `agents/` are
Claude Code subagents and must be installed separately.

Clone the repository, then run `just link` to symlink every agent into `~/.claude/agents/`:

```bash
git clone https://github.com/wyattjoh/skills.git
cd skills
just link
```

`just link` skips any target that already exists, so it never clobbers an agent you wrote
yourself. `just unlink` removes only the symlinks that still point at this checkout.

This repository also keeps project-local discovery links in `.claude/skills/` and
`.claude/agents/`, with `.agents/skills` pointing to the Claude skills directory. Run
`just sync-local` after adding or removing a skill or agent. The test suite checks that the
links match the contents of `skills/` and `agents/`.

To install a single agent instead, symlink it directly:

```bash
mkdir -p ~/.claude/agents
ln -sfn "$PWD/agents/code-reviewer.md" ~/.claude/agents/code-reviewer.md
```

Restart Claude Code after adding or changing an agent definition.

## Skills

| Skill                         | Description                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| 1password                     | Batch 1Password reads and writes through the SDK with one biometric prompt                    |
| alchemy                       | Answer Alchemy (alchemy.run) questions from an indexed local copy of the docs                 |
| beam-me-up                    | Move a Claude Code session, or a bare worktree, to another machine over SSH                   |
| catppuccin-interfaces         | Apply Catppuccin colors with semantic, accessible interface tokens                            |
| claude-sessions               | Query indexed Claude Code conversation history with a Bun CLI                                 |
| clean-storage                 | Reclaim disk space from verified build artifacts and tool caches                              |
| code-walkthrough              | Build an annotated walkthrough page with pinned source and scrolling notes                    |
| converge                      | Loop reviewer and fixer agents over a scope until no blocking findings remain                 |
| coordinate                    | Coordinate one domain's requests through pi or Claude delegates in Herdr spaces               |
| devenv                        | Answer devenv.sh questions from an indexed local copy of the full documentation               |
| dialkit                       | Live parameter tweaking and design exploration in React via dialkit                           |
| driving-ios-simulator         | Drive a booted iOS Simulator: tap, swipe, type, read elements, screenshot                     |
| effect                        | Effect v4 patterns: services, layers, error handling, plus the v3 to v4 migration             |
| er-diagram                    | Build and verify a draggable, offline HTML ER canvas with full schemas and relationship lines |
| executing-workflows-manually  | Run Claude Code workflow scripts in harnesses without the Workflow tool                       |
| harness-handoff               | Transfer a live conversation to Pi or Claude Code in a neighboring Herdr pane                 |
| herdr                         | Control terminals with herdr-core (hc) and visible layout with herdr-app                      |
| herdr-gpui-kit                | Write Herdr mods to GPUI Kit's official coding and design standards                           |
| icon-gen                      | Generate app icons with OpenRouter Gemini and varlock-managed configuration                   |
| iphone-duo-fold               | Fold, rotate and screenshot an iPhone Duo simulator from the shell                            |
| json-inspect                  | Generate JSON Schema from JSON files with genson                                              |
| just                          | Kickstart the just command runner and author justfiles                                        |
| knip                          | Kickstart knip to find and fix unused files, dependencies, and exports                        |
| land-local                    | Rebase, verify, and fast-forward a worktree branch into local main atomically                 |
| linked-docs                   | Retrieve focused evidence from llms.txt sites with Jev-powered hierarchical search            |
| macos-notifications           | Send local macOS Notification Center alerts from task context                                 |
| mermaid                       | Validate, create, and render Mermaid diagrams                                                 |
| name-gen                      | Brainstorm project names, check domains, research conflicts                                   |
| network-topology              | Render a JSON model of nodes, edges, and boundaries as an interactive topology map            |
| new-cli-skill                 | Generate a CLI-usage skill from a name or URL                                                 |
| npm-info                      | Fetch npm package metadata from the registry                                                  |
| pr-create                     | Create a PR from the current branch with a template or generated description                  |
| pr-fix                        | Triage PR review comments and failing CI, then implement agreed fixes                         |
| pr-rebase                     | Rebase onto the latest base, resolve conflicts, force-push with lease                         |
| pr-review                     | Review Git changes with evidence-based findings and optional inline PR submission             |
| publish-npm                   | Set up npm trusted publishing from GitHub Actions or publish the next version                 |
| raycast-dev                   | Build, maintain, and publish Raycast extensions                                               |
| reference-submodules          | Manage context repos as pinned shallow git submodules under `.claude/references/`             |
| release-please                | Configure, operate, and debug release-please                                                  |
| resticprofile                 | Operate the resticprofile CLI for restic backups                                              |
| screenshots                   | Capture app windows atomically without disrupting the user's desktop                          |
| setup-alchemy                 | Bootstrap Alchemy Cloudflare deploys from Forgejo or GitHub CI                                |
| setup-forgejo-renovate        | Set up repository-aware Forgejo Renovate with guarded checkbox triggers                       |
| setup-pre-commit-hooks        | Set up polyglot Git hooks for Rust and TypeScript/Bun checks                                  |
| setup-project-memory          | Capture a session learning into .claude/memory, indexed and wired into CLAUDE.md              |
| simplify-skill                | Simplify skills around goals through an interview and approved rewrite                        |
| skill-audit                   | Audit skill execution for permission denials, tool errors, and corrections                    |
| swift-composable-architecture | Adoption index for The Composable Architecture (TCA 1.26.2), mapped by topic                  |
| swift-sql                     | Type-safe Swift SQL with swift-structured-queries                                             |
| tidy                          | Interactive code simplification with batched approval                                         |
| to-code                       | Coordinate Pi or Claude tickets in Herdr onto a dedicated local run branch                    |
| varlock                       | Kickstart varlock, the encrypted schema-driven dotenv replacement                             |
| vhs                           | Interview-driven terminal screencasts rendered to GIF/MP4/WebM                                |
| whats-next                    | Emit the copy-ready prompt for the next agent session on a wayfinder map                      |
| workspaces                    | Create, operate, and compact multi-repo workspace hubs with enforced memory                   |
| skills-skill                  | Write goal-first agent skills for Claude Code, Codex, and other harnesses                     |

## Claude Code agents

| Agent                  | Description                                                                      |
| ---------------------- | -------------------------------------------------------------------------------- |
| code-reviewer          | Dual-pipeline code review with parallel reviewers and interactive fix delegation |
| conversation-historian | Answer questions from indexed Claude Code history and session patterns           |
| debug-investigator     | Systematically investigates bugs and unexpected behavior                         |
| git-history-explorer   | Searches git history for code evolution and commit patterns                      |
| implementor            | Implements one scoped task, drives its own review loop, and verifies the result  |
| researcher             | Research specialist for online sources and local codebases                       |
| ui-ux-analyzer         | Expert UI/UX analysis and recommendations                                        |
| xcode-builder          | Performs Xcode builds with error parsing and structured reports                  |
| xcode-runner           | Runs Xcode apps on simulators or physical devices                                |

## Repository layout

```text
skills/              # One directory per published skill, with SKILL.md and optional supporting files
agents/              # Claude Code subagent definitions
plugins/             # Optional plugins that ship beside the skills (Claude Code mods, pi extensions, Herdr mods)
.claude-plugin/      # Claude Code plugin and marketplace manifests
.claude/skills/      # Skills internal to this repository, not published
.claude/references/  # Shared authoring documentation and pinned dependency submodules
.claude/rules/       # Repository-specific authoring conventions
```

For details about how Claude Code loads skills, agents, rules, and memory, see
[`.claude/references/claude-code-loading.md`](.claude/references/claude-code-loading.md).

## Contributing

Clone the repository and install its development dependencies with Bun:

```bash
git clone https://github.com/wyattjoh/skills.git
cd skills
bun install
bunx lefthook install
```

Lefthook runs staged formatting and lint checks before commits, then runs type checking
and tests before pushes. Run the repository checks manually before submitting changes:

```bash
bun run test
bun run check
bun run lint
bun run format:check
```

Skills follow the `SKILL.md` format with YAML frontmatter and Markdown instructions.
Helper scripts use Bun and TypeScript. Repository-specific conventions live in
[`.claude/rules/`](.claude/rules/).

Keep the skills and agents tables above synchronized when adding, removing, or renaming
entries.

## License

MIT
