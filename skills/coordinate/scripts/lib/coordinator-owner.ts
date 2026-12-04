import { Effect, Option, Schema } from "effect";
import { isRecord } from "./backlog-store/schema.ts";
import type { Config } from "./config.ts";
import { localMachine } from "./delegate-capacity.ts";
import { checkDomainName, coordinators, L, Refused } from "./fleet.ts";
import * as hc from "./herdr.ts";
import {
  abandonedLease,
  leaseLive,
  leaseOf,
  leaseRefusal,
  LEASE_TTL_MS,
  renewLease,
  verifiedLease,
} from "./lease.ts";
import { stateStore } from "./state.ts";
import { keys, runCommand } from "./state-store.ts";
import { armWatcher, ownedWatcherInfo, stopWatcher, watcherInfoLine } from "./watch-terminal.ts";

const refused = (message: string) => new Refused({ message });
const takeoverHint = (domain: string) =>
  `use coordinate takeover ${domain} for an explicit handoff`;
const liveCoordinators = (domain: string) =>
  Effect.map(coordinators(domain), (terminals) => terminals.filter((terminal) => terminal.live));

/** Serialize coordinator lifecycle writes, including watcher launch, on either state backend. */
export const withCoordinatorClaim = <A, E, R>(
  config: Config,
  domain: string,
  use: Effect.Effect<A, E, R>,
) => {
  const store = stateStore(config.stateDir);
  return checkDomainName(domain).pipe(
    Effect.andThen(
      Effect.acquireUseRelease(
        store
          .claim(domain, "coordinator-lifecycle")
          .pipe(
            Effect.catchTag("ClaimBusy", (error) =>
              Effect.fail(
                refused(
                  `another coordinator lifecycle command for ${domain} is in progress or ownership could not be verified: ${error.message}`,
                ),
              ),
            ),
          ),
        () => use,
        store.release,
      ),
    ),
  );
};

/** Read-only preflight, repeated under the claim before start can write. */
export const startOwner = Effect.fn("startOwner")(function* (
  config: Config,
  domain: string,
  address: string,
  now: number,
) {
  const machine = yield* localMachine();
  const store = stateStore(config.stateDir);
  const unsupported = store.refusal(keys.backlog(domain));
  if (unsupported !== undefined) return yield* refused(unsupported);
  const held = yield* verifiedLease(store, domain);
  const abandoned =
    held !== undefined &&
    leaseLive(held, now) &&
    (held.machine !== machine || held.address !== address)
      ? yield* abandonedLease(held, machine)
      : undefined;
  if (
    held !== undefined &&
    leaseLive(held, now) &&
    abandoned === undefined &&
    (held.machine !== machine || held.address !== address)
  )
    return yield* refused(`${leaseRefusal(domain, held)}; ${takeoverHint(domain)}`);
  yield* checkOtherCoordinators(domain, address);
  const caller = yield* hc.get(address);
  if (!caller?.live || caller.address !== address)
    return yield* refused(`cannot verify ${address} is a live terminal`);
  if (caller.labels[L.role] === "coordinator" && caller.labels[L.domain] !== domain)
    return yield* refused(
      `${address} already coordinates ${caller.labels[L.domain] ?? "another domain"}; stop it there first`,
    );
  yield* ownedWatcherInfo(config, domain, address);
  return { machine, abandoned };
});

const checkOtherCoordinators = Effect.fn("checkOtherCoordinators")(function* (
  domain: string,
  owner: string,
) {
  const others = (yield* liveCoordinators(domain)).filter((terminal) => terminal.address !== owner);
  if (others.length > 0)
    return yield* refused(
      `${domain} already has a live coordinator: ${others.map((terminal) => terminal.address).join(", ")}; ${takeoverHint(domain)}`,
    );
});

/**
 * Arm or report a watcher only for the calling lease holder. The recorded holder renews its own
 * lease when it lapsed, as after its watcher exited stale and stopped renewing it.
 */
export const resumeWatcher = (config: Config, domain: string, owner: string, replace = false) =>
  withCoordinatorClaim(
    config,
    domain,
    Effect.gen(function* () {
      const machine = yield* localMachine();
      const store = stateStore(config.stateDir);
      const held = yield* verifiedLease(store, domain);
      const now = Date.now();
      if (held !== undefined && (held.machine !== machine || held.address !== owner))
        return yield* refused(
          leaseLive(held, now)
            ? `cannot resume ${domain} from ${owner}: lease belongs to ${held.machine}/${held.address} until ${held.expiry}; run coordinate start ${domain} to renew your own lease, or ${takeoverHint(domain)}`
            : `cannot resume ${domain} from ${owner}: the lease of ${held.machine}/${held.address} expired at ${held.expiry}; run coordinate start ${domain} to take it`,
        );
      if (held === undefined)
        return yield* refused(
          `cannot resume ${domain} from ${owner}: no verified lease; run coordinate start ${domain} to take it`,
        );
      yield* checkOtherCoordinators(domain, owner);
      if (!leaseLive(held, now)) {
        const caller = yield* hc.get(owner);
        if (
          !caller?.live ||
          caller.labels[L.role] !== "coordinator" ||
          caller.labels[L.domain] !== domain
        )
          return yield* refused(`owner ${owner} is not a live coordinator for ${domain}`);
        const renewal = yield* renewLease(store, domain, { machine, address: owner }, now);
        if (!renewal.renewed)
          return yield* refused(
            `cannot resume ${domain} from ${owner}: its lease changed while renewing; run coordinate start ${domain}`,
          );
      }
      return yield* armWatcher(config, domain, owner, replace);
    }),
  );

