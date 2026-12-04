import { Effect, Option } from "effect";
import type { Config } from "./config.ts";
import { canonicalMachine, liveDelegateCount, machineDelegateBudget } from "./delegate-capacity.ts";
import { Refused } from "./fleet.ts";
import { resolveEffectiveHarnessPolicy } from "./harness-policy.ts";
import * as hc from "./herdr.ts";
import { Platform, Proc, type SpawnError } from "./proc.ts";

const REQUIREMENT = /^(?:os:(?:darwin|linux)|tool:[a-zA-Z0-9_][a-zA-Z0-9_.+-]*)$/;
const SAMPLE_TIMEOUT = "5 seconds";

type RequirementResult = { requirement: string; matches: boolean | undefined };

type Candidate = {
  machine: string;
  connected: boolean;
  os: string | undefined;
  online: number | undefined;
  load: number | undefined;
  loadPerCpu: number | undefined;
  live: number | undefined;
  budget: number;
  requirements: readonly RequirementResult[];
  reasons: readonly string[];
  notes: readonly string[];
};

type Placement = { candidates: readonly Candidate[]; chosen: Candidate | undefined };

const probeScript = (local: boolean, tools: readonly string[]): string =>
  [
    "export LC_ALL=C",
    ...(local ? [] : ['printf "os=%s\\n" "$(uname -s)"']),
    'printf "online=%s\\n" "$(getconf _NPROCESSORS_ONLN)"',
    'printf "load=%s\\n" "$(uptime)"',
    ...tools.map(
      (tool) =>
        `if command -v '${tool}' >/dev/null 2>&1; then printf 'tool:${tool}=yes\\n'; else printf 'tool:${tool}=no\\n'; fi`,
    ),
  ].join("\n");

const readProbe = Effect.fn("placement.readProbe")(function* (
  machine: string,
  local: boolean,
  tools: readonly string[],
) {
  const script = probeScript(local, tools);
  const proc = yield* Proc;
  const run: Effect.Effect<string | undefined, hc.HerdrError | SpawnError, Proc> = local
    ? proc
        .run(["/bin/sh", "-c", script], { timeoutMs: 4_000 })
        .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : undefined)))
    : hc.execOn(machine, script, 4);
  const sampled = yield* run.pipe(
    Effect.catch(() => Effect.succeed(undefined)),
    Effect.timeoutOption(SAMPLE_TIMEOUT),
  );
  const output = Option.getOrUndefined(sampled);
  if (output === undefined) return undefined;

  const fields = new Map(
    output.split("\n").map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)] as const;
    }),
  );
  const os = local ? yield* Platform : fields.get("os")?.trim().toLowerCase() || undefined;
  const cpu = Number(fields.get("online"));
  const load = Number(fields.get("load")?.match(/load averages?:\s*(\d+(?:\.\d+)?)/)?.[1]);
  return {
    os,
    online: Number.isSafeInteger(cpu) && cpu > 0 ? cpu : undefined,
    load: Number.isFinite(load) ? load : undefined,
    tools: new Map(
      tools.map((tool) => {
        const answer = fields.get(`tool:${tool}`);
        return [tool, answer === "yes" ? true : answer === "no" ? false : undefined];
      }),
    ),
  };
});

const occupancy = ({ live, budget }: Candidate): number | undefined =>
  live === undefined || budget === 0 ? undefined : live / budget;

const rank = (a: Candidate, b: Candidate): number =>
  (occupancy(a) ?? Infinity) - (occupancy(b) ?? Infinity) ||
  (a.loadPerCpu ?? Infinity) - (b.loadPerCpu ?? Infinity) ||
  a.machine.localeCompare(b.machine, "en");

