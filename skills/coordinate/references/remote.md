# Remote delegates

A delegate can run on another Herdr machine (one `hc machine ls` lists) through automatic placement, an explicit `--machine <name>`, or the policy's default machine ([harness-policy.md](harness-policy.md#machines)). Remote machines may run Linux or macOS, and remote commands run through the user's login shell (`$SHELL -lc`), so `bun` and other tools belong on that shell's login PATH (for zsh, `~/.zprofile`). On macOS, Herdr core lives in the desktop login session: logging out or rebooting ends delegates until the user logs back in, Claude Code sign-in may need the login keychain unlocked, and privacy controls can block checkouts under Documents, Desktop or Downloads (use a location such as `~/Code`, or grant Herdr access).

## Placement

Run `coordinate placement [--domain <domain>] [--require os:darwin] [--require tool:xcodebuild]` to see enabled machines, connectivity, budget, load, and the choice without launching. The domain defaults to the calling terminal's label. Repeat `--require` for each necessary OS or executable. Tool checks only test presence on PATH, not whether the tool is configured or usable.

When launching a delegate with `--repo` in a new space, pass `--placement auto` and the same requirements. Auto excludes disconnected machines, machines at budget or with unknown delegate counts, and machines with unmet or unknown requirements. It ranks by live delegates divided by budget, then 1-minute load divided by online CPUs (unknown load sorts last at equal occupancy), then machine name. The snapshot does not reserve capacity or check the repo and harness on every candidate. The winner goes through the normal launch checks; a preflight refusal does not try the next machine.

Use `--machine` instead of auto to pin the target. With neither flag, existing policy defaults apply. Auto refuses with the table if nothing is eligible; `--queue-if-full` and `--over-budget` only apply after a choice. Retry a queued launch on its original machine, without auto.

## Launch

- `--machine` goes on a `--repo` launch, and the repo needs a checkout recorded for that machine: `coordinate backlog boundary add <repo> --machine <name> --checkout <path>`.
- coordinate preflights that machine (harness, `bun`, git and the base tools on the login PATH, and that the checkout is a Git repository). A refusal names what is missing: file it as setup in that machine's own domain rather than installing it from here.
- The worktree starts from the base commit this machine would use (the same `--base`, else the default branch here). If the checkout has a different base tip and lacks the local commit, coordinate fetches origin there, moving remote-tracking refs but no local branch or working tree. If it still lacks the commit, launch refuses. When that base is not a commit here, launch refuses before creating anything on that machine.
- To make other commits available without forge access on the target, repeat `--seed-commit <rev>` on a `--repo` launch. Coordinate resolves each revision here, sends the commits and their reachable Git history to the selected machine, and retains them under `refs/coordinate/seeds/<full-oid>` refs. This explicitly shares that history with the target. Give the delegate the full commit OIDs printed by the launch, not the original ref names; use `--seed-commit` for the base too if the target lacks it. Shallow source repositories, mismatched Git object formats and bundles over 1 GiB are refused; submodules and Git LFS content are not transferred. A seed verifies Git objects, not a particular diff or merge base. Seed refs persist, and interrupted transfers may leave temporary files or objects on the target. A remote import can finish and create a seed ref after the command reports failure or timeout; wait for the remote operation to settle before cleanup. After every delegate using a seed has ended and new launches for it are excluded, remove its ref on the target with `git update-ref -d refs/coordinate/seeds/<full-oid> <full-oid>`. There is no automatic cleanup or launch/cleanup locking. When queued, retry with the pinned OIDs printed by the command; the queue does not retain launch options.
- The worktree, setup log, brief (with a Delegate outbox section appended, see [brief.md](brief.md#remote-delegates-the-delegate-outbox-variant)) and report all live on that machine, at the usual paths under its checkout. It gets no WIKI.md.
- The coordinator is its parent only when `coordinate delegate` runs in the coordinator's own terminal: Herdr links a remote terminal only to the terminal that starts it, and only one way, so the delegate cannot address its parent.
- The launch counts against that machine's budget; when queued with `--queue-if-full`, retry on its capacity wake with the same `--machine` ([capacity.md](capacity.md)).

## Status and follow-ups

The watcher follows it like a local delegate. `coordinate status` marks it `[<machine>]` and shows its branch in place of PR state, since the branch lives on that machine. `coordinate send`, `end`, `verify`, `item attach` and `item detach` take its name or its `<machine>/tN` address (give the address when two live terminals share a name).

## Verify

The worktree, `.scratch` and REPORT.md stay on the remote machine; they are not copied here. Read the report in place with `hc file read --on <machine> <report path>`. A remote `settled` event lists no `<wiki>` pages.

Before you verify the diff, run `coordinate fetch <name>` (live or ended). It fetches the branch into the repo here under the same name, fast-forward only; nothing is pushed and no forge is called. Then verify and land that local branch exactly as a local delegate's, fetching again after more commits there. fetch refuses when the repo here lacks the branch's base commit or the branch has no commits past it.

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
