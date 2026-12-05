/** Environment settings, read through Effect Config so tests can supply their own provider. */
import { Config, Effect, Option } from "effect";
import { homedir } from "node:os";
import { join } from "node:path";

/** An optional variable; an empty value counts as unset. */
const optional = (name: string) =>
  Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined));

/** The user's home directory: `HOME`, else the operating system's answer. */
export const homeDirectory = Effect.gen(function* () {
  return (yield* optional("HOME")) ?? homedir();
});

/** The index database: `CLAUDE_SESSIONS_DB`, else ~/.cache/claude-sessions/index.db. */
export const dbPath = Effect.gen(function* () {
  const override = yield* optional("CLAUDE_SESSIONS_DB");
  return override ?? join(yield* homeDirectory, ".cache", "claude-sessions", "index.db");
});

/** The default conversation corpus root, ~/.claude/projects. */
export const corpusRoot = Effect.map(homeDirectory, (home) => join(home, ".claude", "projects"));

/** The default plans directory, ~/.claude/plans. */
export const plansRoot = Effect.map(homeDirectory, (home) => join(home, ".claude", "plans"));

/** The TypeSafe API key, `TYPESAFE_API_KEY`. */
export const typesafeApiKey = Effect.gen(function* () {
  return yield* optional("TYPESAFE_API_KEY");
});

/** The TypeSafe model override, `TYPESAFE_DEFAULT_MODEL`. */
export const typesafeDefaultModel = Effect.gen(function* () {
  return yield* optional("TYPESAFE_DEFAULT_MODEL");
});
