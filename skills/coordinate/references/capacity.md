# Capacity and the launch queue

## Budgets

- Each machine's budget is keyed by its Herdr machine name. The config key `local` and this host's OS hostname also resolve to this core; when several keys name it, its Herdr name wins, then the hostname, then `local`.
- Coordinate child-review delegates count against the budget but are never refused by it. Delegates on other machines count only against their own machine.
- A launch counted against a machine the Herdr listing does not show connected is refused (exit 1) rather than treated as idle, and the watcher reports `capacity-unavailable` for it instead of a wake: tell the user that machine is unreachable.

## Queue

`--queue-if-full` records only the item id, target machine and enqueue order; it stores no message, options or argv and starts nothing. `coordinate queue show` lists each machine's queue. The domain watcher wakes the coordinator for the oldest eligible item per machine when that machine has capacity (settled delegates whose terminals are still live count as live); it starts no work itself. Closing or dismissing an item drops its entry. Items waiting on the user, in review or parked stay queued but get no wake until they are active again.

## Capacity wake

Reconstruct the original authorized launch from the conversation, the item and its brief, then rerun it with `--retry-queued` and the original `--harness` (and the same `--machine` for a remote one), for example `coordinate delegate fix-login --task "fix login" --repo <repo> --harness pi --brief <brief> --item i4 --retry-queued`. The retry rechecks harness policy, queue order and the budget; if it is refused, the item stays queued and the watcher wakes again. A successful start removes the entry, and a stale wake is ignored.

After a restart, the queue cannot rebuild launch context. Recover each option and the prior authorization from the backlog, brief and conversation; when anything is missing, ask the user instead of guessing or launching.
