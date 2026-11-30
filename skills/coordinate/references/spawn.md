# Spawn

`coordinate spawn <domain>` starts a coordinator for a domain, where `delegate` starts a worker on one item. Run it from a coordinator terminal; it refuses while the domain already has a live coordinator or lease, so go to that one instead.

- It seeds the domain's backlog first: creates it if missing, adds `--cwd` to the owned Boundary, and adds each `--item "<title>"` as an open item, skipping a title an unclosed item already has. Without `--cwd` it starts in the backlog's first owned Boundary path.
- The new coordinator runs in its own unfocused space with no parent, so it outlives you.
- `--harness`, `--model` and `--effort` follow the Delegate rules ([harness-policy.md](harness-policy.md)), checked against the new domain's harness policy.

It then waits about 120s for the new coordinator to arm its watcher. `ready` (exit 0) names the watcher. `not ready` (exit 1) comes after the backlog was seeded and the coordinator launched, so report it rather than running spawn again (a retry is right only after an error before the launch). A coordinator still starting or blocked on a dialog keeps running in the named tab for the user to answer; one that is gone ended before arming its watcher, so report that and ask.

Done when spawn prints `ready`, or you have given the user its not-ready line.
