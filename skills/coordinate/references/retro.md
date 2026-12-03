# Retro

Read this when a `settled` event carries `retro="due"`, or when you end a delegate right after `verify --problem`.

## When one is due

A `settled` event with `retro="due"` names the `session` and says why in `reason`: `problem` (a problem verdict newer than the session's last retro), `resumes` (two or more), or `every-5th` (every fifth eligible settled delegate session in the domain; retro sessions do not count). Retro sessions are excluded from automatic sampling, but can still be launched manually. A re-retro after a later problem verdict adds `since-turn`, so the retro covers only the turns after the last one. The CLI decides when a retro is due; it builds that decision into the next settle, so for a delegate you end right after `verify --problem`, launch the retro yourself.

## Launch

After you verify the delegate, launch the retro as a read-only delegate filed under the item. `--role retro` can file under a closed item without reopening it. If the item is archived, or a closed item needs a capacity queue entry, create an open holder with `coordinate item add "Retro for <id>"` and pass its id to `--item`. Delegate names allow 32 characters of lowercase letters, digits, `-` and `_`, so shorten `retro-<name>` to fit.

```sh
coordinate delegate retro-<name> --task "retro <name>" --no-space --cwd "$(coordinate wiki path)" --skill retro --role retro --args "harness <pi|claude> session <session> cwd <its cwd> transcript <absolute path when known>[ since-turn <n>]" --brief <brief> --item <id>
```

The retro may look the session up in a session-history tool such as atuin threads or Pensieve. If neither is available, it can use a supplied transcript path. When available, pass the transcript path: Claude Code transcripts are under `~/.local/share/agents/claude/projects/<slug>/`; Pi stores the session UUID's JSONL under `$PI_CODING_AGENT_DIR/sessions/` (`~/.pi/agent/sessions/` when that variable is unset). Use a transcript only when its header matches both the session ID and cwd; evidence from it is numbered by local transcript line.

The retro counts against the budget like any delegate. Its brief and REPORT.md sit under the wiki's ignored `.scratch/retro-<name>/`, and it leaves the wiki to you. Its brief tells it to file each candidate as a finding, writing the Markdown detail to a file so the shell passes it literally: `coordinate finding add "<title>" --kind opportunity --source retro:<name> --detail-file <path>`.

## When it settles

Verify it, write a `type: retro` page ([wiki.md](wiki.md)) carrying the report's substance with `delegate:retro-<name>` and `session:<session>` in `sources` (not the report's path, which stays in ignored `.scratch/`), `wiki commit`, and end it. The candidates wait for the user as findings.
