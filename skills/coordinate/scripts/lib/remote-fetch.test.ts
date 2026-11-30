import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createReadStream, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { failureOf, tempDir } from "./fixture.ts";
import { fakeProc } from "./proc.ts";
import { shellWord } from "./git-env.ts";
import {
  artifactSplitCommand,
  artifactWriter,
  copyBackSettled,
  copyScratch,
  scratchTarCommand,
} from "./remote-fetch.ts";

describe("remote artifact commands", () => {
  it("writes a tar without macOS extended attributes for cross-platform extraction", () => {
    expect(scratchTarCommand).toBe('COPYFILE_DISABLE=1 tar --no-xattrs -czf "$artifact" .scratch');
  });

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

describe("copyScratch", () => {
  it("treats a missing remote .scratch as nothing to copy", async () => {
    const repo = tempDir();
    try {
      const fake = fakeProc((argv) =>
        argv[1] === "exec"
          ? { exitCode: 0, stdout: "tmp /tmp/remote\nempty\n", stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" },
      );
      const lines = await Effect.runPromise(
        copyScratch(repo, { name: "fix-a", machine: "strix", worktree: "/w/fix-a" }).pipe(
          Effect.provide(fake.layer),
        ),
      );
      expect(lines).toEqual(["no .scratch copied: /w/fix-a on strix has none"]);
      expect(fake.calls.length).toBe(2);
      expect(fake.calls[0]?.argv.at(-1)).toContain("if [ -d .scratch ]; then");
      expect(fake.calls[0]?.argv.at(-1)).toContain("else echo empty; fi");
    } finally {
      rmSync(repo, { recursive: true, force: true });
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