const Handoff = Schema.Struct({
  token: Schema.String,
  pid: Schema.Number,
  machine: Schema.String,
  from: Schema.String,
  to: Schema.String,
  deadline: Schema.Number,
  report: Schema.optionalKey(Schema.String),
});
type Handoff = typeof Handoff.Type;
const handoffOf = (value: unknown) =>
  Schema.decodeUnknownOption(Handoff)(isRecord(value) ? value.coordinatorHandoff : undefined);
const sameRequest = (left: Handoff, right: Handoff) =>
  left.token === right.token &&
  left.pid === right.pid &&
  left.machine === right.machine &&
  left.from === right.from &&
  left.to === right.to &&
  left.deadline === right.deadline;
const requesterAlive = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const heldBy = (value: unknown, request: Handoff) => {
  const lease = leaseOf(value);
  return lease?.machine === request.machine && lease.address === request.from;
};

/** Record an acknowledgment and report from the incumbent terminal for one exact request. */
export const acknowledgeHandoff = Effect.fn("acknowledgeHandoff")(function* (
  config: Config,
  domain: string,
  token: string,
  report: string,
  owner: string | undefined,
) {
  yield* checkDomainName(domain);
  if (!owner || !report.trim())
    return yield* refused("handoff-ack requires the incumbent terminal and a nonempty report");
  const machine = yield* localMachine();
  const caller = yield* hc.get(owner);
  if (
    !caller?.live ||
    caller.address !== owner ||
    caller.labels[L.role] !== "coordinator" ||
    caller.labels[L.domain] !== domain
  )
    return yield* refused(`cannot verify ${owner} is the incumbent coordinator for ${domain}`);
  return yield* runCommand(stateStore(config.stateDir), keys.backlog(domain), ({ value }) => {
    const request = handoffOf(value);
    if (
      !isRecord(value) ||
      Option.isNone(request) ||
      request.value.token !== token ||
      request.value.from !== owner ||
      request.value.machine !== machine ||
      request.value.deadline <= Date.now() ||
      request.value.report !== undefined ||
      !requesterAlive(request.value.pid) ||
      !heldBy(value, request.value)
    )
      return Effect.fail(
        refused(
          `no matching pending handoff for ${domain}: wrong, expired, or already acknowledged request`,
        ),
      );
    return Effect.succeed({
      write: true as const,
      next: { ...value, coordinatorHandoff: { ...request.value, report: report.trim() } },
      value: [
        `acknowledged handoff ${token} for ${domain} to ${request.value.to}; stop acting as its coordinator`,
      ],
    });
  });
});

const verifyIncumbent = Effect.fn("verifyIncumbent")(function* (domain: string, from: string) {
  const live = yield* liveCoordinators(domain);
  if (live.length !== 1 || live[0]?.address !== from)
    return yield* refused(
      `cannot verify one incumbent for ${domain}: lease names ${from}, live coordinator labels: ${live.map((t) => t.address).join(", ") || "none"}`,
    );
  const old = yield* hc.get(from);
  if (
    !old?.live ||
    old.address !== from ||
    old.labels[L.role] !== "coordinator" ||
    old.labels[L.domain] !== domain
  )
    return yield* refused(`incumbent ${from} is no longer verifiable for ${domain}`);
});

const verifySuccessor = Effect.fn("verifySuccessor")(function* (owner: string) {
  const terminal = yield* hc.get(owner);
  if (!terminal?.live || terminal.address !== owner || terminal.labels[L.role] === "coordinator")
    return yield* refused(
      `successor ${owner} must be a live terminal not already labelled as a coordinator`,
    );
});

