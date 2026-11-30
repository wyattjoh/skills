import { describe, expect, it } from "bun:test";
import { createReadStream, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { failureOf, tempDir } from "./fixture.ts";
import { fakeProc } from "./proc.ts";
import { artifactWriter, copyBackSettled, scratchTarCommand } from "./remote-fetch.ts";

describe("scratchTarCommand", () => {
  it("writes a tar without macOS extended attributes for cross-platform extraction", () => {
    expect(scratchTarCommand).toBe('COPYFILE_DISABLE=1 tar --no-xattrs -czf "$artifact" .scratch');
  });
});

describe("artifactWriter", () => {
  it("streams an aggregate artifact larger than 64 MiB to disk and verifies its hash", async () => {
    const state = tempDir();
    try {
      const path = join(state, "artifact");
      const chunk = Buffer.alloc(1024 * 1024, 42);
      const encoded = chunk.toString("base64");
      const expected = createHash("sha256");
      for (let index = 0; index < 65; index += 1) expected.update(chunk);
      const digest = expected.digest("hex");
      const streamWriter = await artifactWriter(path, digest);
      for (let index = 0; index < 65; index += 1) await streamWriter.write(encoded);
      expect(await streamWriter.finish()).toBe(path);

      const actual = createHash("sha256");
      for await (const part of createReadStream(path)) actual.update(part);
      expect(actual.digest("hex")).toBe(digest);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("copyBackSettled", () => {
  it("refuses a terminal address that names no other machine, calling nothing", async () => {
    const state = tempDir();
    try {
      const config = await Effect.runPromise(
        resolveConfig({ state_dir: state, backlog_dir: join(state, "backlogs") }, "/c"),
      );
      const fake = fakeProc(() => ({ exitCode: 1, stdout: "", stderr: "unexpected" }));
      const failure = await failureOf(
        copyBackSettled(config, "app", {
          address: "t5",
          name: "fix-a",
          cwd: "/w/fix-a",
          parent: undefined,
          live: true,
          turn: 1,
          statusMs: undefined,
          status: "idle",
          app: "claude",
          labels: {},
          argv: [],
          pid: undefined,
        }),
        fake.layer,
      );
      expect(failure).toEqual(
        expect.objectContaining({
          _tag: "Refused",
          message: "t5 runs on this machine; there is no remote .scratch to copy back",
        }),
      );
      expect(fake.calls).toEqual([]);
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});
