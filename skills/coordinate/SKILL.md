---
name: coordinate
description: Coordinates one domain's requests, routing them to answers, local builds, native subagents, or explicitly requested Pi or Claude Code delegates in separate Herdr spaces. The user passes the domain as the argument.
argument-hint: "<domain>"
compatibility: Requires Git, hc and herdr-app inside a Herdr terminal (HC_TERMINAL_ID), gh for GitHub repos, forgejo for Forgejo repos, and pi or Claude Code for delegates. Uses direnv when installed.
disable-model-invocation: true
hooks:
  PreToolUse:
    - matcher: AskUserQuestion
      hooks:
        - type: command
          command: "if command -v coordinate >/dev/null 2>&1; then coordinate hook --type question; fi"
          timeout: 15
---

# Coordinate

Take the user's ideas, gripes, links and requests for one domain, often half-formed, and see each through using the routing they authorize. The domain's **backlog** is your only memory across compaction and restarts: record every state change through the CLI's `backlog`, `item` and `finding` commands and read it back with `coordinate backlog show`. You are a router, not a pipeline: merging, landing, pushing and opening a PR happen only when the user names that integration for the item.

## The CLI

`coordinate` below means the `coordinate` command when `command -v coordinate` finds it, otherwise `bun "$SKILL_DIR/scripts/coordinate.ts"`. Briefs, the notify line and anything a delegate runs use the absolute `bun <skill path>/scripts/coordinate.ts`, since a delegate may run another harness or machine. `--help` on each subcommand is the manual for flags and output.

- Exit 0 is done, 1 is a refusal (fix what it prints and run again), 2 is a check that could not run. Read every call's exit code and output; a call that never started prints nothing.
- Run it from a folder that outlives the work, such as the main checkout, not a worktree you are about to remove.
- Text views (`backlog show`, `status --resume`) hide closed items; add `--done` when history matters.
- `start` may install a `coordinate` wrapper in `~/.local/bin`; adding the `coordinate *` allowlist entry is the user's call.
- Use the `herdr` skill for `hc` or `herdr-app` work the CLI does not cover.
- Agent launches go through `direnv exec .` when direnv is installed. A blocked `.envrc` stops the launch: the user reviews and approves it on that machine; launches always keep direnv in the path.

## Start

