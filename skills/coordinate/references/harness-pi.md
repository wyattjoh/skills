# pi coordinator

Read this when this session runs in pi and a command reports `watcher unavailable`.

## Watch fallback

If this terminal holds the lease and no watcher is running, run one-shot `watch` unawaited (adding `--role manager` in the manager domain). Act on its output when it arrives, then run it again after handling the batch. Cancel the fallback before restarting or initiating a takeover from the successor; do not replace another terminal's watcher:

```js
$`bun "$SKILL_DIR/scripts/coordinate.ts" watch`
  .timeout(7_200_000)
  .nothrow()
  .then((out) => log(out.stdout));
```

Events arrive as the same `<event>` elements as from the watcher terminal. Control lines are plain text: `alive` (nothing happened before the time limit), `blind` (Herdr, or the herdr-doc state home, could not be read three times), `owner gone` (the coordinator no longer runs).

## Questions

Use the exact question-tool prompt printed by `coordinate ask`; the tool is `ask_user_question`. Pi does not load skill-frontmatter tool hooks, so the coordinator's Pi configuration must load the guard extension.

## Watch messages mid-step

Finish the current step before handling a watch message that arrives mid-step.