/** Request a same-core transfer and finish it only after the incumbent has filed and acknowledged. */
export const takeover = Effect.fn("takeover")(function* (
  config: Config,
  domain: string,
  owner: string | undefined,
  ackTimeoutMs = 90_000,
) {
  yield* checkDomainName(domain);
  if (!owner)
    return yield* refused(
      "HC_TERMINAL_ID is unset: run takeover in the intended successor terminal",
    );
  const store = stateStore(config.stateDir);
  const key = keys.backlog(domain);
  return yield* withCoordinatorClaim(
    config,
    domain,
    Effect.gen(function* () {
      const machine = yield* localMachine();
      const lease = yield* verifiedLease(store, domain);
      if (!lease || (lease.address === owner && lease.machine === machine))
        return yield* refused(
          `no foreign lease to hand off for ${domain}; run coordinate start ${domain}`,
        );
      if (lease.machine !== machine)
        return yield* refused(
          `incumbent ${lease.machine}/${lease.address} is on another core; cross-core takeover is not supported. Have it file the handoff and run coordinate stop before starting here`,
        );
      const from = lease.address;
      yield* verifySuccessor(owner);
      yield* verifyIncumbent(domain, from);
      yield* ownedWatcherInfo(config, domain, from);
      const request: Handoff = {
        token: crypto.randomUUID(),
        pid: process.pid,
        machine,
        from,
        to: owner,
        deadline: Date.now() + ackTimeoutMs,
      };
      yield* runCommand(store, key, ({ value }) =>
        isRecord(value) && heldBy(value, request)
          ? Effect.succeed({
              write: true as const,
              next: { ...value, coordinatorHandoff: request },
              value: undefined,
            })
          : Effect.fail(refused(`lease changed before requesting handoff for ${domain}`)),
      );

      const dropRequest = (completed: boolean) =>
        runCommand(store, key, ({ value }) => {
          const pending = handoffOf(value);
          if (
            !isRecord(value) ||
            Option.isNone(pending) ||
            pending.value.token !== request.token ||
            (!completed && pending.value.report !== undefined)
          )
            return Effect.succeed({ write: false as const, value: undefined });
          const { coordinatorHandoff: _handoff, ...next } = value;
          return Effect.succeed({ write: true as const, next, value: undefined });
        });
      return yield* Effect.gen(function* () {
        const report = yield* Effect.gen(function* () {
          yield* hc.send(
            from,
            `Explicit coordinate handoff ${request.token}: your coordinator role for ${domain} is ending. File all open work, decisions, outstanding asks and delegate state in Backlog, then stop acting as coordinator. Do not run coordinate stop or end agents. From this terminal run coordinate handoff-ack ${domain} ${request.token} --report "<Backlog record IDs, delegate state and next steps for ${owner}>". The acknowledgment sends your report to ${owner} and authorizes transfer to that terminal only.`,
          );
          for (;;) {
            const { value } = yield* store.read(key);
            const pending = handoffOf(value);
            if (
              Option.isNone(pending) ||
              !sameRequest(pending.value, request) ||
              !heldBy(value, request)
            )
              return yield* refused(`handoff request or incumbent lease changed for ${domain}`);
            if (pending.value.report !== undefined) return pending.value.report;
            yield* Effect.sleep("250 millis");
          }
        }).pipe(
          Effect.timeoutOrElse({
            duration: Math.max(0, request.deadline - Date.now()),
            orElse: () =>
              Effect.fail(
                refused(
                  `handoff for ${domain} timed out waiting for acknowledgment from ${from}; ownership was not changed`,
                ),
              ),
          }),
        );
        yield* verifyIncumbent(domain, from);
        yield* verifySuccessor(owner);
        yield* stopWatcher(config, domain, from);
        // Keep the old lease until its watcher is gone, then compare and transfer in one write.
        yield* runCommand(store, key, ({ value }) => {
          const pending = handoffOf(value);
          if (
            !isRecord(value) ||
            Option.isNone(pending) ||
            !sameRequest(pending.value, request) ||
            pending.value.report !== report ||
            !heldBy(value, request)
          )
            return Effect.fail(
              refused(`handoff authorization changed before transferring ${domain}`),
            );
          return Effect.succeed({
            write: true as const,
            next: {
              ...value,
              lease: {
                machine,
                address: owner,
                expiry: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
              },
            },
            value: undefined,
          });
        });
        yield* hc.label(from, { [L.role]: "", [L.domain]: "" });
        yield* hc.label(owner, { [L.role]: "coordinator", [L.domain]: domain });
        const armed = yield* armWatcher(config, domain, owner);
        if (armed.state === "unavailable") return yield* refused(watcherInfoLine(armed));
        const watcher = yield* Effect.gen(function* () {
          for (;;) {
            const info = yield* ownedWatcherInfo(config, domain, owner);
            if (info.state === "running") return info;
            yield* Effect.sleep("250 millis");
          }
        }).pipe(
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () =>
              Effect.fail(refused(`new watcher for ${domain} did not verify within 15 seconds`)),
          }),
        );
        yield* verifyIncumbent(domain, owner);
        const previous = yield* hc.get(from);
        if (!previous || previous.labels[L.role] || previous.labels[L.domain])
          return yield* refused(`could not verify ${from}'s old coordinator labels were cleared`);
        const current = yield* verifiedLease(store, domain);
        if (
          current?.machine !== machine ||
          current.address !== owner ||
          !leaseLive(current, Date.now())
        )
          return yield* refused(`could not verify the successor lease for ${domain}`);
        yield* dropRequest(true);
        return [
          `transferred ${domain} from ${from} to ${owner}`,
          watcherInfoLine(watcher),
          `handoff ${request.token} from ${from}:`,
          report,
        ];
      }).pipe(
        Effect.ensuring(dropRequest(false).pipe(Effect.ignore)),
        Effect.mapError((error) =>
          refused(
            `takeover did not complete: ${error.message}; inspect the lease, labels and watcher before retrying (see coordinate Restart)`,
          ),
        ),
      );
    }),
  );
});
