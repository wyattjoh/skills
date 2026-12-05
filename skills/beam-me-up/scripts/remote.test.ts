import { describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { makeLocalShell, shellQuote } from "./remote.ts";

describe("shellQuote", () => {
  it("wraps a word in single quotes and escapes embedded ones", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it.live("delivers awkward arguments to a script byte-for-byte", () =>
    Effect.gen(function* () {
      const args = ["plain", "with space", "it's", "$HOME", "`date`", "a\nb", "", "wyattjoh+x"];
      const shell = yield* makeLocalShell(undefined);
      const result = yield* shell.run(`printf '%s\\0' "$@"`, args);
      expect(result.exitCode).toBe(0);
      expect(new TextDecoder().decode(result.stdout).split("\0").slice(0, -1)).toEqual(args);
    }).pipe(Effect.provide(BunServices.layer)),
  );
});
