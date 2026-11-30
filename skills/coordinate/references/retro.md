# Retro

Read this when a `settled` event carries `retro="due"`, or when you end a delegate right after `verify --problem`.

## When one is due

A `settled` event with `retro="due"` says why in `reason`: `problem` (a problem verdict newer than the session's last retro), `resumes` (two or more), or `every-5th` (the domain's fifth, tenth, ... settled delegate session). It also names the `session`; a re-retro after a later problem verdict adds `since-turn`, the turn of the last retro, so the retro covers only the turns after it. The CLI decides and keeps the markers: each session gets one routine retro at most, and only a newer problem verdict fires again. The decision is made when the settled event is built, so a `--problem` verdict shows on that session's next settle; for a delegate you end right after `verify --problem`, launch the retro yourself with the same command.

## Launch

Pass the source harness (`pi` or `claude`), session ID, cwd, and exact local transcript path when known in the retro arguments. The retro looks the session up once in a session-history tool, confirming the tool name through the active harness's discovery or authoritative tool manifest: atuin threads (`atuin_threads_search`, then `atuin_threads_read`) when the session has them, otherwise Pensieve for the recorded harness. On not-found, use the supplied transcript path; otherwise use the matching local harness store. For Claude Code, the fallback is `~/.local/share/agents/claude/projects/<slug>/`. For Pi, find the session JSONL by its session UUID under `$PI_CODING_AGENT_DIR/sessions/` (the active Profile's Pi directory; `~/.pi/agent/sessions/` only when that variable is unset). Verify the transcript header matches both session ID and cwd before relying on it, and label evidence numbering as local transcript lines when using that fallback.

After you verify the delegate, launch the retro as a read-only delegate filed under the item. Delegate names are limited to 32 characters and may contain only lowercase letters, digits, `-` and `_`; shorten `retro-<name>` to fit when needed.

```sh
coordinate delegate retro-<name> --task "retro <name>" --no-space --cwd "$(coordinate wiki path)" --skill retro --role retro --args "harness <pi|claude> session <session> cwd <its cwd> transcript <absolute path when known>[ since-turn <n>]" --brief <brief> --item <id>
```

It counts against the budget like any delegate. Its brief and REPORT.md sit under the wiki's ignored `.scratch/retro-<name>/`; file each candidate's Markdown detail to a file, then use `coordinate finding add "<title>" --kind opportunity --source retro:<name> --detail-file <path>`. This preserves Markdown literally at the shell boundary. The retro never edits the wiki.

## When it settles

Verify it, write a `type: retro` page ([wiki.md](wiki.md)) carrying the report's substance, with `delegate:retro-<name>` and `session:<session>` in `sources` (the report stays in the ignored `.scratch/`, so never cite its path), `wiki commit`, and end it. The candidates wait for the user as findings.
