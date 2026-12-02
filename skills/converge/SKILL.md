---
name: converge
description: Loops reviewer and fixer agents over a scope until a review round finds nothing blocking, then summarizes the changes. Runs as a Workflow when the harness has one, otherwise as orchestrated subagents.
argument-hint: "<scope: paths, ref, PR, or uncommitted work> [spec] [max rounds]"
disable-model-invocation: true
---

# Converge

Drive a scope to a clean review: a reviewer finds, a fixer fixes, and the loop repeats until a fresh review round returns zero **blocking** findings and the project's checks pass. Then report what changed.

## Setup

Pin these before round 1, then state them back to the user in one message. Ask only when the scope or spec cannot be resolved from the arguments and the repository.

- **Scope**: the files or diff under review, resolved to a fixed point (`<ref>...HEAD`) or an explicit path list. Uncommitted work gets a WIP commit first, with the user's confirmation, so every round is a diffable step.
- **Baseline**: the SHA the loop starts from. The summary diffs against it.
- **Spec**: the issue, plan, or stated intent the scope implements, from the arguments, commit messages, or the conversation. With none, the Spec axis reports "no spec" and correctness and standards alone gate.
- **Checks**: the project's lint, typecheck, and test commands, discovered from its manifests and written once into a check-runner script so every round runs the same thing.
- **Run directory**: `.scratch/converge/<scope-slug>/`, holding `brief.md`, `ledger.md`, the check runner, and `summary.md`.
- **Round cap**: 5 unless the user gave one.

`brief.md` is what every agent reads first: the scope, baseline, spec, check-runner path, and the Blocking, Ledger, and Boundaries sections below, copied verbatim. Agents start with fresh context, so the brief and the ledger are their whole hand-off.

## Blocking

A finding is **blocking** when it is one of:

- a correctness bug, crash, or data-loss path in the scope
- a spec requirement missing, partial, or wrong
- a hard violation of a documented repository standard
- a failing check

Everything else (judgement-call smells, naming, style that tooling enforces, pre-existing problems in code the scope did not touch) is **non-blocking**: recorded, and never a reason for another round. Each blocking finding carries evidence, a `file:line` and the rule, spec line, or check output it breaks; a claim without evidence is non-blocking.

## Ledger

`ledger.md` is the loop's memory. One entry per finding: id (`F1`, `F2`, ...), round raised, blocking or non-blocking, `file:line`, claim and evidence, and status: `open`, `fixed <sha>`, `disputed`, `withdrawn`, or `deferred`.

- Reviewers dedupe against the ledger. A finding already `fixed`, `withdrawn`, or `deferred` returns only as a regression, citing the commit that reintroduced it.
- A fixer that judges a finding wrong marks it `disputed` with its reasoning and leaves the code as is. The next reviewer rules on it: `open` again, or `withdrawn`.

## A round

1. **Review** `<baseline>...HEAD` against the ledger. When the code-review skill is available, call the Skill tool with "code-review", passing the baseline as the fixed point and the spec, and map its output onto the ledger: hard violations and Spec misses are blocking; judgement calls and scope creep are non-blocking unless they meet the blocking definition. Otherwise review the same two axes (Standards, Spec) plus correctness. Run the check runner; each failure is a blocking finding.
2. **Exit** when the ledger holds no `open` or `disputed` blocking finding: the loop has converged.
3. **Fix** every open blocking finding at its cause, run the check runner, commit locally once per round with a message naming the finding ids, and update the ledger. Fix a non-blocking finding only when it is a one-line change inside the scope.

Stop and report instead of starting another round when the round cap is reached, or when the loop is **stalled**: the same finding reopens twice, or a dispute survives two reviewers. Present a stalled dispute with both sides for the user to rule on.

## Running it

- **Workflow** (the Workflow tool is available): invoking this skill is the user's opt-in. Call the Skill tool with "workflow-authoring", then adapt the [workflow skeleton](references/workflow.md). Do setup inline first and pass the pinned values through `args`.
- **Subagents** (otherwise): you orchestrate. Spawn a fresh reviewer and a fresh fixer each round, each told the run directory and its role, and read the ledger between rounds rather than trusting their messages. Run one fixer per round, splitting across fixers only for findings in disjoint files.
- **Single context** (no subagents): play each role yourself, re-reading `brief.md`, the ledger, and the diff from disk at the start of each role, and judge the review against the blocking definition alone, however the fix felt to write.

## Boundaries

- Fixers edit the scope plus what a fix strictly needs, and list any edit outside the scope in its ledger entry.
- A fix that deletes, skips, or loosens a test or check is a dispute: mark it `disputed` for the reviewer to rule on.
- Commits stay local. Pushing, PR comments, and other remote writes belong to the user.

## Summary

Done when `summary.md` is written to the run directory and shown to the user:

```
status: converged | capped | stalled (after N rounds)
scope: <scope>   baseline: <sha>   head: <sha>
checks: <command> -> pass | fail

changes: <git diff --stat baseline..HEAD, then 1-3 sentences on what changed and why>

blocking findings:
| id | claim | resolution: fixed <sha> / withdrawn: <reason> / outstanding |

non-blocking, deferred: <one line each>
needs you: <outstanding blocking findings, stalled disputes, edits outside the scope>
```
