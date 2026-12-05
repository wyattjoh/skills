import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Console, Effect, Layer } from "effect";
import {
  BootstrapFailure,
  BootstrapIo,
  bootstrapCiCli,
  CONFIG,
  type BootstrapConfig,
  type RunCommand,
} from "./bootstrap-ci.ts";

const key = "GLOBAL_KEY_NOT_REAL_FIXTURE";
const accountId = "a".repeat(32);

const config: BootstrapConfig = {
  tokenPrefix: "fixture-ci",
  forge: { kind: "github", host: "github.com", repo: "owner/fixture" },
  accountGroups: ["Account Settings Read", "Workers Scripts Write"],
};

interface Scenario {
  /** Secret names `gh secret list` reports. */
  readonly secrets?: readonly string[];
  /** Answers to prompts, in order. */
  readonly answers?: readonly string[];
}

/** A BootstrapIo whose gh lists the given secrets, whose network is down, and whose prompts are scripted. */
const fakeIo = (scenario: Scenario = {}) => {
  const commands: string[] = [];
  const prompts: string[] = [];
  const answers = [...(scenario.answers ?? [])];
  const run: RunCommand = (command, args) => {
    commands.push([command, ...args].join(" "));
    if (args[1] === "list")
      return {
        exitCode: 0,
        stdout: JSON.stringify((scenario.secrets ?? []).map((name) => ({ name }))),
      };
    return { exitCode: 0, stdout: "" };
  };
  const layer = Layer.succeed(BootstrapIo, {
    fetch: Object.assign(
      async () => {
        throw new Error(key);
      },
      { preconnect: () => {} },
    ) as typeof fetch,
    run,
    question: async (label, hidden) => {
      prompts.push(`${label}${hidden ? " (hidden)" : ""}`);
      const answer = answers.shift();
      if (answer === undefined) throw new BootstrapFailure("no scripted answer");
      return answer;
    },
    now: () => new Date("2026-10-02T00:00:00Z"),
  });
  return { commands, prompts, layer };
};

/** Runs the CLI in-process with an explicit env and a captured Console. */
const cli = (
  argv: readonly string[],
  io: ReturnType<typeof fakeIo>,
  env: Record<string, string> = {},
  target: BootstrapConfig = config,
) =>
  Effect.suspend(() => {
    const output = { stdout: "", stderr: "" };
    const console: Console.Console = Object.assign(Object.create(globalThis.console), {
      log: (line: string) => {
        output.stdout += `${line}\n`;
      },
      error: (line: string) => {
        output.stderr += `${line}\n`;
      },
    });
    return bootstrapCiCli(argv, target).pipe(
      Effect.as(0),
      Effect.catchTag("CliExit", (exit) => Effect.succeed(exit.code)),
      Effect.map((code) => ({ code, ...output })),
      Effect.provide(io.layer),
      Effect.provideService(Console.Console, console),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
      ),
    );
  });

const BOTH = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];

describe("bootstrap:ci CLI", () => {
  it.effect("prints help naming the configured target and grants", () =>
    Effect.gen(function* () {
      const io = fakeIo();
      const result = yield* cli(["--help"], io, {}, CONFIG);
      expect(result).toEqual({
        code: 0,
        stdout: `Usage: bun run bootstrap:ci [--rotate] [--days 1..365] [--yes]

Mints a Cloudflare CI token and installs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN into
github.com/owner/example. Nothing else is changed.

Without --rotate, existing secrets are left unchanged. --rotate mints a
replacement with the current scopes; old tokens are NOT revoked.
Account grants: Account Settings Read, Workers Scripts Write, Workers Tail Read, Secrets Store Write.

Needs an authenticated gh CLI. Missing CLOUDFLARE_EMAIL,
CLOUDFLARE_API_KEY (Global API key, hidden), and CLOUDFLARE_ACCOUNT_ID are prompted.
Credentials stay in memory. --days sets the lifetime (default 90). --yes approves
minting non-interactively for fully supplied, reviewed credentials.
`,
        stderr: "",
      });
      expect(io.commands).toEqual([]);
    }),
  );

  it.effect.each(["0", "366", "90.5", "not-a-number"])("rejects a lifetime of %s", (days) =>
    Effect.gen(function* () {
      const io = fakeIo({ secrets: BOTH });
      const result = yield* cli(["--days", days], io);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: "Token lifetime must be between 1 and 365 days.\n",
      });
      expect(io.commands).toEqual([]);
    }),
  );

  it.effect("rejects unknown arguments without echoing them", () =>
    Effect.gen(function* () {
      const result = yield* cli([`--unknown=${key}`], fakeIo());
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: "Invalid bootstrap:ci arguments; use --help. Argument values withheld.\n",
      });
    }),
  );

  it.effect("leaves configured secrets alone without collecting credentials", () =>
    Effect.gen(function* () {
      const io = fakeIo({ secrets: BOTH });
      const result = yield* cli([], io);
      expect(result).toEqual({
        code: 0,
        stdout:
          "Cloudflare CI secrets already exist; unchanged. Their values and scopes were not verified. Use --rotate to install current scopes.\n",
        stderr: "",
      });
      expect(io.commands).toEqual([
        "gh auth status --hostname github.com",
        "gh secret list --repo github.com/owner/fixture --app actions --json name",
      ]);
      expect(io.prompts).toEqual([]);
    }),
  );

  it.effect("prompts only for credentials the environment leaves empty or unset", () =>
    Effect.gen(function* () {
      const io = fakeIo({ answers: [key] });
      const result = yield* cli(["--rotate"], io, {
        CLOUDFLARE_EMAIL: " operator@example.com ",
        CLOUDFLARE_API_KEY: "",
        CLOUDFLARE_ACCOUNT_ID: accountId,
      });
      expect(io.prompts).toEqual(["Global API key (hidden):  (hidden)"]);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr:
          "Cloudflare request failed or timed out; details withheld. No alternate credential used.\n",
      });
    }),
  );

  it.effect("stops when a prompt is cancelled", () =>
    Effect.gen(function* () {
      const result = yield* cli(["--rotate"], fakeIo());
      expect(result).toEqual({ code: 1, stdout: "", stderr: "no scripted answer\n" });
    }),
  );
});
