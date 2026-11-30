# Stop coordinating

When the user asks to stop coordinating, stop dispatching new work first. Do not silently end live delegates. Leave them running and report that they will be unwatched unless the user authorizes ending them. Record unresolved user decisions as backlog asks before stopping.

Run `coordinate stop` from the coordinator terminal. It stops the watcher, drops capacity-queued launches, resets stale `building`/`delegated` items to `open` (or to `waiting-user` when an ask is recorded), releases this terminal's coordinator lease, and removes its coordinator role/domain labels. It does not end delegates. Items with live delegates remain `delegated`, and asks remain `waiting-user`. A tab title may still display the domain after its coordinator labels are removed.

If `coordinate stop` cannot complete, read its error before taking another action. Do not kill a watcher by PID or guess at label commands. The lease expires after three minutes without renewal, but an explicit release is preferred.

Finish by reporting which delegates remain running unwatched, any unresolved asks, queued launches removed, item status changes, and whether the watcher, lease and coordinator labels were stopped or released. Do not imply that stopping the watcher stops delegates.
