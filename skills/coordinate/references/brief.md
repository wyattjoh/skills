# Brief

The brief is what a delegate reads first and the contract you verify against. Write it anywhere (your own `.scratch/` is fine) and pass it with `--brief`. `coordinate delegate` copies it to `<worktree>/.scratch/BRIEF.md` (for a `--cwd` start, `<cwd>/.scratch/<name>/BRIEF.md`), and `<absolute report path>` below is `REPORT.md` beside that copy. The worktree is always `<repo>/.claude/worktrees/<name>`, so you can write its absolute paths before it exists. Leave out what launch already handles: the repo's declared worktree setup has run before the delegate starts (output in `.scratch/setup.log`), and wiki pages covering the delegate's repo are listed in `WIKI.md` beside the brief ([wiki.md](wiki.md#at-launch)).

Fill every required heading. A review request alone authorizes a review, not a separate session: use a native subagent in the current harness when available, and say so if unavailable. Add the separate-delegate Child review section only when the user explicitly requests a separate Coordinate/Herdr review. Quote the user where they decided something, so the delegate neither asks again nor widens it. Replace `<absolute coordinate skill path>` with the installed skill's absolute path, so the notify works without `coordinate` on PATH.

Give the delegate its sources directly:

- For Tasks MCP-backed work, including Child review, give the Spec or Task UUID, or export the Spec and its tickets to the delegate's `.scratch/spec.md` before launch and point to that file, so the delegate never infers the Spec from another report.
- For grouped backlog work, include only the assigned item records and their linked source findings, each labeled with its domain and ID. When live lookup is needed, give an exact selector and one copyable command with explicit domains that you tested from a delegate terminal.
- For each risky interface, put one checkable end-to-end observable in the item brief and repeat it in the child assignment.
- Keep Read first bounded to the edit files, applicable skill or rule guidance, and named router sections. Point at a required long source by section, read separately from smaller prerequisites.
- For PR drafts, follow the repo's template: map /pr Summary to its equivalent (such as What), and add Evidence and Merge Danger only where the template has none. When a delegate is authorized to create or update a PR, require it to notify the coordinator immediately with `host/owner/repo#number`, including after a head push; the coordinator links that PR to the item (`item update <id> --pr ...`), which subscribes it in its domain and unsubscribes it when the item closes.
- For work on a PR head, launch on that head, or fetch it and fast-forward a clean branch with `git merge --ff-only origin/<head>`. For paginated GitHub API JSON, name `gh api --paginate --slurp`, which yields one JSON array of pages.

Before dispatching parallel delegates, compare their intended edit paths, not wiki coverage globs. For overlapping paths, assign one writer for shared hunks or land that work in order; keep disjoint work parallel. At settle, compare actual changed paths as an advisory for scope drift, not proof of a conflict. Run the full gate on the fresh combined tip before landing.

Shape Stop points to the batch:

- A docs-only batch accepted as one combined result: staged checks for each commit and one full gate on the clean final tip. Full verification per commit only when each commit tree needs independent proof.
- One commit per item touching shared files: inspect and commit each item's staged diff before starting the next; when edits are already mixed, verify the staged diff rather than interactive hunk positions.
- Children sharing a worktree: name one integration-gate owner. Children report scoped checks; the owner checks whether the base moved immediately before the full gate, and rechecks if it advances during verification.

When the user named an integration for this task up front (say, "push and open a PR when green"), replace the first Stop points paragraph with that instruction in their words.

With `--skill`, the skill and its `--args` carry the task (for an implement skill, the spec or ticket carries the goal): point Goal at them and keep Decided, Boundary, Stop points and Report. `implement-spec` builds on an integration branch of its own, with a worktree per ticket and ticket updates in the tracker: name the delegate's branch as that branch, let Boundary allow those ticket worktrees and tracker updates, and say in Stop points that they override the skill's draft PR step unless the user named a PR.

```markdown
# Brief: <task in a few words>

You own <what>, on branch `<branch>` in `<absolute worktree path>`. Your coordinator is terminal
`<coordinator address>`. The user reads your terminal too. Relay every question to the coordinator
as text in your report; open no question dialog or question tool.

Read first: <repo guides, the plan or spec, by absolute path>.

## Goal

<What done looks like, observable, in one or two sentences.>

## Decided

- <Decision>. The user, <date>: "<their words>".
- <Assumption made because asking would not change this brief.>

## Boundary

Change only <files, apps or areas>, and write only inside this worktree. Every uncommitted change in
this worktree is yours, including changes from any child agents your harness launches. Anything else is a question for the
coordinator, not a change. Record an issue or opportunity you notice outside this task with
`coordinate finding add "<title>" --kind issue|opportunity --from <item id> --detail-file <path>`
(or `--detail-md "<detail>"` for short text). The detail is Markdown with all four sections **What** (the
problem or opportunity), **Where** (files, commands or screens), **Why it matters** and **Suggested fix**
(a detail missing one is refused), plus evidence (a command, log path or commit) when there is one;
keep each section to a line or two when the finding is small.

## Stop points

Commit your work on `<branch>` once <the checks, each by command> pass. Leave pushing, PRs and
landing to the coordinator, who integrates when the user names how.
Stop and report before bumping this repo's published version (a dependency pin the task asks for is
not one), releasing, messaging a person, changing CI or infrastructure, or a second round of
measurement. After two failed attempts at any command you depend on (fetch, install, check run),
stop; red runs while you investigate do not count. Lock timeouts and model usage-limit errors are
not attempts (wait and retry those). Run the named gate directly so
its exit status is authoritative; when you bound its output, capture the exit status separately.
When the repo has one gate script, name only it (in wyattjoh/skills, `bun run verify`).
List only fast checks (format, lint, typecheck, unit tests, bundle); name native or machine-heavy
gates as "coordinator runs at landing". When a suite needs a private `TMPDIR`, place it outside every
git checkout (for example `/tmp/<item>-tmp`) and report it as the one exception to the worktree-only
boundary. Add task-specific stop points, including choices the user still has to make.

## Follow-up rounds

When a round is independent of the delegate's live session and its `REPORT.md` is current, start a fresh agent in the same worktree and hand it the report plus a new brief: `coordinate delegate <new name> --item <id> --worktree <worktree> --harness pi|claude --brief <new brief>`. This records the new session, branch, worktree, brief and report on the item; setup is not rerun. The worktree must be a linked worktree with no live delegate in it. Resume the existing session or use `coordinate send` when the round depends on live state.

## Child review

This procedure is only for a separate Coordinate/Herdr child-review session explicitly requested by the user. A request for review without a separate-session request uses a native subagent in the current harness instead.

After committing and passing checks, write `<absolute child brief path>`: review
`git diff <review base>...<delegate branch>` against <requirements>; read-only, writing only to its own
`.scratch/`, with no source edits, commits or remote writes. File every defect outside the PR as a
finding with the Boundary's finding command; questions are for decisions the coordinator must make.
Require a report with findings, checks (command, log, exit status), and a ready / needs changes verdict.

From your own terminal, run `coordinate delegate <child name> --domain <domain> --task "<review task>" --repo <absolute repo path> --base <delegate branch> --harness <pi|claude> --role reviewer --brief <absolute child brief path>`. For a remote review, resolve the review base and head to full commit OIDs before writing the brief. Use those OIDs in its diff command, pass the head OID as `--base`, and pass both OIDs with `--seed-commit`. This sends their reachable history to the selected machine without requiring forge access there; see [remote.md](remote.md#launch) for limits and retry behavior. The reviewer role picks the model; pass `--model` only to override it for a concrete reason (for pi, check the ID with `pi --list-models`).
Wait with `hc wait <child terminal address from the "started" line> --timeout <seconds, e.g. 900>`, at most
<wait count, e.g. 4> times per round. Read the child's report; fix findings and send
`coordinate send <child name> "<what changed; re-review the delegate branch>"` as needed.
Cap at <round cap, default 2> rounds. If either bound runs out without a ready verdict, stop and report
without integrating. After its final report, end the child with `coordinate end <child name>`.
Integrate only as Stop points authorize and only after a ready verdict.
Report the child's name, terminal address and session id, rounds, final verdict and report path.

## Report

Whenever you stop, write `<absolute report path>` with a file-writing tool. Run `git status --short --ignored` and account for every entry outside `.scratch/`, including ignored files, plus any other side effects. Include:

- status: done, waiting on the user's yes, or stopped on a question
- what changed: files and commits
- what you verified and how: the command, the log path, the exit status
- each open question, with your recommendation
- made outside the worktree: processes (PID, port), folders, simulators, other worktrees,
  each with how to remove it, or "nothing"

Then run `bun <absolute coordinate skill path>/scripts/coordinate.ts notify "<name>: <status>, report at <absolute report path>"`
to wake the coordinator, and end your turn with the same summary. End the turn even if notify fails:
the coordinator's watcher still fires.
```

## Remote delegates (the delegate outbox variant)

A delegate started on another machine (see [remote.md](remote.md)) has no coordinate CLI. Write its brief exactly as above: `coordinate delegate` appends a Delegate outbox section to the copy it writes there, telling the delegate to record each finding and notify through a copied `.scratch/outbox.ts` helper that validates and appends a JSON line to `.scratch/OUTBOX.jsonl`, which the watcher applies. A `--skill` launch with no `--brief` gets no brief and so no outbox section: give a remote skill launch a `--brief`.

## Worktree setup

A repo can commit `.claude/coordinate.json` with `{"worktreeSetup": ["<command>", ...]}`; a `--repo` launch runs it before the harness starts, logging to the worktree's `.scratch/setup.log`. The commands run only when the worktree's file is byte for byte the main checkout's (a branch can carry a declaration nobody reviewed); when it differs, the launch is refused, naming `--trust-setup`: review the file, then relaunch with `--trust-setup` to run it. On a failed setup the worktree and branch remain with no harness: fix the cause from the log, then remove both (after checking they hold nothing) before relaunching under the same name.
