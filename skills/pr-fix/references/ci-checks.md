# CI Checks Reference for pr-fix

Exact commands and rules for fetching failing CI checks, pulling failure logs,
and bucketing each `conclusion` value.

## Fetch Checks for the PR

```bash
gh pr checks <n> --json name,state,bucket,workflow,link,description,startedAt,completedAt
```

`gh pr checks --json` does not accept `status` or `conclusion` as field names — it
validates fields up front and errors on an unrecognized one. Use `state` (the raw
check state) and `bucket` (gh's own categorization of `state`) instead:

| Field                       | Use                                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------- |
| `name`                      | Job name (sometimes `workflow / job` for workflows with multiple jobs)                             |
| `state`                     | Raw check state, e.g. `SUCCESS`, `FAILURE`, `PENDING`, `CANCELLED`, `SKIPPED`                      |
| `bucket`                    | `state` categorized into `pass`, `fail`, `pending`, `skipping`, `cancel`                           |
| `workflow`                  | Workflow name (e.g. `CI`, `Deploy`)                                                                |
| `link`                      | Browser URL for the check; for GitHub Actions checks this is also where the run ID can be parsed   |
| `description`               | Short status summary; often contains the proximate reason for non-Actions checks (Vercel, etc.)    |
| `startedAt` / `completedAt` | Timestamps; useful for cross-referencing whether the failure predates a later commit on the branch |

## Filter for Triage

Keep checks where `bucket` is `fail` or `cancel`, plus any check whose `state` is
`STARTUP_FAILURE` (gh buckets that state as `pending`; see Bucketing Heuristics).

`pass` and `skipping` are not failures. Anything still `bucket == "pending"` is not
actionable yet, but its count is reported in the Phase 9 terminal summary so the user
knows triage was incomplete.

## Parse the Workflow Run ID

GitHub Actions check links follow this shape:

```
https://github.com/<owner>/<repo>/actions/runs/<runId>/job/<jobId>
```

Extract `<runId>` (the segment after `/runs/`) for log fetching. If the URL does
not match this shape (third-party check like Vercel, Netlify, Codecov), there is
no run ID; skip the log fetch and rely on `description` to bucket.

## Pull the Failure Log

```bash
gh run view <runId> --log-failed | tail -n 200
```

Why `tail -n 200`: the failed-log slice for a long workflow can be tens of
thousands of lines, but the actionable signal is almost always near the end (the
failing assertion or error). 200 lines is enough to capture context and short
enough to keep in working memory. If the first scan lands on noise (e.g. a
verbose teardown), increase the slice (`tail -n 500`) before giving up.

If `gh run view` returns 404 (run was deleted or restarted), classify the check
as `CI-INFRA` with reason "log unavailable" and surface it in the terminal
summary.

## Bucketing Heuristics

Everything not green is in scope, so every check in the
`fail`/`cancel` buckets enters triage. The bucket is decided by the log + code
investigation in Phase 2b, not the `bucket`/`state` value alone, but each raw
`state` has a default leaning (`bucket` alone is too coarse to distinguish these —
use `state` for this table):

| State (`bucket`)                          | Default leaning                                                               | Rationale                                                                                                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FAILURE` (`fail`)                        | `CI-FIX`                                                                      | Code is broken; the log usually points at the failing line. Override to `CI-FLAKE` only if there is concrete evidence of flakiness (random network, retried test, timing-dependent assertion). |
| `TIMED_OUT` (`fail`)                      | `CI-FIX` if a slow-loop / infinite-await is in the diff, otherwise `CI-FLAKE` | Distinguish "we made it slow" from "the runner was overloaded" by checking whether the timeout scope crosses code added on this branch.                                                        |
| `CANCELLED` (`cancel`)                    | `CI-SKIP`                                                                     | Most often auto-cancelled by a subsequent push or by the user. Only escalate to `CI-INFRA` if the cancellation came from a runner crash (visible in the log preamble).                         |
| `ACTION_REQUIRED` (`fail`)                | `CI-INFRA`                                                                    | Manual approval gate (deploy environment, third-party permission). Not a code fix; surface for user to handle.                                                                                 |
| `STARTUP_FAILURE` (`pending`, not `fail`) | `CI-INFRA`                                                                    | Runner crashed before workflow steps ran. No code change available.                                                                                                                            |

Override the default leaning when the log evidence is unambiguous.

**`STARTUP_FAILURE` needs a manual look.** Verified against `gh`'s own source
(`pkg/cmd/pr/checks/aggregate.go` in `cli/cli`, trunk as of 2026-09-21): the
bucket-assignment switch has explicit cases for `SUCCESS`, `SKIPPED`/`NEUTRAL`,
`ERROR`/`FAILURE`/`TIMED_OUT`/`ACTION_REQUIRED`, and `CANCELLED`, but no case
for `STARTUP_FAILURE`. It falls through to the default branch, which sets
`bucket = "pending"`. Phase 1's filter (`bucket == "fail" or "cancel"`) will
therefore silently exclude a `STARTUP_FAILURE` check rather than surfacing it
as `CI-INFRA`. If the reported pending count looks inconsistent with what CI
should be doing (e.g., a check that never moved past pending while others on
the same commit finished), fetch it individually
(`gh api repos/{owner}/{repo}/commits/{sha}/check-runs`) or open the check's
`link`, confirm its raw `conclusion` is `startup_failure`, and triage it as
`CI-INFRA` by hand.

### Flake signals worth recognizing

The following patterns argue for `CI-FLAKE` even on a `FAILURE` state:

- A test that retried and only the final attempt failed (look for
  `Attempt 2 failed`, `Retry 1/3`, etc.)
- Network errors hitting external services (`ECONNRESET`, `ETIMEDOUT`, `503`
  from a third-party API)
- Single-test failure in a suite that passes deterministically locally and on
  adjacent runs
- The same job is green on a different `runId` for the same `headSha`

If the evidence is one log line with no corroboration, prefer `CI-FIX` (assume
real until shown flaky). Misclassifying a flake as a fix wastes investigation
time but doesn't ship bad code; misclassifying a real failure as a flake ships
bad code.

### Already-addressed signal

`git log --oneline <baseRef>..HEAD` and grep the failing line. If a later commit
on the branch removes the offending code, classify as `CI-SKIP` with reason
`"already addressed in <sha>"`. The next push to PR re-runs CI and the check
turns green.

## Bot CI Commenters

Some CI services post comments on the PR (Vercel, Codecov, Netlify previews) in
addition to writing check runs. Phase 1 of pr-fix already filters those comments
via `user.type == "Bot"`, so they do not enter the comment triage. Their
corresponding **check runs** still come through this file's fetch path and are
bucketed normally.

## Why No GitHub Reply for CI

CI failures do not have a thread, a commenter, or a resolution endpoint. The fix
speaks through the diff, and the next push re-runs the check. There is no
`resolveReviewThread` analog for status checks: the green check IS the
resolution.

## Local Verification (Phase 5)

Phase 5 of the skill verifies every applied `CI-FIX` edit locally before any
GitHub state changes. The strategy is **lightweight first, `act` as fallback**:
native commands reproduce most failures in seconds, and `act` catches the
remaining environment-sensitive ones at the cost of a Docker spin-up.

### Native command mapping

For each failing job name, infer the verification command:

| Failing job pattern                    | Likely native command                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `*typecheck*`, `*tsc*`, `*type-check*` | `tsc --noEmit`, `bun run check`, or the project's `typecheck` script                                                                  |
| `*lint*`, `*eslint*`, `*format*`       | The project's `lint` script (`npm run lint`, `bun run lint`, `pnpm run lint`)                                                         |
| `*test*`, `*spec*`, `*unit*`           | The project's test runner, scoped to the failing test if known (`bun test path/to/file`, `bun test -t '<name>'`, `vitest run <path>`) |
| `*build*`, `*compile*`                 | The project's `build` script                                                                                                          |
| `*e2e*`, `*integration*`               | Often unmappable to a quick native command; consider `act` or skip if the job needs external services                                 |

Inspect `package.json` `scripts`, `deno.json` `tasks`, and `Makefile` targets to
find the actual invocation. If multiple candidates fit, prefer the one whose
name matches the failing job most closely.

### `act` fallback

When no native command maps cleanly (e.g., a custom workflow step that runs a
shell pipeline directly):

```bash
act -W .github/workflows/<workflow>.yml -j <job-name> --reuse \
  --container-architecture linux/amd64 \
  -P ubuntu-latest=ghcr.io/catthehacker/ubuntu:act-latest
```

Notes:

- `--reuse` keeps the container alive across multiple `CI-FIX` items in the same
  pr-fix run, dropping per-item startup cost from ~30s to ~2s.
- `--container-architecture linux/amd64` is required on Apple Silicon hosts to
  match GitHub-hosted runner behavior; without it, some toolchains emit
  arch-specific errors that don't reproduce in CI.
- `ghcr.io/catthehacker/ubuntu:act-latest` is the recommended image: it ships
  enough of the GitHub Actions runner to handle most workflows. The full
  `ghcr.io/catthehacker/ubuntu:full-latest` image is closer to GitHub's
  environment but is much larger.
- First-time runs pull the image (~500 MB for `act-latest`); subsequent runs
  reuse it.

### Secrets

If a workflow needs secrets (`${{ secrets.* }}`), inject them with `op run` so
they don't land on disk:

```bash
op run --env-file=.env.tpl -- act -W .github/workflows/<workflow>.yml \
  -j <job-name> --reuse --secret-file <(env | grep '^GITHUB_\|^NPM_')
```

The `--secret-file` flag accepts a `KEY=VALUE` file (or process substitution
that produces one). Most CI failures don't need secrets; bother with this only
if the failing step explicitly references a secret.

### Unrunnable checks

Some checks have no local equivalent. Skip with a recorded reason:

| Check type                                   | Reason                                                              |
| -------------------------------------------- | ------------------------------------------------------------------- |
| Vercel / Netlify deploy previews             | Cloud build, no replayable workflow file                            |
| `action_required` approval gates             | Requires human-on-GitHub action; no code fix applicable             |
| Self-hosted runner jobs                      | Runner labels (`self-hosted`, `gpu`, etc.) won't match local Docker |
| Third-party check runs (Codecov, SonarCloud) | Run on the third party's infrastructure                             |

These should already be classified `CI-INFRA` or `CI-SKIP` in Phase 2b, so they
don't reach Phase 5 as `CI-FIX`. If one does, the verification step records a
skip with reason `not act-compatible` and proceeds.

### Tool availability

Phase 5 distinguishes **failed** (ran the check, fix didn't hold) from
**unverified** (couldn't run the check):

- **`act` not installed**: record `unverified (act not installed)`, suggest
  `brew install act` in the Phase 9 summary, do not block.
- **Docker daemon not running**: record `unverified (docker unavailable)`,
  suggest starting Docker Desktop, do not block.
- **Native script missing**: record `unverified (no native command)`, do not
  block.

Failed verifications block Phase 6/7/8 (no replies, no resolves, no commit).
Unverified verifications proceed but flag the gap in the summary so the user
knows what wasn't proven locally.
