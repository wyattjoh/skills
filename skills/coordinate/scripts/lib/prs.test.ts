import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { forEachRepo } from "./prs.ts";

describe("forEachRepo", () => {
  it("runs repository work concurrently with a fixed bound", async () => {
    let active = 0;
    let peak = 0;
    const results = await Effect.runPromise(
      forEachRepo(["a", "b", "c", "d", "e", "f", "g"], (repo) =>
        Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              active += 1;
              peak = Math.max(peak, active);
              setTimeout(() => {
                active -= 1;
                resolve(repo);
              }, 5);
            }),
        ),
      ),
    );
    expect(results).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(peak).toBe(4);
  });
});
