import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, it } from "@effect/vitest";
import { Effect } from "effect";
import { withProcessEnv } from "./fixture.ts";
import { Proc } from "./proc.ts";
import {
  parsePiModelIds,
  readHarnessModelCatalog,
  renderHarnessModelCatalog,
} from "./harness-models.ts";

const PI_MODELS = `Provider Model Context Input Output Reasoning
openai gpt-5 272000 $1.25 $10 yes
anthropic claude-sonnet-4 200000 $3 $15 yes
openai gpt-5 272000 $1.25 $10 yes`;
const MODEL_STDOUT = `\0COORDINATE_PI_ENV\0/test/pi-home\0COORDINATE_PI_MODELS\0${PI_MODELS}`;

const withFakeEnvironment = <A, E>(
  bin: string,
  run: () => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = {
        SHELL: process.env.SHELL,
        PATH: process.env.PATH,
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      };
      process.env.SHELL = join(bin, "sh");
      process.env.PATH = bin;
      process.env.PI_CODING_AGENT_DIR = "/inherited/pi-home";
      return previous;
    }),
    run,
    (previous) =>
      Effect.sync(() => {
        for (const key of Object.keys(previous) as (keyof typeof previous)[]) {
          const value = previous[key];
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }),
  );

const createFixture = (): { root: string; bin: string; cwd: string } => {
  const root = mkdtempSync(join(tmpdir(), "coordinate-models-"));
  const bin = join(root, "bin");
  const cwd = join(root, "calling-directory");
  mkdirSync(bin);
  mkdirSync(cwd);
  writeExecutable(
    join(bin, "sh"),
    '#!/bin/sh\n[ "$1" = "-lic" ] || exit 97\nshift\ncommand=$1\nshift\nexec /bin/sh -c "$command" "$@"\n',
  );
  writeExecutable(
    join(bin, "pi"),
    '#!/bin/sh\n[ "$1" = "--list-models" ] || exit 98\nprintf "Provider Model\\n"\ncase "${PI_CODING_AGENT_DIR-}" in\n  /envrc/pi-home) printf "openai gpt-5\\n" ;;\n  /inherited/pi-home) printf "google gemini-2\\n" ;;\n  *) printf "anthropic claude-3\\n" ;;\nesac\n',
  );
  writeExecutable(
    join(bin, "direnv"),
    '#!/bin/sh\n[ "$1" = "exec" ] && [ "$2" = "." ] || exit 99\nshift 2\nIFS= read -r envrc < .envrc || exit 100\ncase "$envrc" in\n  blocked) printf "direnv: error .envrc is blocked by policy\\n" >&2; exit 1 ;;\n  PI_CODING_AGENT_DIR=*) PI_CODING_AGENT_DIR=${envrc#PI_CODING_AGENT_DIR=}; export PI_CODING_AGENT_DIR ;;\n  *) exit 101 ;;\nesac\nexec "$@"\n',
  );
  return { root, bin, cwd };
};

const writeExecutable = (path: string, contents: string): void => {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
};

const runRealCatalog = (cwd: string) =>
  withProcessEnv(readHarnessModelCatalog(cwd).pipe(Effect.provide(Proc.layer)));

test("parses unique provider/model IDs from Pi's model table", () => {
  expect(parsePiModelIds(PI_MODELS)).toEqual(["openai/gpt-5", "anthropic/claude-sonnet-4"]);
  expect(parsePiModelIds("no model table")).toEqual([]);
});

it.effect("reads Pi models through the login shell and provides Claude aliases", () =>
  Effect.gen(function* () {
    let call:
      | { argv: readonly string[]; cwd: string | undefined; timeoutMs: number | undefined }
      | undefined;
    const proc: Proc["Service"] = {
      run: (argv, options) => {
        call = { argv, cwd: options?.cwd, timeoutMs: options?.timeoutMs };
        return Effect.succeed({ exitCode: 0, stdout: MODEL_STDOUT, stderr: "" });
      },
    };
    const directory = "/tmp/coordinate-model-cwd";
    const catalog = yield* readHarnessModelCatalog(directory).pipe(
      Effect.provideService(Proc, proc),
    );
    expect(call?.argv.slice(-3)).toEqual([
      "/bin/sh",
      "-c",
      'printf "\\000COORDINATE_PI_ENV\\000%s\\000COORDINATE_PI_MODELS\\000" "${PI_CODING_AGENT_DIR-}"; exec pi --list-models',
    ]);
    expect(call?.cwd).toBe(resolve(directory));
    expect(call?.timeoutMs).toBe(15_000);
    expect(catalog).toEqual({
      schemaVersion: 1,
      cwd: resolve(directory),
      effectivePiCodingAgentDir: "/test/pi-home",
      harnesses: {
        pi: {
          models: ["openai/gpt-5", "anthropic/claude-sonnet-4"],
          allowCustom: false,
          error: null,
        },
        claude: {
          models: ["opus", "sonnet", "haiku", "fable"],
          allowCustom: true,
          error: null,
        },
      },
    });
    expect(renderHarnessModelCatalog(catalog, false)).toEqual([
      "pi: openai/gpt-5, anthropic/claude-sonnet-4",
      "claude: opus, sonnet, haiku, fable (custom model IDs allowed)",
    ]);
    expect(JSON.parse(renderHarnessModelCatalog(catalog, true)[0])).toEqual(catalog);
  }),
);

