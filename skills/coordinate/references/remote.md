# Remote delegates

A delegate started with `--machine <name>`, or placed by the policy's default machine ([harness-policy.md](harness-policy.md#machines)), runs on another Herdr machine (one `hc machine ls` lists). Remote machines may run Linux or macOS, and remote commands run through the user's login shell (`$SHELL -lc`), so `bun` and other tools belong on that shell's login PATH (for zsh, `~/.zprofile`). On macOS, Herdr core lives in the desktop login session: logging out or rebooting ends delegates until the user logs back in, Claude Code sign-in may need the login keychain unlocked, and privacy controls can block checkouts under Documents, Desktop or Downloads (use a location such as `~/Code`, or grant Herdr access).

## Launch

- `--machine` goes on a `--repo` launch, and the repo needs a checkout recorded for that machine: `coordinate backlog boundary add <repo> --machine <name> --checkout <path>`.
- coordinate preflights that machine (harness, `bun`, git and the base tools on the login PATH, and that the checkout is a Git repository). A refusal names what is missing: file it as setup in that machine's own domain rather than installing it from here.
- The worktree, setup log, brief (with a Delegate outbox section appended, see [brief.md](brief.md#remote-delegates-the-delegate-outbox-variant)) and report all live on that machine, at the usual paths under its checkout. It gets no WIKI.md.
- The coordinator is its parent only when `coordinate delegate` runs in the coordinator's own terminal: Herdr links a remote terminal only to the terminal that starts it, and only one way, so the delegate cannot address its parent.
- The launch counts against that machine's budget; when queued with `--queue-if-full`, retry on its capacity wake with the same `--machine` ([capacity.md](capacity.md)).

## Status and follow-ups

The watcher follows it like a local delegate. `coordinate status` marks it `[<machine>]` and shows its branch in place of PR state, since the branch lives on that machine. `coordinate send`, `end`, `verify`, `item attach` and `item detach` take its name or its `<machine>/tN` address (give the address when two live terminals share a name).

## Verify

At settle the watcher copies its `.scratch` to `<repo>/.scratch/parked/<name>/.scratch/` here, where `<repo>` is the owned path whose checkout there holds its worktree: read REPORT.md from that parked copy first. When the `settled` event carries a `<copy-back>` child, nothing was copied and it says why; read the report with `hc file read --on <machine> <report path>` instead. A remote `settled` event lists no `<wiki>` pages.

Before you verify the diff, run `coordinate fetch <name>` (live or ended). It fetches the branch into the repo here under the same name, fast-forward only, and refreshes the parked copy; nothing is pushed and no forge is called. Then verify and land that local branch exactly as a local delegate's, fetching again after more commits there. fetch refuses when the repo here lacks the branch's base commit or the branch has no commits past it.

## Delegate outbox

The delegate records findings and notifies as lines in `.scratch/OUTBOX.jsonl` on its machine. The watcher applies each line once, even across restarts and resumes: a finding becomes an open finding with source `delegate:<name>`, and a notify arrives as a `notify` event.

## Events

| Event                     | What you do                                                                                                                                                                                                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine-unreachable`     | Names a `machine` hosting one of this domain's delegates that is not connected, once per outage. Its delegates keep their last state and fire their `settled` or `gone` events after it reconnects. Tell the user; if it stays down, file the repair in that machine's own domain. |
| `notify`                  | (`delegate`, `address`) carries a remote delegate's notify line as its text: handle it as that delegate's own notify.                                                                                                                                                              |
| `delegate-outbox-invalid` | (`delegate`, `address`, `line`, `<error>`) names a skipped outbox line: tell the delegate with `coordinate send` to append a corrected line.                                                                                                                                       |

## End and resume

`end` stops the delegate's process tree and the orphans in its worktree on its own machine, and prints each. `coordinate resume <name>` restarts it there, in the same worktree and its own space, under the same parent rule, and refuses when the folder is gone or the preflight fails. Its worktrees are swept as [sweep.md](sweep.md#remote-worktrees) says.