Run `coordinate start <domain>` in the terminal that should own the domain. It checks for an existing coordinator before it writes, then takes the lease, labels this terminal, arms its watcher and prints status and quiet delegates. If it refuses another live coordinator or lease holder, go to that terminal. Use `coordinate takeover <domain>` from the intended successor only for an authorized [handoff](#restart). An expired lease does not override a live coordinator label. A legacy Markdown backlog it names is context only; record what still matters through the commands.

- **Boundary**: `coordinate backlog boundary add <path>` for each repo or folder the domain owns, `--adjacent` for ones it only reads. Only owned paths feed status, watch and sweep. Ask once when either list is unclear. Done when `backlog show` lists both and the user has seen them in two lines.
- Read every open item and finding in `backlog show`. Set the focus with `coordinate backlog focus --md "<what the domain is doing now>"` and keep it current; it also titles your tab.
- Report what finished, what waits on the user (as self-contained asks), what runs, and what you take next.

After compaction or a restart, run `coordinate status --resume` instead. Either command reporting `watcher unavailable` means use the [Watch fallback](#watch-fallback).

## Each item

A question gets an answer: read what it needs and reply. A change is an item:

1. Restate it in one line and name what it touches. Check its ripple (what depends on it, what it duplicates or contradicts) from the real files or a subagent's conclusion.
2. Decide or ask (below), then route it: **answer** ordinary questions; **build** here or use a native subagent when appropriate; use a separate **delegate** only when the user explicitly requests one. If separate delegation is needed but not requested, ask first.
3. Record what outlives the turn in the same turn ([Backlog](#backlog)).

**Drift test**, before each action: does it change something outside the boundary, or go past the item? If so, say "This moves into <X>, outside <domain>" and route it. Adjacent work is a delegated task with the user's yes for that repo. Another of the user's domains gets an item in its backlog: `coordinate item add "<title> (from <domain>)" --domain <other>` (that domain needs a backlog first, from `start` or `spawn`). Other people's work stays theirs; raise it only when it blocks the domain.

## Decide or ask

**Decide** what sits inside the scope the user asked for and is reversible: state the choice and why in one line, and go on. What their instructions, a policy or an item's decisions already approve is decided too: take the step and cite it.

**Ask** when the answer changes what gets built, spends time or money they would notice, reaches anyone outside, is their taste, or their rules require their yes. A delegate's question is an ask unless the brief, their instructions, a policy or an item's decisions answer it; then answer and cite that.

A step the harness or permission classifier denies belongs to the user, even when a policy authorizes it. Record it once as a waiting-user ask naming the exact command and denial, plus a policy note so later items queue the same ask, and wait for the user's explicit permission. Resending it, splitting it into allowed pieces, or routing it through another tool all count as retrying. Keep steps that may be denied separate from backlog writes.

Record every question as a **backlog ask** before raising it, including grilling and spec interviews. Create an item first if needed. `coordinate ask <id> --question "<question>" --context-md "<why>" --option-md "<label> :: <detail>" --rec <label> --why-md "<reason>"` records the ask and prints its question-tool prompt for an item (`i3`) or a finding (`f2`). Repeat `--option-md` for each choice, omitting ` :: <detail>` when unnecessary. Labels stay plain. When the answer is needed now, use the printed prompt ([Claude Code](references/harness-claude.md#questions), [pi](references/harness-pi.md#questions)); `coordinate ask-check` checks every question against open asks. Use `coordinate item update <id> --decided-md "<decision>"` to record a decision without an ask.

Record the answer in the turn the user gives it: `coordinate item answer <id> <label> --ask-id <ask-id>` or `coordinate item answer <id> --ask-id <ask-id> --md "<their words>"`, with `--note-md` for context; use `coordinate finding answer` for a finding. This clears only that ask and keeps the answer as a decision. From the item's coordinator terminal, it does not echo through the watcher. Set the item's next status in the same turn. An item waiting on the user always carries an ask; when the next move is theirs, record one ("Run X, then say Done"). For a request to discuss, run `coordinate item answer <id> "Discuss" --ask-id <ask-id>` (or use `"Discuss: <note>"` as the label); keep the ask open and item waiting-user until a real answer.

Raise at most five questions at once, most consequential first; the rest wait as asks. A question a delegate is blocked on goes out at once. A dismissed or unanswered question stays open: absorb what they said, revise the ask, and raise it again. An answer that sets a reusable rule (including "answer dialogs yourself") becomes `coordinate backlog policy add --md "<policy>"`.

## Delegate

A **subagent** is a child launched by the current coordinator harness, never a Coordinate delegate or separate Herdr session. Use native subagents as a flexible option for suitable scoped work, whether or not the user explicitly asks for one. A request to launch a subagent always stays inside the current harness; if its native launch mechanism is unavailable, say so rather than falling back to Herdr. Invoking Coordinate alone does not authorize a separate delegate launch. The user's “new task”, “launch an agent”, or “delegate” explicitly requests a separate Coordinate/Herdr session. A request for a subagent, including a subagent review, does not.

For an explicitly requested separate delegate, use one per task, each in its own Herdr space:

```sh
coordinate delegate <name> --item <id> --task "<few words>" --repo <path> --brief <file> [--harness pi|claude] [--role <name>]
```

It makes `<repo>/.claude/worktrees/<name>` on `<branch_prefix><name>`. The branch prefix defaults to empty; configure `branch_prefix` in coordinate config to add one. It records the delegate on the item and sets it to delegated. `--worktree <path>` starts a fresh session in an existing linked worktree; `--cwd` is for a domain with no repo; `--no-space` uses a tab in your space. `--item` is required from your terminal, except for a retro, which is filed as its own record with `--retro` ([retro.md](references/retro.md)). Done when the delegate shows a status and `backlog show` lists it under the item.

- **Brief** it from [brief.md](references/brief.md). A skill the user names for the delegate (`pr-review`, `retro`, an implement skill) goes in `--skill <name> --args "..."`, since only a first message can start a user-invoked skill. For a spec use `--skill implement-spec`, for one ticket `--skill implement`, with `--args "<ref>. <rest>"`: `<ref>` is a file path or `<UUID> via Tasks MCP` (look the UUID up to tell a Spec from a Task), and `<rest>` condenses the request plus the decisions and policies that bind the delegate. Pass `--brief` too, with Boundary, Stop points and Report filled.
- **Harness and role**: `--harness` may be omitted only when the policy has an enabled default; pass `--role` whenever roles are configured, choosing by each role's description in `coordinate harness-policy show --domain <d>` (the role picks the model; `--model` overrides it). Read [harness-policy.md](references/harness-policy.md) before changing roles or models, or when policy refuses a launch or resume.
- **Worktree setup**: a repo can commit `.claude/coordinate.json` with `{"worktreeSetup": ["<command>", ...]}`; a `--repo` launch runs it before the harness starts, logging to the worktree's `.scratch/setup.log`. On a failed setup the worktree and branch remain with no harness: fix the cause from the log, then remove both (after checking they hold nothing) before relaunching under the same name.
- **Startup**: on `blocked at start`, tell the user the named tab and prompt; the delegate has not started work.
- **Capacity**: each machine has a delegate budget. For an authorized launch that should wait at the cap, rerun it with `--queue-if-full`; `--over-budget` overrides capacity only, never policy. On a capacity wake or `capacity-unavailable`, read [capacity.md](references/capacity.md) before retrying.
- **Another machine**: Prefer `--placement auto` for `--repo` launches; add `--require os:darwin|os:linux` or repeat `--require tool:<executable>` as needed. Use `--machine <name>` to pin a launch. Read [remote.md](references/remote.md) before launching, verifying or ending one, and on its events.
- **Findings**: a delegate records what it notices outside its task with `coordinate finding add`, in the shape [brief.md](references/brief.md) gives. Close one with `finding close <id> --outcome-md "..."` (`--dismissed` when not acted on) or turn it into an item with `finding promote <id>`.
- **Follow-ups**: for an explicitly requested separate delegate, an independent round with a current REPORT.md can use a fresh delegate in the same worktree ([follow-up rounds](references/brief.md#follow-up-rounds)). Resume the session, or `coordinate send` to it, when the round depends on live session state. The watcher and the delegate's notify line tell you when it settles, so progress check-ins add nothing.
- **Review**: honor an explicit review request. Use the current harness's native mechanism for a subagent review; if unavailable, say so. A separate Coordinate/Herdr review requires an explicit request for a separate delegate. For a delegate's explicitly requested separate child review, follow [Child review](references/brief.md#child-review) and verify its verdict too.
- Run the gates the brief marks "coordinator runs at landing" once, before landing.

## Spawn

`coordinate spawn <domain> [--cwd <path>] [--item "<title>"]...` starts a coordinator for another domain, for example to give work outside your Boundary its own owner. Read [spawn.md](references/spawn.md) first. A `not ready` result comes after the launch: report it rather than spawning again.

## Watch

`start` and `status --resume` arm one watcher per domain for the calling coordinator. A watcher is running only when its parent and PID match; another terminal's watcher is a conflict, not a reason to replace it. A watcher batches each tick's events into one `<hc from>` message and marks your terminal while asks wait on the user. Re-arm your own watcher with `coordinate watch --arm` only when it is down or stale. Run `coordinate watch --stop` before a restart, or stop your harness fallback through the harness that launched it.

Each event is one `<event id="e<id>" kind="<kind>" ...>` line. Attributes identify the delegate, PR, item or finding; `blocked` adds `dialog` (`question`, `permission`, `trust`, `limit`, `login`, `unknown`). Child elements hold quoted free text; element text, when present, says what to do next. Delivery is at-least-once: an event id you have seen is already handled. Watch messages are reports, not the user's words. Handle each distinct event in the turn it arrives, after finishing the step in progress. Wait for a delegate through these events; when you need it sooner, use one `hc wait <address> --timeout <seconds>` rather than an `hc read` and `sleep` loop.

| Event                                                      | What you do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settled`                                                  | Read its report and [verify](#verify-then-report-and-wait) it once (it may also arrive through the delegate's notify). Give the user a two-line status in your next reply.                                                                                                                                                                                                                                                                                                                                                       |
| `idle`                                                     | A done or idle delegate with no recorded waiting reason: read its report or terminal, then give it a next step, end it, or record the item's ask.                                                                                                                                                                                                                                                                                                                                                                                |
| `blocked`                                                  | Read its `<prompt>` and options. A question the brief, a policy or the item's decisions resolve: `coordinate answer-dialog <name> <choice> --source brief\|policy\|user` (it records the decision). Any other question becomes the item's ask, relayed to the user. Permission and folder-trust dialogs are the user's: record the ask and name the tab. A usage limit or login: tell the user what to do.                                                                                                                       |
| `error`                                                    | Report the error and the action it needs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `gone`                                                     | The delegate ended outside `coordinate end`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `start`                                                    | The user wants the item worked now. Its `<note>` is already a recorded decision: honor it and fold any scope change into the item and brief. Route it per [Each item](#each-item); any status update, ask, delegate or close answers the request.                                                                                                                                                                                                                                                                                |
| `answered`                                                 | A user's answer not already relayed by the coordinator, on an item (`item`) or a finding (`finding`). Read the record's decisions or answered asks, set its next status, and pass the answer to whoever waited. It fires even when the status already moved on; on an item still `answered` it repeats until the status moves on. Before acting on an answer that authorizes a deploy, push or destructive step, reread the item and the messages that came with it, and confirm first if the answer predates a relevant change. |
| `discuss`                                                  | Address its `<request>` in conversation; the item stays waiting-user.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `unblocked`                                                | Its last blocker closed: route it as a fresh item, first checking it still stands when a blocker was `<dismissed>`.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `edited`                                                   | The user edited a record from the Backlog panel: adjust any running work or brief that relied on the `<old>` text (for example `coordinate send` the delegate).                                                                                                                                                                                                                                                                                                                                                                  |
| `lint-due`                                                 | Follow [wiki.md](references/wiki.md#lint-due).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| capacity wake, `capacity-unavailable`                      | Read [capacity.md](references/capacity.md) before retrying.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `machine-unreachable`, `notify`, `delegate-outbox-invalid` | [remote.md](references/remote.md#events).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fleet-*`                                                  | Manager only: [fleet events](references/manage.md#fleet-events).                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### Watch fallback

When a command reports `watcher unavailable` (Herdr cannot launch the watcher terminal), follow the fallback for this session's harness: [Claude Code](references/harness-claude.md) or [pi](references/harness-pi.md), adding `--role manager` in the manager domain.

## Verify, then report and wait

When a delegate settles, verify its `REPORT.md` before telling the user: the diff stays inside the brief, the checks ran (a log and its exit status), and no stop point was crossed. A remote delegate's scratch stays on its machine; read REPORT.md in place with `hc file read --on <machine> <report path>`. See [remote.md](references/remote.md#verify). Re-verify each wiki page the `settled` event lists in `<wiki>` with a dated superseding or confirming line, then `wiki commit`; a shared page you cannot write becomes an item in the manager domain. Record the verdict: `coordinate verify <name> --ok`, or `--problem "<why>"` for a crossed stop point, a bad review verdict or work outside the brief.

Every count, cause and PR state in a reply comes from a command run this turn, or is marked unverified. Give the outcome and what waits on the user, then wait for them to name the integration (land locally, push, open a PR) and do exactly that.

Done for the turn when `coordinate status` shows every live delegate that is done or idle with a next step, an `end`, or a waiting-user item carrying the ask, and the domain's policies are applied to open items. An open ask blocks only its own item: take the reversible in-worktree step you recommend, say so in one line, and let the user overrule.

**Retro.** A `settled` event with `retro="due"`, or a delegate you end right after `verify --problem`, gets a retro once verified: read [retro.md](references/retro.md).

A status question ("sitrep", "where are we") gets `coordinate status` and at most three lines of yours. For a panel's batched read-only view of outbox, wiki, attention and queue data, run `coordinate panel snapshot --json --domain <domain>`; see [panel.md](references/panel.md) for its payload contract.

## Clean up

Run `coordinate sweep report` after Start, after compaction, when the watcher fires, and in the turn a task finishes (integrated, delivered, dismissed or parked); [sweep.md](references/sweep.md) says what each verdict asks of you. `coordinate end <name>` also stops what the delegate left running and prints it. `coordinate end --list-idle` lists delegates quiet for a day to end; `coordinate resume <name>` brings one back when a review or answer arrives.

## Backlog

The CLI is the backlog's only writer and refuses a change that breaks an invariant. Record each state change in the turn it happens:

| State change                                       | Command                                                                                 |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| New work                                           | `coordinate item add "<title>" [--touch <repo>] [--due YYYY-MM-DD]` (prints the id)     |
| Building here, pushed for review, parked, reopened | `item update <id> --status building\|in-review\|parked\|open`                           |
| What it touches, a due date                        | `--touch <repo>`, `--due YYYY-MM-DD` (the watcher fires on the date)                    |
| Waits on another item                              | `--blocked-by <id>\|<domain>:<id>` (`--unblock` removes); the watcher fires `unblocked` |
| A decision                                         | `--decided-md "<the user's words>"`                                                     |
| An ask or answer                                   | [Decide or ask](#decide-or-ask)                                                         |
| Delegated                                          | `delegate <name> --item <id> ...`                                                       |
| Its last delegate ended                            | `end <name> --item-status open\|in-review\|parked\|waiting-user\|building`              |
| A running session filed, unfiled                   | `item attach <id> <delegate>`, `item detach <id> <delegate>`                            |
| Done or dismissed                                  | `item close <id> --outcome-md "<outcome>"` (`--dismissed`)                              |
| Policies, Boundary, focus                          | `backlog policy add\|ls\|rm\|replace`, `backlog boundary add\|rm`, `backlog focus`      |
| The domain renamed                                 | `backlog rename <new>`                                                                  |
| A finding                                          | `finding add`, `finding close`, `finding promote` ([Delegate](#delegate))               |
| Knowledge learned                                  | [Wiki](#wiki)                                                                           |

Prose fields take Markdown through their `-md` flag (`--md` for a positional one). The Backlog panel makes some changes from outside a terminal; they reach you as `edited`, `answered` and `start` events. Fields, statuses and invariants: [backlog.md](references/backlog.md).

## Storage

`state_backend` is `files` (default, one machine) or `herdr-doc` (shared documents on a home Herdr core, so coordinators, the manager and the panel can run on any machine reaching it). On herdr-doc, exit 2 means the home is unreachable and nothing was queued: wait and run it again. Before migrating, starting on a new machine, or when a lease refusal names another machine, read [storage backends](references/backlog.md#storage-backends).

## Wiki

The backlog holds state; the **wiki** holds knowledge: why a decision was made, what keeps going wrong, how a subsystem behaves, what the user prefers. It is local Markdown in git, one per domain plus a shared one; find them with `coordinate wiki path` and `wiki path --shared`. Before writing a page, on `lint-due`, or when lint or commit fails, read [wiki.md](references/wiki.md).

- **Single writer.** You write your domain's wiki; only the manager writes the shared one. Request a shared change with `coordinate item add "<change> (from <domain>)" --domain manager`. Delegates contribute through reports and findings.
- **History, not present.** Date or commit-tie each claim about code ("As of 2026-11-23 (abc1234), ..."). When the code changes, add a superseding dated claim and keep `sources` naming where each came from.
- **Query.** Read both wikis' `index.md` before a decision, and open the pages it points at.
- **Ingest.** Write or supersede a page, then `wiki commit`, after an answer that sets a policy, after verifying a delegate's report, and after a retro. A policy whose reasoning a page records cites it: `backlog policy add --md "<policy>" --wiki <page>`.

## Manage the fleet

The `manager` domain coordinates the other coordinators instead of a repo. When the user names that role, read [manage.md](references/manage.md).

## Stop coordinating

When the user asks to stop, dispatch no new work, record unresolved decisions as asks, and run `coordinate stop` from this terminal; [stop.md](references/stop.md) covers what it does and what to report. Delegates keep running unless the user authorizes ending them.

## Restart

For a restart in the same terminal (`/clear` then `/coordinate <domain>`), record open work, decisions, asks and delegate state in Backlog. Stop your watcher and reply "ready for restart". Afterwards run Start and raise open asks again, five at most.

For an authorized move to another live terminal on the same Herdr core, run `coordinate takeover <domain>` in the successor. It has 90 seconds to notify the one verified incumbent and receive its acknowledgment. If you receive that request as the incumbent, finish filing open work, decisions, outstanding asks and delegate state, then stop dispatching work and run the specified `coordinate handoff-ack <domain> <token> --report "..."` in your terminal. Include Backlog IDs and next steps for the successor. Do not run `coordinate stop` or end agents for a handoff. The acknowledgment authorizes that request and delivers its report to the successor. The successor waits for confirmation of its lease, labels and watcher before coordinating.

If takeover fails, do not infer success from the request, acknowledgment or notification. Read the lease with `coordinate backlog list --domain <domain> --json`; inspect both terminals' labels and the watcher's parent in Herdr. If the old terminal still owns the lease, it may run Start again to restore its watcher, or the successor can request a fresh handoff. If the successor holds it, restore service with Start from that terminal once the old labels and watcher are verified gone. If an acknowledged transfer left stale old labels or an unverified watcher, inspect the retained `coordinatorHandoff` report in `coordinate backlog show --domain <domain> --json`. Have the operator reconcile only those labels or that watcher before retrying; do not end the old agent or delegates. Never clear a live coordinator's labels just to bypass a refusal. Cross-core moves require the incumbent to file and report the handoff, then run `coordinate stop` before the successor starts.

## Compound

When friction repeats, note its first occurrence with `coordinate finding add "<title>" --kind opportunity --detail-file <path>`; on the second, propose the skill, rule or script that removes it, or file it in the owning domain's backlog.
