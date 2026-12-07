import { expect, it } from "@effect/vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Effect, Predicate } from "effect";
import { CliOutput, type HelpDoc } from "effect/cli";
import { coordinateLayer, runCoordinateCli } from "./coordinate.ts";

const helpCache = new Map<string, HelpDoc.HelpDoc>();
const helpFor = (path: string[]): Effect.Effect<HelpDoc.HelpDoc> =>
  Effect.gen(function* () {
    const key = path.join(" ");
    const cached = helpCache.get(key);
    if (cached) return cached;
    let help: HelpDoc.HelpDoc | undefined;
    yield* Effect.exit(
      runCoordinateCli([...path, "--help"]).pipe(
        Effect.provide(coordinateLayer),
        Effect.provideService(CliOutput.Presenter, {
          present: (event) =>
            Effect.sync(() => {
              if (Predicate.isTagged(event, "Help")) help = event.helpDoc;
            }),
        }),
      ),
    );
    if (!help || help.commandPath?.join(" ") !== ["coordinate", ...path].join(" "))
      throw new Error(`No exact help for coordinate ${key}`);
    helpCache.set(key, help);
    return help;
  });

// Tokenize the docs' usage notation, not arbitrary shell programs. Quotes and angle
// placeholders can contain spaces or flag-like prose. Brackets denote optional parts.
const words = (example: string): string[] =>
  example.replaceAll("\\|", "|").match(/(?:[^\s[\]"'<>]|"[^"]*"|'[^']*'|<[^>]*>)+|\[|\]/g) ?? [];

const problems = (example: string): Effect.Effect<string[]> =>
  Effect.gen(function* () {
    const [root, ...args] = words(example);
    if (root !== "coordinate" || args.length === 0) throw new Error(`Not a command: ${example}`);
    const path: string[] = [];
    let help = yield* helpFor(path);
    for (const word of args) {
      const child = help.subcommands
        ?.flatMap((group) => group.commands)
        .find((command) => command.name === word || command.alias === word);
      if (!child) break;
      path.push(child.name);
      help = yield* helpFor(path);
    }

    const tail = args.slice(path.length);
    if (
      path.length === 0 ||
      (help.subcommands?.length &&
        !help.args?.length &&
        /^[\w-]+$/.test(tail[0] ?? "") &&
        !tail[0]?.startsWith("-"))
    )
      return [`unknown subcommand: ${[...path, tail[0]].join(" ")}`];

    const flags = [...help.flags, ...(help.inheritedFlags ?? []), ...(help.globalFlags ?? [])];
    const required = new Set<string>();
    const issues: string[] = [];
    let optionalDepth = 0;
    for (const word of tail) {
      if (word === "[") optionalDepth++;
      if (word === "]") optionalDepth--;
      if (word === "--") break;
      if (!/^--?[a-zA-Z]/.test(word)) continue;
      const name = word.split("=", 1)[0] ?? "";
      const flag = flags.find(
        (entry) => `--${entry.name}` === name || entry.aliases.includes(name),
      );
      if (!flag) issues.push(`unknown flag: ${name}`);
      else if (optionalDepth === 0) required.add(flag.name);
    }
    // Bare command names in prose are references; standalone ellipses mark fragments.
    if (tail.length > 0 && !tail.includes("..."))
      for (const flag of flags)
        if (flag.required && !required.has(flag.name))
          issues.push(`missing required flag: --${flag.name}`);
    return issues;
  });

const skillDir = join(import.meta.dirname, "..");
const docs = [
  "SKILL.md",
  ...readdirSync(join(skillDir, "references"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `references/${name}`),
];

const documentedCommands = function* (markdown: string) {
  let fence: string | undefined;
  let shell = false;
  for (const [idx, line] of markdown.split("\n").entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) {
      fence = marker;
      shell = line.trim().slice(marker.length).trim() === "sh";
      continue;
    }
    if (fence) {
      if (marker?.startsWith(fence)) fence = undefined;
      else if (shell && line.trimStart().startsWith("coordinate "))
        yield { example: line.trim(), line: idx + 1 };
      continue;
    }
    for (const [, , content] of line.matchAll(/(?<!`)(`+)(?!`)(.*?)\1(?!`)/g)) {
      const example = content?.trim();
      // `coordinate *` is a permission glob, not an invocation.
      if (example?.startsWith("coordinate ") && example !== "coordinate *")
        yield { example, line: idx + 1 };
    }
  }
};

it.effect(
  "checks inline and shell-block coordinate examples in the skill and references against leaf help",
  () =>
    Effect.gen(function* () {
      const issues: string[] = [];
      let checked = 0;
      for (const doc of docs) {
        for (const { example, line } of documentedCommands(
          yield* Effect.promise(() => Bun.file(join(skillDir, doc)).text()),
        )) {
          checked++;
          for (const issue of yield* problems(example))
            issues.push(`${doc}:${line}: ${issue} in ${example}`);
        }
      }
      expect(checked).toBeGreaterThan(90);
      expect(issues).toEqual([]);
    }),
);

it.effect("tells coordinators to subscribe after PR writes and delegates to report the PR", () =>
  Effect.gen(function* () {
    const skill = yield* Effect.promise(() => Bun.file(join(skillDir, "SKILL.md")).text());
    const brief = yield* Effect.promise(() =>
      Bun.file(join(skillDir, "references", "brief.md")).text(),
    );
    expect(skill).toContain("After you or a delegate creates or updates a forge PR");
    expect(skill).toContain("subscribe it in this domain in the same turn");
    expect(skill).toContain("If it fails, record the failure on the item");
    expect(brief).toContain("require it to notify the coordinator immediately");
  }),
);

it.effect("catches misspelled leaves, unknown flags and missing required flags", () =>
  Effect.gen(function* () {
    expect(yield* problems("coordinate item anser <id>")).toEqual([
      "unknown subcommand: item anser",
    ]);
    expect(yield* problems("coordinate item answer <id> --answer <label>")).toEqual([
      "unknown flag: --answer",
    ]);
    expect(yield* problems('coordinate ask <id> --context-md "--question"')).toEqual([
      "missing required flag: --question",
    ]);
    expect(yield* problems("coordinate ask <id> [--question <q>]")).toEqual([
      "missing required flag: --question",
    ]);
    expect(yield* problems("coordinate ask <id> --question=<q>")).toEqual([]);
  }),
);
