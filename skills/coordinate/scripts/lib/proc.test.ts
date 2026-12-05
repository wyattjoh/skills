import { afterAll, expect, it } from "@effect/vitest";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { tempDir } from "./fixture.ts";
import { realProc } from "./proc.ts";

const dir = tempDir("coordinate-proc-hc-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Two programs that print who they are: one named hc on a PATH, one at an absolute path.
const program = (path: string, name: string) => {
  writeFileSync(path, `#!/bin/sh\nprintf '%s %s' '${name}' "$*"\n`);
  chmodSync(path, 0o755);
};
const onPath = join(dir, "bin");
mkdirSync(onPath, { recursive: true });
program(join(onPath, "hc"), "path-hc");
const baked = join(dir, "baked-hc");
program(baked, "baked-hc");

const stdout = (env: Record<string, string>) =>
  Effect.map(realProc(process.env).run(["hc", "server", "status"], { env }), (ran) => ran.stdout);

it.effect("runs hc from PATH when COORDINATE_HC is unset", () =>
  Effect.gen(function* () {
    expect(yield* stdout({ PATH: `${onPath}:/usr/bin:/bin` })).toBe("path-hc server status");
  }),
);

it.effect("runs the hc COORDINATE_HC names, with the same arguments", () =>
  Effect.gen(function* () {
    expect(yield* stdout({ PATH: `${onPath}:/usr/bin:/bin`, COORDINATE_HC: baked })).toBe(
      "baked-hc server status",
    );
  }),
);

it.effect("leaves other programs alone when COORDINATE_HC is set", () =>
  Effect.gen(function* () {
    const ran = yield* realProc(process.env).run(["sh", "-c", "printf ok"], {
      env: { PATH: "/usr/bin:/bin", COORDINATE_HC: baked },
    });
    expect(ran.stdout).toBe("ok");
  }),
);

it.effect("marks a program killed at its timeout as timed out", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      realProc(process.env).run(["sleep", "5"], { timeoutMs: 100, env: { PATH: "/usr/bin:/bin" } }),
    );
    expect({ message: error.message, timedOut: error.timedOut }).toEqual({
      message: "sleep timed out after 0.1s",
      timedOut: true,
    });
  }),
);

it.effect("leaves a program that cannot start unmarked", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      realProc(process.env).run(["coordinate-no-such-program"], { env: { PATH: dir } }),
    );
    expect(error.timedOut).toBe(undefined);
  }),
);
