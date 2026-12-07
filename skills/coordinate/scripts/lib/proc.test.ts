import { afterAll, expect, it } from "@effect/vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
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

const treeScript = `
trap '' TERM
echo $$ > "$1/parent"
sh -c 'trap "" TERM; echo $$ > "$1/child"; while :; do echo x >> "$1/writes"; sleep 0.05; done' sh "$1" &
wait
`;

const waitForTree = async (path: string) => {
  const deadline = Date.now() + 3000;
  while (!existsSync(join(path, "writes"))) {
    if (Date.now() >= deadline) throw new Error("process tree did not start");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const assertStopped = async (path: string) => {
  const written = readFileSync(join(path, "writes"), "utf8");
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(readFileSync(join(path, "writes"), "utf8")).toBe(written);
  for (const name of ["parent", "child"]) {
    const pid = readFileSync(join(path, name), "utf8").trim();
    const ps = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", pid], { env: process.env });
    const state = ps.stdout.toString().trim();
    // An adopted zombie is already dead, but only its new parent can reap it.
    expect(state === "" || state.startsWith("Z")).toBe(true);
  }
};

it.live.skipIf(process.platform === "win32")("kills a TERM-resistant process tree on timeout", () =>
  Effect.gen(function* () {
    const path = join(dir, "timeout-tree");
    mkdirSync(path);
    const fiber = yield* realProc(process.env)
      .run(["sh", "-c", treeScript, "sh", path], {
        timeoutMs: 1500,
        env: { PATH: "/usr/bin:/bin" },
      })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => waitForTree(path));
    const error = yield* Fiber.join(fiber);
    expect(error.timedOut).toBe(true);
    yield* Effect.promise(() => assertStopped(path));
  }),
);

it.live.skipIf(process.platform === "win32")("waits for process-tree cleanup on interruption", () =>
  Effect.gen(function* () {
    const path = join(dir, "interrupt-tree");
    mkdirSync(path);
    const fiber = yield* realProc(process.env)
      .run(["sh", "-c", treeScript, "sh", path], {
        timeoutMs: 30_000,
        env: { PATH: "/usr/bin:/bin" },
      })
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => waitForTree(path));
    yield* Fiber.interrupt(fiber);
    yield* Effect.promise(() => assertStopped(path));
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
