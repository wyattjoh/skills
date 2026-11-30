# Stop coordinating

When the user asks to stop coordinating, stop dispatching new work and record unresolved user decisions as backlog asks. Live delegates keep running unless the user authorizes ending them.

Run `coordinate stop` from the coordinator terminal (`--help` lists what it does). Afterwards, items with live delegates stay `delegated` and asks stay `waiting-user`; the tab title may still show the domain. When it fails, read its error and fix that, rather than killing the watcher by PID or editing labels by hand. An unreleased lease expires after three minutes without renewal.

Report which delegates run on unwatched (stopping the watcher stops none of them), any unresolved asks, the queued launches removed, item status changes, and whether the watcher, lease and coordinator labels were released.
