# Delegate harness and machine policy

Coordinate stores the user's local delegate-harness, machine and role-model choices in `<state_dir>/delegate-harness-policy.json`, where `state_dir` comes from `COORDINATE_CONFIG` or defaults to `~/.local/state/coordinate`. The file is shared by domains using that same state directory. It is not repository policy and does not sync by itself.

## Effective behavior

Only Pi and Claude are represented. A missing policy file preserves the legacy harness selection: both are enabled and there is no implicit default, and seeds the roles `implementer`, `reviewer`, `researcher` and `retro` with no model assigned. New launches accept an omitted `--harness` only when the effective policy has an enabled default. Otherwise pass `--harness pi|claude`; an explicit harness that is disabled is refused. Coordinators must pass `--role <name>` while the effective scope has roles. Child `pr-review` or `code-review` launches default to `reviewer`, and child `retro` launches default to `retro`; other child launches may omit `--role`.

Policy state is checked before launch side effects. Invalid policy files fail closed. A queued retry must pass the same authorized `--harness` explicitly, then rechecks current policy and capacity; a refused retry leaves its queue entry intact. `--over-budget` affects only the capacity limit and never bypasses harness policy.

Resume uses the harness and machine recorded for the ended session and refuses if either is currently disabled. It never substitutes the current default. Policy edits affect later launches and resumes only; they do not stop, relabel, or otherwise change running sessions. `coordinate start` and `coordinate status --resume` show effective policy. The existing watcher coalesces policy notifications and sends them only to domains whose effective enabled/default selection (harnesses and machines), or the list of harnesses or machines their override enables that global disables, changed; a domain with an override gets a `reenabled` attribute on that event. Once any machine policy applies, the event also carries `machines` and `default-machine`, and an override that re-enables machines adds `reenabled-machines`. The Backlog panel's header cog opens a settings window on the global defaults (on Domains) or the current domain (on a domain page), with an Inherit global switch per domain; Save writes the changes through the same `harness-policy` commands and revision checks. The machine rows (Enabled machines, with Any machine then each machine `show --json` lists, and Default machine) sit under the harness rows and follow the same Inherit global switch. Its domain pane warns when an override enables a harness or machine global disables and notes when an override only copies global (it will not follow later global changes), and its global pane names each domain whose override keeps a harness or machine that global disables. There is no Codex adapter.

## Machines

A selection's machines say where delegates may start: `any` machine (the legacy value) or a list of Herdr machine names, plus an optional default machine. Names are stored canonically: `local` and this host's hostname become this core's Herdr name, and a set refuses a name neither this core nor `hc machine ls` knows.

- `--machine <name>` naming a disabled machine is refused, as is a launch on the coordinator's own machine when that machine is disabled.
- A coordinator's `--repo` launch that gets its own space and omits `--machine` starts on the default machine when there is one, so [remote.md](remote.md) applies when the default is another machine. `--cwd`, `--worktree` and `--no-space` launches, and child reviews, ignore the default and start on the caller's machine.
- A queued retry still needs the machine it was queued for; pass the same `--machine` when the default has changed since.
- Coordinator spawns are not governed by machine policy.

## Models and harness quirks

A role maps to one model per harness in the effective global or domain selection. The `Harness` settings dialog lets the user add, rename and remove roles, then choose a model for Pi and Claude Code. A role with no model for the selected harness omits `--model`, uses that harness's default and says so in the launch output. An explicit `--model` overrides the role mapping.