it.effect("loads PI_CODING_AGENT_DIR from the calling directory's .envrc", () =>
  Effect.gen(function* () {
    const fixture = createFixture();
    yield* Effect.gen(function* () {
      writeFileSync(join(fixture.cwd, ".envrc"), "PI_CODING_AGENT_DIR=/envrc/pi-home\n");
      const catalog = yield* withFakeEnvironment(fixture.bin, () => runRealCatalog(fixture.cwd));
      expect(catalog.cwd).toBe(fixture.cwd);
      expect(catalog.effectivePiCodingAgentDir).toBe("/envrc/pi-home");
      expect(catalog.harnesses.pi.models).toEqual(["openai/gpt-5"]);
      expect(catalog.harnesses.pi.error).toBeNull();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          rmSync(fixture.root, { recursive: true, force: true });
        }),
      ),
    );
  }),
);

it.effect("uses the inherited PI_CODING_AGENT_DIR when direnv is unavailable", () =>
  Effect.gen(function* () {
    const fixture = createFixture();
    yield* Effect.gen(function* () {
      const binWithoutDirenv = join(fixture.root, "bin-without-direnv");
      mkdirSync(binWithoutDirenv);
      for (const name of ["sh", "pi"])
        writeFileSync(
          join(binWithoutDirenv, name),
          yield* Effect.promise(() => Bun.file(join(fixture.bin, name)).text()),
        );
      for (const name of ["sh", "pi"]) chmodSync(join(binWithoutDirenv, name), 0o755);
      const catalog = yield* withFakeEnvironment(binWithoutDirenv, () =>
        runRealCatalog(fixture.cwd),
      );
      expect(catalog.cwd).toBe(fixture.cwd);
      expect(catalog.effectivePiCodingAgentDir).toBe("/inherited/pi-home");
      expect(catalog.harnesses.pi.models).toEqual(["google/gemini-2"]);
      expect(catalog.harnesses.pi.error).toBeNull();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          rmSync(fixture.root, { recursive: true, force: true });
        }),
      ),
    );
  }),
);

it.effect("reports direnv's blocked .envrc message without falling back", () =>
  Effect.gen(function* () {
    const fixture = createFixture();
    yield* Effect.gen(function* () {
      writeFileSync(join(fixture.cwd, ".envrc"), "blocked\n");
      const catalog = yield* withFakeEnvironment(fixture.bin, () => runRealCatalog(fixture.cwd));
      expect(catalog.cwd).toBe(fixture.cwd);
      expect(catalog.effectivePiCodingAgentDir).toBeNull();
      expect(catalog.harnesses.pi).toEqual({
        models: [],
        allowCustom: false,
        error: "direnv: error .envrc is blocked by policy",
      });
      expect(catalog.harnesses.claude.models).toEqual(["opus", "sonnet", "haiku", "fable"]);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          rmSync(fixture.root, { recursive: true, force: true });
        }),
      ),
    );
  }),
);

it.effect("keeps the Claude catalog usable when Pi model discovery fails", () =>
  Effect.gen(function* () {
    const proc: Proc["Service"] = {
      run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "pi is not installed" }),
    };
    const catalog = yield* readHarnessModelCatalog().pipe(Effect.provideService(Proc, proc));
    expect(catalog.harnesses.pi).toEqual({
      models: [],
      allowCustom: false,
      error: "pi is not installed",
    });
    expect(catalog.harnesses.claude.models).toEqual(["opus", "sonnet", "haiku", "fable"]);
    expect(renderHarnessModelCatalog(catalog, false)).toEqual([
      "pi: unavailable",
      "  pi is not installed",
      "claude: opus, sonnet, haiku, fable (custom model IDs allowed)",
    ]);
  }),
);
