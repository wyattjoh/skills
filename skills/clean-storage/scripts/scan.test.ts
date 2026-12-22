import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { runCli } from "./cli-testing.ts";
import { ScanHost, ScanHostError } from "./scan.ts";
import { scanCli } from "./scan.ts";

const HOME = "/home/u";
const CODE = `${HOME}/Code`;
const DF = "Filesystem Size Used Avail Capacity Mounted\n/dev/disk1 500Gi 400Gi 42Gi 90% /\n";

interface Machine {
  /** Every directory, absolute. Parents are implied. */
  readonly dirs: readonly string[];
  readonly files?: readonly string[];
  /** du sizes in KB; anything unlisted is 0. */
  readonly sizes?: Record<string, number>;
  readonly platform?: string;
  /** Git work trees, by root, and the paths each one ignores. */
  readonly repos?: Record<string, readonly string[]>;
  readonly builds?: readonly string[];
  readonly cargoExit?: number;
}

const missing = (path: string) => new ScanHostError({ cause: `ENOENT: ${path}` });
const ok = (stdout: string) => ({ stdout, exitCode: 0 });

/** A ScanHost over an in-memory machine that records what it runs and removes. */
const fakeHost = (machine: Machine) => {
  const dirs = new Set<string>();
  for (const dir of machine.dirs) {
    for (let path = dir; path !== "/"; path = dirname(path)) dirs.add(path);
  }
  const files = new Set(machine.files ?? []);
  const effects: string[] = [];
  const repoOf = (path: string) =>
    Object.keys(machine.repos ?? {}).find((root) => path === root || path.startsWith(`${root}/`));
  const layer = Layer.succeed(ScanHost, {
    home: HOME,
    platform: machine.platform ?? "darwin",
    readDir: (path) =>
      dirs.has(path)
        ? Effect.succeed(
            [...dirs, ...files]
              .filter((child) => dirname(child) === path && child !== path)
              .map((child) => ({
                name: child.slice(path.length + 1),
                isDirectory: dirs.has(child),
                isSymbolicLink: false,
              })),
          )
        : Effect.fail(missing(path)),
    stat: (path) =>
      dirs.has(path)
        ? Effect.succeed("dir" as const)
        : files.has(path)
          ? Effect.succeed("other" as const)
          : Effect.fail(missing(path)),
    run: (argv, options) =>
      Effect.sync(() => {
        const [command, ...args] = argv;
        if (command === "du") return ok(`${machine.sizes?.[args[1]] ?? 0}\t${args[1]}\n`);
        if (command === "df") return ok(DF);
        if (command === "pgrep") return ok((machine.builds ?? []).map((b) => `${b}\n`).join(""));
        effects.push(`${argv.join(" ")} (in ${options.cwd})`);
        if (command === "cargo") return { stdout: "", exitCode: machine.cargoExit ?? 0 };
        const root = repoOf(options.cwd ?? "");
        if (args[0] === "rev-parse") return root ? ok(`${root}\n`) : { stdout: "", exitCode: 128 };
        const ignored = root !== undefined && (machine.repos?.[root] ?? []).includes(args[2]);
        return { stdout: "", exitCode: ignored ? 0 : 1 };
      }),
    remove: (path) => Effect.sync(() => void effects.push(`remove ${path}`)),
  });
  return { effects, layer };
};

const scan = (argv: readonly string[], machine: Machine) => {
  const host = fakeHost(machine);
  return runCli(scanCli(argv)).pipe(
    Effect.provide(host.layer),
    Effect.map((result) => ({ ...result, effects: host.effects })),
  );
};

/** A JavaScript project, a stray target with no Cargo.toml, and a project too small to list. */
const projects: Machine = {
  dirs: [`${CODE}/app/node_modules`, `${CODE}/rust/target`, `${CODE}/tiny/node_modules`],
  files: [`${CODE}/app/package.json`, `${CODE}/tiny/package.json`],
  sizes: {
    [`${CODE}/app/node_modules`]: 20 * 1024,
    [`${CODE}/rust/target`]: 30 * 1024,
    [`${CODE}/tiny/node_modules`]: 100,
  },
};

