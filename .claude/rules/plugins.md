---
paths:
  - "plugins/**"
---

# Optional plugins under `plugins/`

Each `plugins/<name>/` is its own marketplace entry (`.claude-plugin/marketplace.json`,
`source: "./plugins/<name>"`), so installing the root `wyattjoh` plugin never loads it.
A plugin may ship as a Claude Code function-hooks mod and a pi extension from one folder.
Load the `plugin-authoring` skill before changing a mod: it lays the API types for the
running build.

## Exception: `plugins/coordinate`

`plugins/coordinate/herdr/` builds `coordinate-panel`, a Herdr mod for the coordinate skill's
backlog. The backlog is read-only except for answering an ask, dismissing an item, changing an item's status, starting an item, triaging a finding, and editing or deleting record text; the separate delegate-harness
policy editor delegates all policy writes to the Coordinate CLI. The panel follows the focused
terminal's `fleet.domain` label. Focus that names no domain (an unlabeled terminal, a pane with no terminal, no focus) keeps the screen and domain, in any tab of the same space; focus moving to another space drops them, a domain opened by hand and the Domains listing included. A focused terminal's domain takes precedence; otherwise the sole distinct domain on terminal panes across that space's tabs opens, or the listing when there are none, several, or an incomplete snapshot. The first space seen is no move; a later complete snapshot can establish its sole domain without overriding explicit navigation. Returning from an unlabeled terminal to a domain terminal also replaces a domain or the listing opened by hand in between; a pane with no terminal (the panel) does not count as leaving. Its toolbar shows the focused domain's name as a muted crumb (pressing it opens that domain) left of Open coordinator, and a green dot marks a domain with a live coordinator there and on each Domains row. Every screen the panel opens (a crumb, a row, a link, a domain) goes through `go` or `openDomain` in index.ts, which record the screen left in a back/forward history (`visitScreen` and `stepScreen` in model.ts, at most `SCREEN_HISTORY_LIMIT` screens each way, kept across domains while the panel lives); opening a new screen drops the screens ahead. Opening the answer flow (`openWaiting`) records a step to its record's detail, so Back leaves the flow and Forward returns to that detail, not the flow; moving between its cards, closing it and focus moving to another domain record none, and a step skips an entry naming the screen already shown. The mouse's back and forward buttons step through it from anywhere in the panel: one `on_mouse_down` handler for both on the panel root. The policy dialog has no history. It is not a Claude Code plugin: no `.claude-plugin/`, no marketplace entry, no mod or pi
extension. It is its own project with its own `package.json`, `bunfig.toml` and `justfile`. Root
`bun run test` (vitest) and `knip` skip it, and root `bun run check` skips its `src/` (its
tests need the renderer preload and its mod sources need Herdr's host `.d.ts` files); root
`check` still type-checks its Bun `scripts/`, and root lint and format cover all of it. It depends on
`@wyattjoh/herdr-ui`, which the root install does not provide. `bun run verify` (CI, pre-push) runs `bun install --frozen-lockfile`
in that folder on every run; run `bun install` there in every fresh worktree too before
`just check`. Its tests preload `src/test/switch-renderer.ts` ahead of herdr-dev's renderer: it adds the `Switch` that renderer's gpui-base mock lacks and herdr-ui's `switchControl` (the policy dialog's switches) imports; drop it once herdr-dev mocks one. Run `just check` there: tests, a typecheck against the installed declarations copied
into `node_modules/.cache/`, and a build that stages each mod under `.scratch/` and runs
`herdr-app check` with that stage as `HERDR_APP_HOME`. `just check` never writes the live Herdr
home. Only `just install [--replace]`, run after the user approves, does: it builds and checks a
stage, copies every mod into `$HERDR_APP_HOME/mods`, and merges `keys.json`'s bindings into the
person's `keys.json` when the plugin defines any, refusing a key they already bind elsewhere.
Point `HERDR_APP_HOME` at a scratch folder to exercise it.

