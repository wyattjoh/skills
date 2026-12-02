# Delegate harness and machine policy

The user's delegate-harness, machine and role-model choices live in `<state_dir>/delegate-harness-policy.json`, shared by every domain on that state directory. It is local state, not repository policy, and does not sync by itself. Anyone who can run the CLI against that state directory can edit it; it is not a security boundary.

## Effective behavior

Only Pi and Claude are supported. With no policy file, both are enabled with no default, and the roles `implementer`, `reviewer`, `researcher` and `retro` exist with no model. An invalid file fails closed: launches are refused with the error rather than falling back to defaults.

- **Launch**: omit `--harness` only when the effective policy has an enabled default; a disabled harness is refused. A coordinator passes `--role <name>` while the effective scope has roles; child `pr-review` and `code-review` launches default to `reviewer`, and child `retro` launches to `retro`. Policy is checked before any launch side effect.
- **Queued retry**: pass the same `--harness` (and `--machine`, if the default machine has changed) it was queued with; it rechecks current policy and capacity, and a refused retry keeps its queue entry. `--over-budget` lifts only the capacity limit, never policy.
- **Resume** uses the harness and machine recorded for the ended session, never the current default, and is refused while either is disabled.
- **Edits** apply to later launches and resumes only; running sessions are untouched. The watcher sends a policy event to each domain whose effective selection changed, with `reenabled` and `reenabled-machines` attributes when a domain override enables what global disables.

`coordinate start` and `coordinate status --resume` show the effective policy. The user may also edit it from the Backlog panel's settings, which writes through the same commands.

## Machines

A selection's machines say where delegates may start: `any` (the default) or a list of Herdr machine names, plus an optional default machine. `local` and this host's name are stored as this core's Herdr name, and a name neither this core nor `hc machine ls` knows is refused; a machine that list marks `temporary` counts as unknown.

- `--machine <name>` naming a disabled machine is refused, as is a launch on the coordinator's own machine when it is disabled.
- A coordinator's `--repo` launch with its own space and no `--machine` starts on the default machine when there is one, so [remote.md](remote.md) applies when that is another machine. `--cwd`, `--worktree` and `--no-space` launches, and Coordinate child-review delegates, start on the caller's machine.
- Coordinator spawns are not governed by machine policy.

## Models and harness quirks

A role maps to one model per harness and may carry a `description`: one line (up to 400 characters) saying when a coordinator should choose it. `harness-policy show` lists each role with its description once any role has one, and a launch refused for a missing or unknown `--role` names each role with its description. A role with no model for the chosen harness launches without `--model` on that harness's default and says so; an explicit `--model` overrides the role. `coordinate harness-policy models --json` lists the choices: Pi's `provider/model` IDs from `pi --list-models`, and Claude Code's aliases `opus`, `sonnet`, `haiku` and `fable` (or a full model ID). Pi discovery runs in the caller's directory environment through the login-shell and direnv wrapper; pass `--cwd <dir>` to choose the directory. The JSON includes the resolved `cwd` and effective `PI_CODING_AGENT_DIR`; a blocked `.envrc` is reported in Pi's error.

- Pi without a mapping keeps its `auto` model. Pass an explicit Pi `--model` only for a concrete reason, after checking the ID in `pi --list-models`.
- Claude Code worktree launches (`--repo` and `--worktree`) may inherit project trust only when the main checkout is already trusted in that machine's Claude config and `.claude/settings.json`, `.claude/settings.local.json`, and `.mcp.json` are byte-identical between checkout and worktree. Ancestor `.mcp.json` files are also in Claude's trust boundary. Propagation is refused if `.claude/.mcp.json` or `.claude/worktrees/.mcp.json` exists in the checkout, because these are ancestors of the nested worktree but not the main checkout. The config write is fail-closed for malformed JSON and preserves unrelated project entries. This does not apply to `--cwd` or Pi. If the conditions are not met, Claude's dialog remains for the user to answer.
- Report the role, harness and model (or the default fallback) in one line.

## Scopes

A domain with no entry inherits the global selection. A domain entry replaces the whole selection (harnesses, machines and roles together) rather than merging, so it can enable a harness or machine global disables, and it stops following later global changes. `coordinate harness-policy show --domain <domain>` reports the source, effective value and revision, and text views warn about such overrides with the `domain-reset` command that restores inheritance. Older CLIs refuse a newer policy file rather than misread it.

## Commands

Read the current revision before writing, and pass it with every mutation; a stale revision is refused with the current one, so show again and retry. Edit through the CLI only, so writes stay serialized and revision-checked.

```sh
coordinate harness-policy show --json
coordinate harness-policy show --domain <domain> --json
coordinate harness-policy global-set --enabled pi,claude --default pi --expected-revision <revision>
coordinate harness-policy domain-set <domain> --enabled claude --default claude --expected-revision <revision>
coordinate harness-policy global-set --machines nuc,studio --default-machine nuc --expected-revision <revision>
coordinate harness-policy global-set --roles-json '[{"name":"implementer","description":"Builds a scoped change from a brief.","models":{"pi":"openai/gpt-5","claude":"opus"}}]' --expected-revision <revision>
coordinate harness-policy models --json
coordinate harness-policy models --cwd <dir> --json
coordinate harness-policy domain-reset <domain> --expected-revision <revision>
```

`--enabled` takes exactly one of `--default` or `--no-default` (`--enabled none --no-default` disables all), and `--machines any|none|<a,b>` exactly one of `--default-machine` or `--no-default-machine`. A group left out keeps the scope's current effective value. `--roles-json` is the complete role list (`[]` removes all); names are unique lowercase kebab-case, up to 32 characters. `domain-set` needs an existing domain, and `domain-reset` also clears an orphaned entry.

## Domain rename

`coordinate backlog rename` refuses while the source or target domain has a replacement, so an override is never moved or activated silently. Show that domain's policy, `domain-reset` it with the current revision, then retry the rename.