/** A Cargo project and a JavaScript project, both provably regenerable. */
const cleanable: Machine = {
  dirs: [`${CODE}/app/node_modules`, `${CODE}/rust/target`],
  files: [
    `${CODE}/app/package.json`,
    `${CODE}/rust/Cargo.toml`,
    `${CODE}/rust/target/CACHEDIR.TAG`,
  ],
  sizes: { [`${CODE}/app/node_modules`]: 20 * 1024, [`${CODE}/rust/target`]: 30 * 1024 },
};

describe("clean-storage scan CLI", () => {
  it.effect(
    "reports every verified artifact, what it skipped, and what it hid, deleting nothing",
    () =>
      Effect.gen(function* () {
        const result = yield* scan(["--root", CODE], projects);
        expect(result).toEqual({
          code: 0,
          stdout: [
            "Free before: 42Gi",
            "Mode: report only",
            "",
            "Will clean 1 artifact, 20M total:",
            `      20M  node-modules  ${CODE}/app/node_modules  (delete)`,
            "",
            "Not listed and not deleted: 1 dir below the 10M threshold, 100K total. Lower --min-size to include them.",
            "",
            "Skipped, could not prove regenerable:",
            `      30M  ${CODE}/rust/target  (missing CACHEDIR.TAG or sibling Cargo.toml, not a Cargo project target)`,
            "",
            "By category:",
            "      20M  node-modules  1 dir",
            "",
            "1 dir, 20M reclaimable",
            "",
            "Nothing cleaned. Re-run with --apply to clean the listed artifacts.",
            "",
          ].join("\n"),
          stderr: "",
          effects: [],
        });
      }),
  );

  it.effect("--json reports the same verdicts as data", () =>
    Effect.gen(function* () {
      const result = yield* scan(["--root", CODE, "--json"], projects);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        deletable: [
          {
            path: `${CODE}/app/node_modules`,
            category: "node-modules",
            sizeKb: 20480,
            verified: true,
          },
        ],
        skipped: [
          {
            path: `${CODE}/rust/target`,
            category: "cargo",
            sizeKb: 30720,
            verified: false,
            reason: "missing CACHEDIR.TAG or sibling Cargo.toml, not a Cargo project target",
          },
        ],
        toolCaches: [],
        hidden: { count: 1, sizeKb: 100, minSizeKb: 10240 },
      });
    }),
  );

  it.effect("an Xcode build dir is a candidate only when its repository ignores it", () =>
    Effect.gen(function* () {
      const machine: Machine = {
        dirs: [`${CODE}/ios/build`, `${CODE}/tracked/build`],
        sizes: { [`${CODE}/ios/build`]: 12 * 1024, [`${CODE}/tracked/build`]: 12 * 1024 },
        repos: { [`${CODE}/ios`]: [`${CODE}/ios/build`], [`${CODE}/tracked`]: [] },
      };
      const result = yield* scan(["--root", CODE, "--json"], machine);
      const report = JSON.parse(result.stdout);
      expect(report.deletable.map((c: { path: string }) => c.path)).toEqual([`${CODE}/ios/build`]);
      expect(report.skipped.map((c: { reason: string }) => c.reason)).toEqual([
        "not gitignored, may be tracked output",
      ]);
    }),
  );

  it.effect(
    "a home-wide scan adds fixed and tool-managed caches and leaves installed software",
    () =>
      Effect.gen(function* () {
        const machine: Machine = {
          dirs: [
            `${HOME}/.bun/install/global/node_modules`,
            `${HOME}/Library/Caches/go-build`,
            `${HOME}/.npm/_cacache`,
          ],
          files: [`${HOME}/.bun/install/global/package.json`],
          sizes: {
            [`${HOME}/.bun/install/global/node_modules`]: 50 * 1024,
            [`${HOME}/Library/Caches/go-build`]: 40 * 1024,
            [`${HOME}/.npm/_cacache`]: 60 * 1024,
          },
        };
        const result = yield* scan(["--json"], machine);
        expect(JSON.parse(result.stdout)).toEqual({
          deletable: [
            {
              path: `${HOME}/Library/Caches/go-build`,
              category: "cache",
              sizeKb: 40960,
              verified: true,
            },
          ],
          skipped: [
            {
              path: `${HOME}/.bun/install/global/node_modules`,
              category: "node-modules",
              sizeKb: 51200,
              verified: false,
              reason: "installed software, needs a reinstall not a rebuild",
            },
          ],
          toolCaches: [
            {
              tool: "npm",
              path: `${HOME}/.npm/_cacache`,
              command: "npm cache clean --force",
              sizeKb: 61440,
            },
          ],
          hidden: { count: 0, sizeKb: 0, minSizeKb: 10240 },
        });
      }),
  );

  it.effect("--apply runs cargo clean in the project and removes the rest", () =>
    Effect.gen(function* () {
      const result = yield* scan(["--root", CODE, "--apply"], cleanable);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [
          "Free before: 42Gi",
          "Mode: APPLY",
          "",
          "Will clean 2 artifacts, 50M total:",
          `      30M  cargo         ${CODE}/rust/target  (cargo clean in ${CODE}/rust)`,
          `      20M  node-modules  ${CODE}/app/node_modules  (delete)`,
          "",
          "By category:",
          "      30M  cargo         1 dir",
          "      20M  node-modules  1 dir",
          "",
          "2 dirs, 50M reclaimable",
          "",
          `cargo clean     30M  ${CODE}/rust/target`,
          `removed         20M  ${CODE}/app/node_modules`,
          "",
          "Cleaned 2 of 2 artifacts. Free after: 42Gi",
          "",
        ].join("\n"),
      );
      expect(result.effects).toEqual([
        `cargo clean (in ${CODE}/rust)`,
        `remove ${CODE}/app/node_modules`,
      ]);
    }),
  );

  it.effect("--apply reports a failed cargo clean and still removes the rest", () =>
    Effect.gen(function* () {
      const result = yield* scan(["--root", CODE, "--apply"], { ...cleanable, cargoExit: 101 });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe(
        `FAILED   ${CODE}/rust/target: cargo clean exited with status 101\n`,
      );
      expect(result.stdout.endsWith("Cleaned 1 of 2 artifacts. Free after: 42Gi\n")).toBe(true);
    }),
  );

  it.effect("--apply refuses to run while builds are active", () =>
    Effect.gen(function* () {
      const result = yield* scan(["--root", CODE, "--apply"], {
        ...cleanable,
        builds: ["4242 cargo build", "4343 rustc"],
      });
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: [
          "Refusing to run, these look like active builds:",
          "  4242 cargo build",
          "  4343 rustc",
          "Stop them and re-run, or pass --force if none is a real build.",
          "",
        ].join("\n"),
        effects: [],
      });
    }),
  );

  it.effect("--apply --force cleans even while builds look active", () =>
    Effect.gen(function* () {
      const result = yield* scan(["--root", CODE, "--apply", "--force"], {
        ...cleanable,
        builds: ["4242 npm exec some-server PATH=/home/me/.cargo/bin"],
      });
      expect(result.code).toBe(0);
      expect(result.effects).toEqual([
        `cargo clean (in ${CODE}/rust)`,
        `remove ${CODE}/app/node_modules`,
      ]);
    }),
  );

  it.effect("refuses Windows", () =>
    Effect.gen(function* () {
      const result = yield* scan([], { dirs: [], platform: "win32" });
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: "clean-storage supports macOS and Linux, not win32.\n",
        effects: [],
      });
    }),
  );
});

describe("clean-storage scan entry point", () => {
  it("measures and verifies a real project without deleting it", () => {
    const root = mkdtempSync(join(tmpdir(), "clean-storage-"));
    try {
      mkdirSync(join(root, "app", "node_modules"), { recursive: true });
      writeFileSync(join(root, "app", "package.json"), "{}");
      writeFileSync(join(root, "app", "node_modules", "index.js"), "x".repeat(8192));
      const result = spawnSync(
        "bun",
        [join(import.meta.dirname, "scan.ts"), "--root", root, "--min-size", "0", "--json"],
        { encoding: "utf8", env: process.env },
      );
      expect(result.status).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(
        report.deletable.map((c: { path: string; verified: boolean }) => [c.path, c.verified]),
      ).toEqual([[join(root, "app", "node_modules"), true]]);
      expect(report.deletable[0].sizeKb > 0).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