- The panel reads model options from `coordinate harness-policy models --json`; it never runs a harness CLI itself. Pi's list comes from `pi --list-models` and uses `provider/model` IDs. Claude Code offers its documented aliases `opus`, `sonnet`, `haiku` and `fable`, plus a custom full model ID.
- Coordinators pass `--role <name>`; a child review or retro may omit it for the defaults above. For child launches with another purpose, `--role` is optional.
- Pi with no model mapping keeps its default `auto` model; an explicit `--model` should be used only for a concrete reason after verifying the ID with `pi --list-models`.
- Claude Code may open its folder trust dialog in a worktree its machine has not trusted yet (a remote delegate's especially); like any dialog, it is the user's to answer in that tab.
- Say the role, harness and model choice or default fallback in one line.

## Policy document

A saved file has `schemaVersion: 3`, a positive integer `revision`, a required `domains` object, and an optional `global` selection. A selection is the complete value `{ "enabled": ["pi", "claude"], "default": "pi", "machines": { "enabled": "any", "default": null }, "roles": [{ "name": "implementer", "models": { "pi": "openai/gpt-5", "claude": "opus" } }] }`; the harness default is `null` or an enabled harness, the machine default is `null` (the coordinator's own machine) or an enabled machine, and each role model is omitted for that harness's default or a non-empty model ID. Either enabled list and the role list may be empty. Version 1 files (selections without machines or roles) and version 2 files (without roles) still read with legacy machines and seeded example roles; the next write saves version 3. An older CLI refuses the file rather than misreading it. Unknown fields, versions, harnesses, malformed selections or machine names, duplicates, and defaults outside the enabled set make the file invalid. Invalid state is reported as an error and is never replaced with legacy defaults.

When `global` is absent, the effective global selection is the legacy Pi-and-Claude-enabled, no-default value. A domain omitted from `domains` inherits that global selection. An entry in `domains` replaces the whole selection, harnesses and machines together; it does not merge with global values, so a domain override can enable a harness or machine the global policy disables. Text views then print a warning naming the `coordinate harness-policy domain-reset <domain> --expected-revision <n>` command that restores inheritance, with one note per such domain on the global view and `global-set`. `coordinate harness-policy show --domain <domain>` reports the source, mode, effective value, file path, and revision; its JSON carries `domain.reenabled` and `domain.reenabledMachines` (the harnesses and machines the override enables that global disables, empty when none; `any` when the override allows every machine and global lists some), `global.reenabledBy` (each domain with either list non-empty), and `machines` (`{ local, others }`, the machines Herdr knows, for an editor; empty when Herdr could not be asked).

## Commands

Read current state before writing, and pass its revision with every mutation:

```sh
coordinate harness-policy show --json
coordinate harness-policy show --domain <domain> --json
coordinate harness-policy global-set --enabled pi,claude --default pi --expected-revision <revision>
coordinate harness-policy domain-set <domain> --enabled claude --default claude --expected-revision <revision>
coordinate harness-policy global-set --machines nuc,studio --default-machine nuc --expected-revision <revision>
coordinate harness-policy global-set --roles-json '[{"name":"implementer","models":{"pi":"openai/gpt-5","claude":"opus"}}]' --expected-revision <revision>
coordinate harness-policy models --json
coordinate harness-policy domain-reset <domain> --expected-revision <revision>
```

Use `--enabled none --no-default` for an empty enabled set. With `--enabled`, specify exactly one of `--default <pi|claude>` or `--no-default`; with `--machines any|none|<a,b>`, exactly one of `--default-machine <name>` or `--no-default-machine`. Give the harness group, the machine group, `--roles-json` or any combination: a group left out keeps the scope's current effective value (for a new domain replacement, global's). `--roles-json` is the complete role list as JSON; pass `[]` to remove all roles. Names are unique lowercase kebab-case identifiers up to 32 characters. The panel uses this role-list path for its add, rename and remove controls, and saves with the same expected-revision check. A domain replacement can be set only for an existing domain. `domain-reset` removes a replacement and restores inheritance; it can also clear an orphaned entry left by manual state editing.

The file revision increases on committed edits. Writers serialize through the state lock and compare `--expected-revision` while holding it. A stale revision is refused with the current revision and instructions to show again, preventing two CLI editors from silently overwriting one another. Read-only show reads the atomically replaced file. Use the CLI as the writer; direct file edits do not participate in locking or stale-write checks.

Anyone who can invoke the CLI and write to the configured state directory can edit this local policy. It has no separate role or identity ACL and is not a security boundary.

## Domain rename

`coordinate backlog rename` refuses to rename a source or target domain while either has a harness replacement. This avoids silently moving an override or activating an orphaned target override. Show the affected domain policy, then explicitly reset its replacement with the current revision before retrying the rename. Global settings and inherited domains do not prevent rename. The rename guard and policy edits share a lock, so an override cannot be added between the check and rename.
