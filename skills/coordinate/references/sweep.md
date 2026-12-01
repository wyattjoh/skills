# Sweep verdicts

`coordinate sweep report` judges every linked worktree of the domain's repos, landed branches, processes in deleted worktree folders, stale `.scratch` entries, and base checkouts ahead of their remote. It changes no worktree or branch; it caches local landing verdicts in `<stateDir>/landing-verdicts.json`, keyed by branch and base tips. A process an ended delegate left behind in the worktree `delegate --repo` made for it is tied to that delegate: the row names it, and it does not make the row ASK.

| Verdict | Meaning                                                                                                                                          | What you do                                                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| SAFE    | Work is on a base (fast-forward, merge, rebase or squash) or its PR merged; nothing uncommitted, no session, no process but its ended delegate's | Remove it in the same turn: `coordinate sweep remove <worktree>` (or `--all-safe`); `kill <pids>` for its own stray processes |
| CLOSE   | Finished, but a session still runs there                                                                                                         | `coordinate end <name>` for your delegate, then remove; a session the user started is theirs: tell them                       |
| ASK     | Work would be lost: uncommitted files, unpushed unlanded commits, a detached head, processes not tied to an ended delegate, stale scratch        | One ask per row in the next batch, naming what would be lost; the worktree stays until the user answers                       |
| KEEP    | In use: an open PR, a live session with changes, a base branch, unfinished work                                                                  | Nothing                                                                                                                       |
| INFO    | Landed branches kept locally, a base checkout ahead of its remote, or PRs that could not be read                                                 | Nothing for landed branches; mention the rest when it matters to the user's next decision                                     |

`remove` recomputes the verdict and keeps anything not SAFE, saying why. It stops the ended delegate's tied processes (keeping the worktree when one survives), parks `.scratch/` under `<main>/.scratch/parked/<name>`, and tries `git branch -d`. When `-d` refuses (a squash or rebase merge), it prints `kept branch <branch> <sha>`: leave the branch, since landed branches cost nothing. `coordinate sweep prune-branches` deletes them when the user asks.

## Remote worktrees

The report also judges worktrees of each checkout the domain's Boundary records on another machine (`backlog boundary add <repo> --machine <m> --checkout <path>`), reading git and processes in one `hc exec` per machine across all its recorded checkouts (sessions come from Herdr). A bundled Bun reader runs from stdin without installing files there; landing checks use the shared `branchState` logic and read-only patch IDs, creating no Git objects. Rows carry machine-qualified paths such as `strix:/home/me/app/.claude/worktrees/fix-a`. A machine that does not answer gets one INFO row and none of its worktrees are judged. Landed-branch, stale-scratch, ahead-of-remote and deleted-folder rows cover this machine only.

A branch you fetched and landed here reads SAFE (`tip on <base> on this machine`) only when its exact tip commit is on this machine's base. Landed here by squash or rebase, it is a different commit, so the worktree stays ASK until the remote checkout has the work.

`coordinate sweep remove <machine>:<path> [--domain d]` removes a SAFE remote worktree on its machine, copying its `.scratch/` back to `<repo>/.scratch/parked/<name>/` here first. Its branch usually survives `-d` there (the remote base lacks commits landed only here); leave it. `--all-safe` includes remote SAFE rows.

`coordinate sweep prune-ended` deletes ended-delegate records whose worktree is gone, leaving those on a machine that does not answer. Run `remove --all-safe` first: without its record, a delegate's processes in a deleted folder are no longer tied to it.
