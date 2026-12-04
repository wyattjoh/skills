# Claude Code coordinator

Read this when this session runs in Claude Code and a command reports `watcher unavailable`, or before you put a backlog ask to the user in a question tool.

## Watch fallback

If this terminal holds the lease and no watcher is running, run `bun "$SKILL_DIR/scripts/coordinate.ts" watch --follow 2>&1` in the Monitor tool with `timeout_ms: 1800000`, adding `--role manager` in the manager domain. Stop this Monitor through Claude Code before restarting or initiating a takeover from the successor. Do not use the fallback to replace another terminal's watcher.

Events arrive as the same `<event>` elements as from the watcher terminal. Control lines are plain text and end the watch: `alive` (nothing happened before the time limit), `blind` (Herdr, or the herdr-doc state home, could not be read three times), `owner gone` (the coordinator no longer runs), and `stopped` (replaced or stopped on purpose).

- Re-arm after `blind`, `owner gone`, or an exit with no line; leave it down after `stopped`.
- On Monitor expiry, run `coordinate status --resume`, and re-arm the Monitor when it still cannot launch a watcher terminal. An expiry with no events says nothing about idle delegates: run `coordinate status` before re-arming.

## Worktree folder trust

For Claude Code only, Coordinate may set `hasTrustDialogAccepted` for a new or reused worktree when the main checkout is already trusted in the active Claude config (`$CLAUDE_CONFIG_DIR/.claude.json`, or `~/.claude.json`) and `.claude/settings.json`, `.claude/settings.local.json`, and `.mcp.json` match byte-for-byte. Ancestor `.mcp.json` files are part of the trust boundary. Propagation is refused if `.claude/.mcp.json` or `.claude/worktrees/.mcp.json` exists in the checkout, because these are ancestors of the nested worktree but not the main checkout. A malformed config or any mismatch leaves trust unchanged. `--cwd` is never auto-trusted; Pi is unaffected. The update re-reads before its atomic replacement and retains unrelated config entries.

## Questions

The question tool for a backlog ask you need answered now is `AskUserQuestion`. Use the prompt printed by `coordinate ask`; its PreToolUse hook checks that every question matches an open ask in this coordinator's domain: the ask's exact question, optionally followed by more text. A refusal lists the open asks' questions.