/** Sample only policy-enabled machines, then rank the eligible ones by occupancy and load. */
export const inspectPlacement = Effect.fn("inspectPlacement")(function* (
  config: Config,
  domain: string,
  core: string,
  requested: readonly string[],
) {
  const invalid = requested.find((value) => !REQUIREMENT.test(value));
  if (invalid !== undefined)
    return yield* new Refused({
      message: `invalid --require ${JSON.stringify(invalid)}: use os:darwin, os:linux, or tool:<executable name>`,
    });
  const requirements = [...new Set(requested)];
  const tools = requirements
    .filter((value) => value.startsWith("tool:"))
    .map((value) => value.slice(5));
  const { selection } = yield* resolveEffectiveHarnessPolicy(config, domain);
  const [listing, known] = yield* Effect.all([hc.listing(), hc.machineList()], {
    concurrency: "unbounded",
  });
  const enabled =
    selection.machines.enabled === "any"
      ? [core, ...known.map(({ name }) => name)]
      : selection.machines.enabled;
  const machines = [
    ...new Set(enabled.map((machine) => canonicalMachine(machine, core))),
  ].toSorted();
  const candidates = yield* Effect.forEach(
    machines,
    (machine) =>
      Effect.gen(function* () {
        const local = machine === core;
        const connected =
          local ||
          listing.machines.some((peer) => peer.name === machine && peer.state === "connected");
        const [probe, count] = yield* Effect.all(
          [
            connected ? readProbe(machine, local, tools) : Effect.succeed(undefined),
            connected
              ? liveDelegateCount(machine, listing, core).pipe(
                  Effect.catch(() => Effect.succeed(undefined)),
                  Effect.timeoutOption(SAMPLE_TIMEOUT),
                  Effect.map(Option.getOrUndefined),
                )
              : Effect.succeed(undefined),
          ],
          { concurrency: "unbounded" },
        );
        const { budget, warning } = yield* machineDelegateBudget(config, machine, core, true, {
          online: probe?.online,
        });
        const results = requirements.map((requirement): RequirementResult => ({
          requirement,
          matches: requirement.startsWith("tool:")
            ? probe?.tools.get(requirement.slice(5))
            : probe?.os === undefined
              ? undefined
              : probe.os === requirement.slice(3),
        }));
        const reasons: string[] = [];
        if (!connected) reasons.push("not connected");
        else if (count === undefined) reasons.push("live delegate count unknown");
        else if (count >= budget) reasons.push("at delegate budget");
        for (const { requirement, matches } of results) {
          if (matches !== true)
            reasons.push(`${requirement} ${matches === undefined ? "unknown" : "not met"}`);
        }
        return {
          machine,
          connected,
          os: probe?.os,
          online: probe?.online,
          load: probe?.load,
          loadPerCpu:
            probe?.load === undefined || probe.online === undefined
              ? undefined
              : probe.load / probe.online,
          live: count,
          budget,
          requirements: results,
          reasons,
          notes: [
            ...(connected && probe === undefined ? ["probe failed or timed out"] : []),
            ...(warning === undefined ? [] : [warning]),
          ],
        } satisfies Candidate;
      }),
    { concurrency: "unbounded" },
  );
  const [chosen] = candidates.filter(({ reasons }) => reasons.length === 0).toSorted(rank);
  return { candidates, chosen } satisfies Placement;
});

const UNKNOWN = "unknown";
const decimal = (value: number | undefined): string => value?.toFixed(4) ?? UNKNOWN;
const score = (candidate: Candidate): string =>
  `${decimal(occupancy(candidate))}, ${decimal(candidate.loadPerCpu)}, ${candidate.machine}`;

export const placementChoice = ({ chosen }: Placement): string =>
  chosen === undefined
    ? "Chosen: none"
    : `Chosen: ${chosen.machine} (${chosen.live}/${chosen.budget} live delegates/budget; ${decimal(chosen.loadPerCpu)} load/CPU; lowest eligible score${chosen.requirements.length > 0 ? "; all requirements met" : ""})`;

export const placementLines = (domain: string, placement: Placement): readonly string[] => [
  `Placement for ${domain} (score: delegates/budget, load/CPU, machine; lower is better)`,
  "Machine | Connected | OS | Online CPUs | 1m load | Load/CPU | Live | Budget | Requirements | Eligible | Score | Notes",
  ...placement.candidates.map((candidate) =>
    [
      candidate.machine,
      candidate.connected ? "yes" : "no",
      candidate.os ?? UNKNOWN,
      candidate.online ?? UNKNOWN,
      candidate.load ?? UNKNOWN,
      decimal(candidate.loadPerCpu),
      candidate.live ?? UNKNOWN,
      candidate.budget,
      candidate.requirements
        .map(
          ({ requirement, matches }) =>
            `${requirement}=${matches === undefined ? UNKNOWN : matches ? "yes" : "no"}`,
        )
        .join(", ") || "none",
      candidate.reasons.length === 0 ? "yes" : `no: ${candidate.reasons.join("; ")}`,
      score(candidate),
      candidate.notes.join("; ") || "none",
    ].join(" | "),
  ),
  placementChoice(placement),
];
