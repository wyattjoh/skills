import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { spawnSync } from "node:child_process";
import { createReadStream, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tempDir } from "./fixture.ts";
import { shellWord } from "./git-env.ts";
import { artifactSplitCommand, artifactWriter } from "./remote-fetch.ts";

describe("remote artifact commands", () => {
  it("splits artifacts into 80,000-line chunks for bounded reads", () => {
    const state = tempDir();
    try {
      const input = Array.from({ length: 80_001 }, (_, index) => String(index)).join("\n");
      writeFileSync(join(state, "artifact.b64"), `${input}\n`);
      const script = `tmp=${shellWord(state)}\n${artifactSplitCommand}`;
      const result = spawnSync("/bin/sh", ["-c", script], {
        env: process.env,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      const chunks = readdirSync(state)
        .filter((name) => name.startsWith("chunk-"))
        .toSorted();
      expect(chunks.length).toBe(2);
      const first = readFileSync(join(state, chunks[0] ?? ""), "utf8")
        .split("\n")
        .filter(Boolean);
      const second = readFileSync(join(state, chunks[1] ?? ""), "utf8")
        .split("\n")
        .filter(Boolean);
      expect(first.length).toBe(80_000);
      expect(first[0]).toBe("0");
      expect(first.at(-1)).toBe("79999");
      expect(second).toEqual(["80000"]);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("artifactWriter", () => {
  it.effect("streams an aggregate artifact larger than 64 MiB to disk and verifies its hash", () =>
    Effect.gen(function* () {
      const state = tempDir();
      yield* Effect.gen(function* () {
        const path = join(state, "artifact");
        const chunk = Buffer.alloc(1024 * 1024, 42);
        const encoded = chunk.toString("base64");
        const expected = createHash("sha256");
        for (let index = 0; index < 65; index += 1) expected.update(chunk);
        const digest = expected.digest("hex");
        const streamWriter = yield* Effect.promise(() => artifactWriter(path, digest));
        for (let index = 0; index < 65; index += 1)
          yield* Effect.promise(() => streamWriter.write(encoded));
        expect(streamWriter.finish()).toBe(path);

        const actual = yield* Effect.promise(async () => {
          const hash = createHash("sha256");
          for await (const part of createReadStream(path)) hash.update(part);
          return hash.digest("hex");
        });
        expect(actual).toBe(digest);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(state, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );
});
