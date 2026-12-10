# Backlog

One JSON document per domain, written only by the `coordinate` CLI through `backlog`, `item` and `finding` commands. `coordinate backlog show` renders it as Markdown (closed items hidden unless `--done`, which also lists archived ones) and `--json` prints the document. Pass an id as `coordinate backlog show <id>` to read just one item or finding, including closed and archived items. `coordinate item show <id>` and `coordinate finding show <id>` are aliases; with an id, `--json` prints the same single-record view as MCP `backlog_show`. It is working memory, not docs: plans, specs and reports live where the user keeps docs. When `start` finds an old `<domain>-backlog.md`, it records the path as `legacy` and never parses it.

## Recording state changes

| State change                                       | Command                                                                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| New work                                           | `coordinate item add "<title>" [--touch <repo>] [--due YYYY-MM-DD]` (prints the id)                                                               |
| Building here, pushed for review, parked, reopened | `item update <id> --status building\|in-review\|parked\|open`                                                                                     |
| A pull request it relates to                       | `--pr <host/owner/repo#number>` on `item add`/`update` links and subscribes it; `--remove-pr` unlinks (see [watch.md](watch.md#pr-subscriptions)) |
| What it touches, a due date                        | `--touch <repo>`, `--due YYYY-MM-DD` (the watcher fires on the date)                                                                              |
| Waits on another item                              | `--blocked-by <id>\|<domain>:<id>` (`--unblock` removes); the watcher fires `unblocked`                                                           |
| A decision                                         | `--decided-md "<the user's words>"`                                                                                                               |
| An ask or answer                                   | [Decide or ask](../SKILL.md#decide-or-ask)                                                                                                        |
| Delegated                                          | `delegate <name> --item <id> ...`                                                                                                                 |
| Its last delegate ended                            | `end <name> --item-status open\|in-review\|parked\|waiting-user\|building`                                                                        |
| A running session filed, unfiled                   | `item attach <id> <delegate>`, `item detach <id> <delegate>`                                                                                      |
| Done or dismissed                                  | `item close <id> --outcome-md "<outcome>"` (`--dismissed`)                                                                                        |
| Policies, Boundary, focus                          | `backlog policy add\|ls\|rm\|replace`, `backlog boundary add\|rm`, `backlog focus`                                                                |
| The domain renamed                                 | `backlog rename <new>`                                                                                                                            |
| A finding                                          | `finding add`, `finding close`, `finding promote` ([Delegate](../SKILL.md#delegate))                                                              |
| Knowledge learned                                  | [Wiki](../SKILL.md#wiki)                                                                                                                          |

## Document

| Field      | Holds                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `focus`    | One line on what the domain is doing now, or null                                                                              |
| `boundary` | `owned` and `adjacent` absolute paths; only `owned` feeds status, watch and sweep; optional `checkouts` (below)                |
| `policies` | Reusable rules in the user's words, with stable ids (`p1`, `p2`, ..., never reused) and an optional `wiki` page citing the why |
| `items`    | The work (below), ids `iN`                                                                                                     |
| `findings` | Issues and opportunities noticed outside an item's scope (below), ids `fN` from the same counter                               |
| `retros`   | Retros of delegate work (below), ids `rN` from their own counter; absent until the first one                                   |
| `lease`    | The coordinator holding the domain ([leases](#coordinator-leases))                                                             |
| `edits`    | The user's edits from outside a terminal not yet delivered (see Edits)                                                         |

**Reader version**: `minimumReaderVersion` (missing reads as 1) is checked before anything else; an older CLI refuses with instructions to update coordinate using the installation's own method, then run `coordinate watch --arm`. For Agent Toolkit installs, `atk sources update skills` is an example. The old watcher's process exits. Raise `CURRENT_READER_VERSION` only for an incompatible change such as a new status or required field, and mark only the documents that use it: a new document still says 1, and the first retro raises it to 2 (an older reader would leave the retro running when its delegate ends, and its panel would not list it). `schemaVersion` stays 1.

**Policies**: `backlog policy add --md "<policy>" [--wiki <page>]` prints the new id. `--wiki` names a page in the domain wiki or the shared wiki and is refused (nothing written) when neither has it, so write the page first. `policy replace <id>` keeps the id, and the citation unless `--wiki` names another page.

**Markdown**: write every prose field through its `-md` flag; the plain-text flags are deprecated and refused beside their `-md` twin. Titles, option labels, `rec`, paths and ids stay plain: an option label goes on `--answer`, and `--option-md "<label> :: <detail>"` attaches a detail to one. Older CLIs and Backlog panels reject Markdown-only records, so install the panel and the CLI together before writing Markdown.

## Items

| Field                              | Holds                                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `title`, `status`                  | One plain line; one of the statuses below                                                                         |
| `touches`                          | Repos the item changes                                                                                            |
| `decided`                          | Dated decisions, with `source` `coordinator` or `user` when known; answer and discussion events land here too     |
| `ask`                              | The open question: `question`, `context`, `options`, `rec`, `recReason`, `discuss`, or null                       |
| `answered`                         | Completed asks with their answer and date, newest first                                                           |
| `startRequested`                   | The user's pending Start request, with its note                                                                   |
| `blockedBy`                        | Refs it waits on: `<id>` here or `<domain>:<id>`                                                                  |
| `due`                              | `YYYY-MM-DD` or null; the watcher fires once per item and date while the item is open                             |
| `delegates`                        | `{ name, session, branch, worktree, brief, report, machine? }`                                                    |
| `createdAt`, `closedAt`, `outcome` | Lifecycle dates and how it ended                                                                                  |
| `updatedAt`                        | When a write last changed the item (ISO time); absent on older items, which fall back to their newest dated entry |

| Status         | Means                                                                               |
| -------------- | ----------------------------------------------------------------------------------- |
| `open`         | Recorded, not started                                                               |
| `building`     | You are building it in this session                                                 |
| `delegated`    | A delegate works on it                                                              |
| `in-review`    | Pushed and waiting for review; `item close` it when review passes                   |
| `waiting-user` | It waits on the user: an ask, or the integration they have to name                  |
| `answered`     | A real user answer awaits your action; your next explicit status update moves it on |
| `parked`       | Set aside on purpose                                                                |
| `done`         | Finished, with an outcome                                                           |
| `dismissed`    | Dropped, with an outcome                                                            |

The CLI refuses a change that would break these invariants:

- A `delegated` item has a delegate. `item detach` of the last one sets it back to `open`. Ending the last live delegate leaves it `delegated`, flagged `[delegated, none live]`, until `end --item-status` sets the next status.
- One session is filed under one item, open or closed; the refusal names that item and the `item detach` command.
- A `waiting-user` item has an ask, or a decision naming the integration choice it waits on.
- An ask's `rec` is one of its `options`.
- Closed items and findings have an `outcome` and a `closedAt`.
- A `blockedBy` ref names an existing item (in a domain that has a backlog), never the item itself, and refs within one backlog form no cycle.

**Answers and discussions**: `coordinate item answer <id> <label> --ask-id <ask-id>` (or `coordinate item answer <id> --md "<free text>" --ask-id <ask-id>`) records the user's answer with `source: "user"` and sets the item's status to `answered`. Panel answers and answers from another domain's coordinator fire an `answered` event once, even when the item's status changed before the watcher read the answer, and the event repeats while the item stays `answered`. An answer entered from this domain's coordinator terminal is marked `relayed: true` and does not fire or repeat an event. Use `--via chat` to mark an answer as relayed or `--via panel` to keep the normal notification, regardless of caller. `coordinate finding answer` and the MCP `item_answer` tool (with `via`) use the same detection and overrides; a finding answer fires one `answered` event with a `finding` attribute and no repeat, since a finding has no `answered` status. `item update --answer` records your own answer: `source: "coordinator"`, no event, no status change. A real answer moves the ask into `answered`, clears `ask`, and appends `Re "<question>": <answer>` to `decided`. Backlog-panel answers carry a snapshot of the displayed ask; if it changed before submission, the answer is refused and the updated ask must be reviewed. `--expected-ask` provides this check to answer commands. `Discuss` or `Discuss: <note>` is not an answer on an item or finding: the ask stays, an item stays `waiting-user`, `ask.discuss` holds the note, and the watcher fires one `discuss` event with the item or finding id; revising the ask clears its current discussion. A first arm seeds pending discussions silently but still fires the answers on items still `answered`; it seeds other answers silently.

**PR links**: an item's optional `prs` lists canonical `host/owner/repo#number` refs (GitHub hosts lowercased); `item show --json` and MCP `backlog_show` return them as `prs`. A subscription an item link created carries `linked: true` in `prSubscriptions`; one without it is manual and never removed by an item. Closing an item (`done` or `dismissed`, from any command or the panel) removes each linked subscription no other open item links, in the same write; reopening subscribes again. Older readers ignore both fields, so `CURRENT_READER_VERSION` is unchanged and an older coordinate simply leaves subscriptions in place on close.

**Blockers**: blocked is derived, not a status. An item is blocked while any blocker is open or its backlog cannot be read; a blocker resolves once `done`, `dismissed` or archived, and stays listed. `backlog show` marks it `[<status>, blocked]` with each blocker's state and what the item blocks, across every domain. The watcher fires one `unblocked` event (each blocker's state and outcome, dismissed ones named) once every blocker of an open item has closed, including a blocker already closed when `--blocked-by` named it; it fires again only for a changed set of blockers, so `--unblock` that leaves only closed blockers fires too. A watcher with no saved state treats items already unblocked as handled. `backlog rename` points other domains' `<old>:<id>` refs at the new name.

**Start requests**: `item start <id>` records the user's request that you start the item now, with an optional note also recorded as a decision (`From the user, with Start:`), and the watcher fires a `start` event, even on a first arm. A second request while one is pending is kept as a no-op, but one carrying a note is refused (exit 1) so the note is not lost. It is refused for a done, dismissed or delegated item. The request clears when `item update` sets any status (`--status building` to keep building it yourself) or an ask, when a delegate is filed, or when the item closes; an answer alone leaves it pending.

**Edits**: `item edit`, `finding edit` and `backlog boundary replace` change text in place; a decision is addressed by its key, and a stale key is refused with the item's current keys. Answer and discussion records stay as recorded. When the user edits from outside a terminal (those commands, `policy replace|rm`, `backlog focus`, `boundary rm`), the CLI queues the change in `edits` and the watcher delivers it as an `edited` event with the old and new text; your own edits record nothing.

**Outside a terminal**: the Backlog panel runs a fixed set of commands with `--domain`: `item answer`, `item start`, `item close`, `item update --status open|building|in-review|parked` alone, the edit commands above with `backlog policy replace|rm`, `backlog boundary add|rm` (checkouts included), `backlog focus`, `finding promote`, `finding close --dismissed` and `backlog rename --domain`. Watch `edited`, `answered` and `start` events for them. From a terminal, delegates may run only `finding add` (the domain comes from their label); every other change needs a terminal labelled `fleet.role=coordinator`, whose `--domain` may name another domain to route an item there.

**Checkout map**: `backlog boundary add <owned path> --machine <m> --checkout <path on m>` records where an owned repo is checked out on another Herdr machine; `boundary rm <owned path> --machine <m>` removes it, even for a retired machine. Add refuses this machine (its checkout is the owned path), an unregistered machine, a relative path, and a second, different checkout on the same machine (remove the old one first). The path is stored as given and never checked on disk.

**Delegates**: the session id is the stable key, so a resumed delegate needs no update. A `--machine` delegate records `machine`, and its worktree, brief and report paths are on that machine. `item attach <id> <delegate>` files a running session (an unfiled delegate, or an agent the user started by hand), records what `delegate --item` would have, and adds the missing `fleet.*` labels without overwriting any. It refuses a coordinator, a terminal labelled for another domain, and one with no session id Herdr can see: supply `--session <id>` (Claude Code shows it in `/status`). `item detach` leaves the terminal's labels, so a live one shows as unfiled again. Ended delegates stay on the item, and `coordinate status` lists them with their resume command.

## Findings

A finding has `kind` (`issue` or `opportunity`), `title`, `detail`, `path`, `from` (the item it was noticed under), `source` (such as `retro:<delegate>`), `createdAt`, `status` (`open`, `acted` or `dismissed`) and an `outcome` once closed. `finding add` refuses a new finding without detail, and a `--detail-md` or `--detail-file` detail that lacks any of the sections **What**, **Where**, **Why it matters** and **Suggested fix** (see [brief.md's Boundary](brief.md#boundary)); the deprecated plain `--detail` is not checked. The MCP `finding_add` tool and the remote outbox apply the same check. `coordinate wiki lint` flags an open finding older than 14 days. `finding promote <id> [--title ...]` turns an open finding into an open item and closes the finding as `acted` with `promoted to <item id>`, in one write.

## Retros

A retro records a retro delegate apart from the items: its subject (`item`, `session`, or both), `reason` (`problem`, `resumes`, `every-5th` or `manual`), the delegate's ref, `status` (`running`, `done` or `dismissed`), `createdAt` and `closedAt`, the `wiki` page written from it, its `findings` and an `outcomeMarkdown` once closed. `delegate --retro <subject>` creates it ([retro.md](retro.md)); a finding added with source `retro:<delegate name>` is linked to that delegate's running retro. `retro close <id> --outcome-md ... [--wiki <page>] [--dismissed]` closes it, and ending its delegate marks a running one done (a later `retro close` still adds the outcome and page). One session is filed under one item or one retro, never both. A retro's delegate counts as filed: the panel shows it on its retro's row, never as unfiled, and it adds no delegate attention. `backlog show` lists running retros under Retros (every retro with `--done`) once a document has any; `retro list`, `retro show` and the MCP `retro_list` and `retro_close` tools read and close them. Retros are never archived.

## Storage backends

`waiting_indicator` in `~/.config/coordinate/config.json` selects the Herdr terminal label key used for the optional waiting indicator. It defaults to `coordinate.indicator.waiting`; set it to `finbar.indicator.coordinate-waiting` to keep using the personal finbar mod. Without a mod that reads the label, it has no effect.

`state_backend` in the config picks where the shared documents (backlogs, the harness policy, capacity queues and claims, ended records) live:

- `files`, the default: everything under this machine's `state_dir`.
- `herdr-doc`: the document store of one home Herdr core, named by `state_home` (its Herdr machine name; `local` means this core). Session state, the wiki lint clock and watcher files stay local; archives stay files on the home (under `home_state_dir`, or this machine's `state_dir` path relative to the home user's HOME), and `backlog rename` must run on the home.

On `herdr-doc`:

- Writes are version-checked, not locked. A write that loses a race reruns on the fresh document; after three lost races it exits 1: run it again.
- A domain name long enough to push a document name past Herdr's 32-character limit is refused.
- A capacity claim from a dead coordinator on another host frees itself 15 minutes after it was taken.
- An unreachable home makes every command exit 2, naming the home; nothing is queued or read stale. The watcher stays quiet while the home is unreachable and reports `blind: state home <home> unreachable 3 times: ...` after three ticks.
- `coordinate start` first checks this machine has `bun` on its login-shell PATH and a Herdr route to the home, and refuses by name what is missing. That setup belongs to this machine's own domain: file it there instead of installing it from here.

**Migration** is fragile; follow this order:

1. Set `state_home` in the config (`state_backend` may still say `files`).
2. On the home, with no watcher, live delegate or claimed queued retry in any domain, run `coordinate state migrate --to herdr-doc` (`--to files` moves back).
3. Read the report: every document with its old and new location (`(already there)` after an interrupted run), ending with the `state_backend` line to set. Migrate never edits the config, so set that line straight away.

It refuses an unreadable source and a target that already holds a different document. The source is retired: files move read-only into `<state_dir>/files-backup-<UTC stamp>/`, which stays for manual recovery (moving back copies from the home, not that backup); home documents are set to null.

### Coordinator leases

Each backlog carries a `lease` (`{ machine, address, expiry }`) naming the coordinator that holds the domain. `coordinate start` takes it for its terminal, and `coordinate spawn` for the coordinator it launches. The watcher renews it every minute; it expires three minutes after the last renewal. Both state backends serialize competing lifecycle commands and use version-checked lease writes.

Start refuses another live coordinator label or live lease, naming its terminal. It can recover an expired lease with no live foreign label or watcher, or a lease on this core whose terminal Herdr confirms has gone and whose watcher has exited. A foreign-core lease cannot be declared abandoned early. Expiry compares clocks across machines, so they must stay in sync. Use [`coordinate takeover <domain>`](takeover.md) for a same-core handoff between live terminals; timeout or an unverified lease, label or watcher is not success.

`coordinate backlog list [--domain <d>] [--json]` lists every domain with its lease, whether it is live, and the terminal address to reach its holder from this machine; read-only, from any machine. `--documents` adds each stored document and why any is unreadable.

## Rename

`coordinate backlog rename <new>` moves the domain's backlog, archive, watcher snapshot, ended records and `fleet.domain` labels; `--help` lists what it refuses. A relabel that fails prints its `hc label` command to run by hand. Text such as "(from <old>)" in other domains stays as written, and it warns when `keep_running` names the old domain. Recovery: a crash before the old backlog is removed leaves the old domain whole and a partial new one, so delete `backlogs/<new>.json` and `<new>.archive.jsonl` and rerun with `--domain <old>`; a crash after leaves only stale old archive or snapshot files to delete by hand.

## Retention

Closed items and findings beyond the newest 50 move to `<state_dir>/backlogs/<domain>.archive.jsonl`, one record per line, so the history stays greppable.