The mods never write the backlog document or message a terminal: the coordinate CLI is the
document's only writer. The panel's backlog writes are answers, Dismiss, Change status, Edit and Delete on record text (below), and Start (`coordinate item start --domain <d> [--note-md=<note>] -- <id>`, visible on every item detail, disabled on a done, dismissed or delegated item, with the answer field's textarea as an optional note filling the actions row before it until a request is pending; a non-blank note rides inline, is emptied after exit 0 and when another screen opens, and is kept on a refusal; exit 0 opens the item's domain page through `openDomain`, so Back returns to the item, unless another screen opened while it ran, and a refusal stays on the item with the CLI's message; the watcher turns the recorded request into a `start` event for the coordinator; while a request is pending, the item's row carries a Starting chip and its detail status reads Starting, in the building tone, derived from `startRequested` with no stored status). The Answer button on an item's detail
screen runs `coordinate item answer --domain <d> -- <id> <answer>` at once. In the answer flow, Answer also sends at once if the flow opened with exactly one ask, including a finding ask (`coordinate finding answer` for findings). Exit 0 returns to the domain as "Send all and back" does; failure shows the CLI message and keeps the draft. A flow opened with one ask keeps the header and back navigation and fills the rest of the panel with its question card, without progress, a summary, or batch controls. Skip and successful Dismiss return to the domain rather than opening a summary. Flows that opened with multiple asks keep their carousel and batch controls even if the question count shrinks: Answer queues (per domain, kept while the panel lives), and "Send all and back" runs the applicable answer command once per queued answer in order, stopping at the first failure with the rest still queued. The answer flow's Dismiss and item detail's Dismissed choice both run `coordinate item close --domain <d> --dismissed --outcome ...`. Item detail puts Start and Change status in a full-width footer outside the scrolling body. Change status is disabled on done and dismissed items; elsewhere it opens a Popover above the trigger with open, building, in-review and parked minus the item's own (`OUTSIDE_TERMINAL_STATUSES`), and Dismissed. Only the first four use `coordinate item update --domain <d> --status <s> -- <id>`. The control shows "Moving to ..." while the CLI runs, shows its message on failure and reloads after exit 0. Edit and Delete (`FieldEditModel` in view.ts, `EditTarget`, `editCommand` and `deleteCommand` in model.ts) cover an item's title and a closed item's outcome, each coordinator decision (not answer or discussion records, nor the open ask, answers and notes), a finding's title, detail and closed outcome, each policy, the focus and each Boundary path: each field carries a chin, a full-width bar ruled off below it (no border or rounded corners of its own, at the panel button's height plus `EDIT_CHIN_INSET`), whose ghost buttons sit at its right end and are always shown, never revealed on hover: Delete (the x icon, only on a list entry: a decision, a policy, a Boundary path) then Edit (herdr-ui's pencil beside its label) in display mode, Cancel then Save while editing, and "Delete?" with Cancel then Delete while a delete asks. A ghost button is the panel button in herdr-ui's `GHOST_STYLE`: no fill at rest and the hover fill under the pointer. A CLI refusal sits on its own row above the chin. Edit opens the answer field's textarea in place with the field's current Markdown or text; Each value rides in its flag (`--md=<value>`), because the CLI reads a separate value that starts with a dash, such as a Markdown list, as a flag. Save runs `item edit --title|--outcome-md|--decision <key> --md`, `finding edit --title|--detail-md|--outcome-md`, `backlog policy replace --md`, `backlog focus --md` or `backlog boundary replace` (titles go as plain text), closes the editor and reloads after exit 0, and keeps it open with the CLI's message otherwise. Delete first shows "Delete?" with Delete and Cancel on the entry, then runs `item edit --decision <key> --remove`, `backlog policy rm` or `backlog boundary rm`. A decision is addressed by `decisionKey` from the store. Each is a mutation the CLI accepts
from outside a Herdr terminal and records for the watcher's `edited` event; for `item update` only a lone `--status` from that list is. Delegate-harness policy reads and edits also go through the CLI:
`harness-policy show --json [--domain <d>]`, `global-set`, `domain-set`, and `domain-reset`, with
`--expected-revision` on every mutation. Never read or write the policy JSON from the mod. The domain
page also reads the backlog of each other domain the shown one's `blockedBy` refs name, the same way it reads the shown one, for the Blocked item group (after Open: an item with an open or unreadable blocker shows only there, with a "waits on" note naming those blockers, and returns to its status group once they close; `isItemBlocked` and `blockerStates` from the store decide it) and the detail's Blocked by (each blocker as a `coordinate-panel:<ref>` link and where it stands) and Blocks (the items in every backlog read so far that wait on it) facts; a `coordinate-panel:<domain>:<id>` link opens that domain's item. It reads `queue show --domain <d> --json` (the Queued item group: an open item in the
capacity queue shows only there, with its machine and place in that machine's queue, unless it
has an ask) and `watch outbox --domain <d> --json` (the Lists card's Outbox row and page of
undelivered watcher events) and `pr list --domain <d> --json` (each PR subscription's latest known status, which colors the item row PR badges) and `wiki list --domain <d> --json` (the Lists card's Wiki row and page:
the domain wiki's pages in index order, never the shared wiki; a retro's `wiki` links to its page the same way) after each load of the shown domain's
backlog, and `wiki show --domain <d> --json -- <name>` when a wiki page opens (its frontmatter
facts from the list, its body as `TextView.markdown`). A policy's `wiki: [[name]]` on the Policies
page links to that page while the list has it, and stays plain text otherwise. A failed or invalid
read shows nothing (a 0 count, no body), never an error. The Lists card's Subscriptions row and page read the backlog document too (no CLI call): its count is `prSubscriptions`, and the page lists each PR with Linked or Manual and the items whose `prs` link it, as linked prose; an item's detail Details card shows an item's `prs` as a Pull requests fact, one per row, and an item's row on the domain page carries one badge per `prs` ref (herdr-ui's git-branch icon and `#<number>`, before the Starting and delegate chips), toned by the PR's latest known state from `pr list --json` (open green `ansi2`, merged purple `ansi5`, the palette's magenta that in-review also uses, closed red `ansi1`; muted when that read failed or has no entry; `PR_STATE_TONES` in look.ts), that opens the PR in the system browser without opening the item: the fresh status URL from that read when it is a web URL, else the matching subscription's `baseline.status.url` when it is a web URL, else `https://<host>/<owner>/<repo>/pull/<n>` on github.com or `/pulls/<n>` on any other host (`prUrl` and `itemPrLinks` in model.ts). The Lists card's Retros row reads the backlog document itself: its count is the running retros, and its page lists every retro newest first (id, delegate, status, the delegate's live, ended or gone state as an item's Delegates card shows it, the subject and findings as linked prose, the reason, and the wiki citation while the list has the page), read-only; a session subject stays plain text, since the panel has no session screen, and an archived item id stays plain as in any prose; a document from before retros shows 0 and None. `joinDelegates` files a retro's delegate under its retro (`byRetro`), so a live one never shows under Unfiled delegates, still counts on the Domains listing, and adds no attention. Backlog documents, the domain list and ended records come from the config's `state_backend`: on `files` (the default) the panel reads `<state_dir>/backlogs/*.json` and `<state_dir>/ended/<session>.json` directly and watches the backlogs and state folders; on `herdr-doc` it reads them only through `coordinate backlog list --json --documents [--domain <d>]` on its own machine (the listing and the policy dialog's domain list without `--domain`, one domain's page with it), watches no folder and rereads on the 30-second refresh; a failed read shows the CLI's message as an unreadable backlog or listing. Open coordinator, the terminal icon before the cog, runs `agent.focus {terminal}` on the terminal the domain's lease names: from the listing's `lease.terminal` on `herdr-doc`, the lease's bare address on `files`; it shows only while `terminals()` lists that terminal live, so a domain with no lease shows no button. Never read the capacity or watch JSON, or
the wiki folder, from the mod. Displayed paths show the home folder as `~` through `tildePath` in model.ts (display only: argv, ids and keys keep the full path), and a fact's values stack one per row, never in columns. On an item's detail screen, the open ask stays full above Details. Answered asks go between Details and Decided, newest first, and show just their question and answer above a full-width Show all / Show less row (per card, panel memory); context, options, rationale, date and notes appear only in the full card. No part inside an ask card (detail or answer flow) has its own border or rounded corners; parts are ruled off by dividers. Before drawing, `linkIds`/`linkProse` in `model.ts` turn whole-token ids the shown domain's backlog has (`i<n>`, `f<n>`, `p<n>`, closed records included) into `coordinate-panel:<id>` links; plain text that contains one renders as escaped Markdown. Every prose `TextView` has `on_link_click`: an id opens its item, finding or the Policies page, an http(s) URL opens in the browser, anything else does nothing. Every CLI
call runs as `/usr/bin/env -u HC_TERMINAL_ID <bun> <cli>`, where `<cli>` is the absolute path `scripts/build.ts` bakes as `COORDINATE_CLI`: the build's `COORDINATE_CLI` when set (empty or missing fails the build), else the first installed coordinate skill it finds among the Pi and Claude Code skill folders, else the build fails naming the paths it checked. Unsetting the variable keeps the panel that
caller even in an app started from a terminal. A mod's `exec` runs with the app's environment,
whose PATH has no bun, so `scripts/build.ts` bakes `<bun>` from the build's own PATH as
`COORDINATE_BUN`; reinstall after moving bun. It bakes the build's `hc` the same way as `COORDINATE_HC`, and fails when hc is missing or not executable, and passes it to every CLI call as `/usr/bin/env -u HC_TERMINAL_ID COORDINATE_HC=<hc> <bun> ...`, which the CLI runs in place of a bare `hc`. The answer flow shows the CLI's message on a non-zero exit or failed start and reloads the backlog only after exit 0. Policy writes use revision checks; on a stale revision the panel rereads canonical policy to surface a conflict, while other failures preserve the draft and show the CLI message. The editor opens in a Herdr dialog: the settings cog in the panel header (Herdr's shipped `mods/workspace-chrome/settings.svg`) calls `openOverlay` (through `overlay.ts`, which the tests replace) for another copy of this same mod, with the domain on a domain page or global defaults on Domains. A copy reads its overlay props from `props()`, never from `init`'s argument, and `policyDialogProps` validates them; the tests mount the copy through a `props()` override of the real shape. That copy draws `policy-dialog.ts`, a settings window that mirrors herdr-finbar's (880 by 620, drawn by the mod with its own border, corners and shadow inside a frameless, full-window, `modal` dialog, as Herdr's win98 mod does; a sidebar with its title and three page entries, Harnesses, Agents, and Machines, the raised one naming the page shown; a pane whose top row holds the page label and a scope dropdown, Global with herdr-ui's globe then every backlog domain, over that page's rows: every setting that holds a list draws its title and description, then one row per entry with the entry's name at the left and its control at the right: Harnesses holds Enabled harnesses (a switch per harness) and Default harness (No default, then each harness, with Make default or a Default tag), Agents one card per role (its name and description with Edit and Remove, then a row per harness whose model picker is a controlled Popover floating above the page, with herdr-ui's `menuInput` filter field over the harness's models sorted by ID; its trigger has no click of its own, the Popover owns the press), Machines Enabled machines (Any machine, then each machine the view's `machines` lists, a switch each, with its Herdr state beside it when not connected) and Default machine (Coordinator's machine, then each machine, Make default or Default, beside its state when not connected or Not enabled; Make default is inert for either), every page under the one Inherit global switch). The editor under the role cards takes a name and a description: Add role needs both, and Edit fills them with a role's current values (clearing the description is allowed). Only machines the view lists are offered; a machine edit drops any the saved selection still names, and the CLI's machine list leaves out machines `hc machine ls` marks `temporary`. The dropdown tags each domain with its own saved override (Inherit global off) "Override"; the global view lists no overrides, so the copy reads `harness-policy show --json --domain <d>` once per listed domain, again on each policy change and after a successful write, and a failed read just shows no tag. The dropdown, like each role's model picker, item detail's Change status and the answer flow's speed menu, is built by herdr-ui's `menuPopover`: a controlled Popover that owns the press on a trigger with no click of its own (a click handler as well opened it on the press and closed it again on release), floating in its own layer; the scope dropdown's, model picker's and speed menu's rows sit in herdr-ui's `menuScrollList`, a native scrolling list with a height cap, so the wheel scrolls the menu rather than the window (a cap on the Popover's content itself took no wheel input). It only reads and writes policy, keeps a draft per scope that Save writes through the revision-checked CLI (a domain's Inherit global switch is part of the draft: a set, or a reset). Switching scope never asks: it shows that scope's draft. The revision covers the whole file, so a draft is carried onto a newer read when its own scope's policy is unchanged and is stale only when that changed. It shows write errors, a stale draft and a Reload button inline, plus notices computed from the draft: a domain override that equals global (it will stop following global), a domain override that re-enables a harness or machine global disables, and on the global scope each domain whose override keeps a harness or machine the draft disables; and asks "Discard changes?" in the window before closing (Cancel, Escape, or a click beside the window) while any scope has unsaved changes, and closes at once otherwise; Escape is handled in the window and stops there, as Herdr's shipped `confirm` dialog does. Herdr would close a plain dialog on a click beside it without asking, which is why the mod draws the window and catches that click itself. The panel renders a prose field's Markdown sibling (`prose()` from the store picks it) with native `TextView.markdown`, inline fields through `inlineMarkdown` in `model.ts` so they stay one paragraph, and a truncated caption through `markdownPlain`; it shows the plain text field, as before, only when there is no sibling. Its answers and Dismiss keep the plain flags, so those still work against an older CLI; Edit and Delete need the CLI from the same change, so land and install both together. The mods share the backlog schema and validator by relative import from

`skills/coordinate/scripts/lib/backlog-store/`, which must stay dependency-free (Herdr has no
`TextEncoder`, so Effect Schema cannot load in a mod).

## Shared unmanaged core and Pi async fleets

Keep mod-compatible behaviour in `hooks/core/*.ts`. A mod imports only its own plugin's
files, and its runtime has no Node, DOM, or npm packages, so that core stays plain
TypeScript with no imports outside `hooks/core/`.

For `to-code` async fleets, put the browser-safe Effect Machine definition and report
validation in `fleet/`, Node/Herdr/storage operations in `pi/`, and the simulator in
`demo/`. Pi tools and the browser must import the same `fleet/` definition, never copy
its transitions into a separate reducer. The Claude mod retains the dependency-free
unmanaged tools and does not import `fleet/`.

```ts
// Pi and the browser share this model; only Pi imports Node-backed operations.
import { ticketMachine } from "../fleet/model.ts";
```

Record accepted reports and pending callbacks durably before releasing a worker's
assignment stop gate. Rearm that gate on every correlated follow-up assignment. Machine
snapshots alone do not provide cross-process persistence or reliable callback delivery.

Use current `hc` contracts in `hooks/core/herdr.ts` for shared transport. Core terminal addresses, not app pane IDs, identify workers; `herdr-app` owns visible topology. Keep startup registration separate from task completion and preserve predecessor evidence needed for callback recovery. The supported runtime and persisted-run boundary live in `plugins/to-code/README.md`.

The adapters inject what differs per harness, the process runner and the session store:

```ts
// hooks/register.ts (Claude Code mod)
const processRunner = ($: EngineInterface): Runner => async (argv, timeoutMs) => {
  const ran = await $.process.run(argv, { timeoutMs: Math.min(timeoutMs, 600_000) });
  return { exitCode: ran.exitCode ?? 1, stdout: ran.stdout, stderr: ran.stderr };
};

// pi/index.ts (pi extension, Node is available)
export const nodeRunner: Runner = (argv, timeoutMs, signal) => /* execFile with signal */;
```

Mod constraints that `claude plugin validate` enforces:

- `$` may only be passed to functions declared at the top level of `register.ts`.
- Matchers name tools literally or by `RegExp` (`{ tool: /^mcp__to-code__fleet_/ }`); a
  computed string fails the type-check.
- Values a drawing or a later hook reads go in `$.state`, declared in `types/index.d.ts`.

## Two test runners

| Files                                                                       | Runner                              | Imports               |
| --------------------------------------------------------------------------- | ----------------------------------- | --------------------- |
| `hooks/core/*.spec.ts`, `fleet/*.spec.ts`, `pi/*.spec.ts`, `demo/*.spec.ts` | `bun run test` (root vitest)        | `vitest`              |
| `tests/*.test.ts`                                                           | `claude plugin test plugins/<name>` | `claude-code/testing` |

`claude plugin test` runs every `*.test.ts` under the plugin, so vitest tests use the
`.spec.ts` suffix. The root `vitest.config.ts` includes those `*.spec.ts` and excludes
`plugins/*/tests/**` and `plugins/coordinate/**`. `plugins/coordinate/herdr` stays on
`bun:test` with its own `bunfig.toml` and preloads; the oxlint `no-restricted-imports`
rule bans `bun:test` everywhere else. `bun run verify` runs the to-code mod suite as its `to-code mod test` step, skipped
in CI and when `claude` is not on PATH. In a mod test, answer each op the plugin calls beneath
it, wrapped in `value`:
`on("process.run", async () => ({ value: { exitCode: 0, stdout, stderr: "", ... } }))`.

## Checks

- Root `bun run check` type-checks the core and the pi adapter; it excludes `hooks/register.ts`,
  `tests/`, and `types/`.
- `tsc -p plugins/<name>` type-checks the mod against `.claude-plugin/types/`, which Claude
  Code writes when it loads the mod (`claude --plugin-dir plugins/<name>`) and git ignores.
- `claude plugin validate plugins/<name>` and `claude plugin validate .` after manifest edits.
- pi dev dependencies pin a release at least five days old (`bunfig.toml`
  `minimumReleaseAge`), with peer dependencies `"*"`.
