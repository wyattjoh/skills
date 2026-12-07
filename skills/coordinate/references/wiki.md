# Wiki

Read this before writing a page, on a `lint-due` event, or when `wiki lint` or `wiki commit` fails. When to query and ingest is in [SKILL.md](../SKILL.md#wiki).

- **Single writer.** You write your domain's wiki; only the manager writes the shared one. Request a shared change with `coordinate item add "<change> (from <domain>)" --domain manager`. Delegates contribute through reports and findings.
- **History, not present.** Date or commit-tie each claim about code ("As of 2026-11-23 (abc1234), ..."). When the code changes, add a superseding dated claim and keep `sources` naming where each came from.

## Pages

One flat folder: `index.md` links every page as `[[name]]`, and each other `*.md` file is a page you write with your ordinary file tools. Each page starts with YAML frontmatter:

```yaml
name: watcher-poll-interval # the file's name without .md
description: one line, used in index.md and WIKI.md
type: decision # decision | problem | subsystem | preference | retro
covers: # optional; omitted = index only
  - repo: github.com/wyattjoh/skills # origin remote slug of a Boundary checkout
    globs: ["skills/coordinate/scripts/lib/watch*.ts"]
  - root: ~/infra # absolute or ~ path outside any repo
    globs: ["herdr/*.toml"]
created: 2026-11-23
updated: 2026-11-23
sources: [item:i4, delegate:fix-watch, commit:wyattjoh/skills@abc1234]
supersedes: []
```

`covers` names the code the page makes claims about; a checkout with no remote is named by its absolute path. A `settled` event carries one `<wiki>` child (the page's file path) per page whose `covers` match a file the delegate changed.

`sources` names where each claim came from (`item:`, `delegate:`, `commit:`, `session:`); an ignored `.scratch/` report path will not survive, so cite the item or delegate instead.

## At launch

`coordinate delegate` writes `WIKI.md` beside the delegate's brief, listing each domain and shared page whose `covers` match the delegate's repo or `--cwd` folder, and its first message points at it. Pages without `covers` stay out of it, so give a page `covers` when delegates touching that code should read it.

## Lint and commit

`coordinate wiki lint` checks the entire wiki and exits 1 naming each problem (`--help` lists the checks). A `covers` entry whose `repo` names no Boundary checkout, such as a shared page covering another domain's repo, is skipped rather than flagged. Lint is mechanical; contradictions between pages stay your judgment.

`coordinate wiki commit -m "<one line>"` stages all changes and refuses on lint problems in the changed files or links left dangling by a removed or renamed page. Fix the listed blocking problems and rerun the commit. Problems elsewhere, including stale findings and `covers` problems in unchanged pages, print as warnings without blocking the commit. With `--json`, `problems` lists blockers and `warnings` lists non-blocking issues.

## Lint-due

The watcher fires `lint-due` (`due`, `last`) a week after the last passing `wiki lint --mark`. Done when lint is clean, stale findings are closed or promoted, contradictions between pages are resolved by superseding the wrong claim, the change is committed, and `wiki lint --mark` has restarted the clock. `--mark` covers the domain wiki only.

## Reading

`coordinate wiki list` prints the domain wiki's pages in index order, and `wiki show <name>` prints one page. Both are read-only.
