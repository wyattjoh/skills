# Claude Code coordinator

Read this when this session runs in Claude Code and a command reports `watcher unavailable`, or before you put a backlog ask to the user in a question tool.

## Watch fallback

Run `bun "$SKILL_DIR/scripts/coordinate.ts" watch --follow --replace 2>&1` in the Monitor tool with `timeout_ms: 1800000`, adding `--role manager` in the manager domain.

Events arrive as the same `<event>` elements as from the watcher terminal. Control lines are plain text and end the watch: `alive` (nothing happened before the time limit), `blind` (Herdr, or the herdr-doc state home, could not be read three times), `owner gone` (the coordinator no longer runs), and `stopped` (replaced or stopped on purpose).

- Re-arm after `blind`, `owner gone`, or an exit with no line; leave it down after `stopped`.
- On Monitor expiry, run `coordinate status --resume`, and re-arm the Monitor when it still cannot launch a watcher terminal. An expiry with no events says nothing about idle delegates: run `coordinate status` before re-arming.

## Questions

The question tool for a backlog ask you need answered now is `AskUserQuestion`. Use the prompt printed by `coordinate ask`; its PreToolUse hook checks that every question exactly matches an open ask in this coordinator's domain.
