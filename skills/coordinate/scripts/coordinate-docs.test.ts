import { expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Effect, Predicate } from "effect";
import { CliOutput, type HelpDoc } from "effect/cli";
import { coordinateLayer, runCoordinateCli } from "./coordinate.ts";

const helpCache = new Map<string, Promise<HelpDoc.HelpDoc>>();
const helpFor = (path: string[]): Promise<HelpDoc.HelpDoc> => {
  const key = path.join(" ");
  const cached = helpCache.get(key);
  if (cached) return cached;
  let help: HelpDoc.HelpDoc | undefined;
  const pending = Effect.runPromiseExit(
    runCoordinateCli([...path, "--help"]).pipe(
      Effect.provide(coordinateLayer),
      Effect.provideService(CliOutput.Presenter, {
        present: (event) =>
          Effect.sync(() => {
            if (Predicate.isTagged(event, "Help")) help = event.helpDoc;
          }),
      }),
    ),
  ).then(() => {
    if (!help || help.commandPath?.join(" ") !== ["coordinate", ...path].join(" "))
      throw new Error(`No exact help for coordinate ${key}`);
    return help;
  });
  helpCache.set(key, pending);
  return pending;
};

// Tokenize the docs' usage notation, not arbitrary shell programs. Quotes and angle
// placeholders can contain spaces or flag-like prose. Brackets denote optional parts.
const words = (example: string): string[] =>
  example.replaceAll("\\|", "|").match(/(?:[^\s[\]"'<>]|"[^"]*"|'[^']*'|<[^>]*>)+|\[|\]/g) ?? [];

const problems = async (example: string): Promise<string[]> => {
  const [root, ...args] = words(example);
  if (root !== "coordinate" || args.length === 0) throw new Error(`Not a command: ${example}`);
  const path: string[] = [];
  let help = await helpFor(path);
  for (const word of args) {
    const child = help.subcommands
      ?.flatMap((group) => group.commands)
      .find((command) => command.name === word || command.alias === word);
    if (!child) break;
    path.push(child.name);
    help = await helpFor(path);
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
    const flag = flags.find((entry) => `--${entry.name}` === name || entry.aliases.includes(name));
    if (!flag) issues.push(`unknown flag: ${name}`);
    else if (optionalDepth === 0) required.add(flag.name);
  }
  // Bare command names in prose are references; standalone ellipses mark fragments.
  if (tail.length > 0 && !tail.includes("..."))
    for (const flag of flags)
      if (flag.required && !required.has(flag.name))
        issues.push(`missing required flag: --${flag.name}`);
  return issues;
};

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

it("checks inline and shell-block coordinate examples in the skill and references against leaf help", async () => {
  const issues: string[] = [];
  let checked = 0;
  for (const doc of docs) {
    for (const { example, line } of documentedCommands(
      await Bun.file(join(skillDir, doc)).text(),
    )) {
      checked++;
      for (const issue of await problems(example))
        issues.push(`${doc}:${line}: ${issue} in ${example}`);
    }
  }
  expect(checked).toBeGreaterThan(90);
  expect(issues).toEqual([]);
});

it("catches misspelled leaves, unknown flags and missing required flags", async () => {
  expect(await problems("coordinate item anser <id>")).toEqual(["unknown subcommand: item anser"]);
  expect(await problems("coordinate item answer <id> --answer <label>")).toEqual([
    "unknown flag: --answer",
  ]);
  expect(await problems('coordinate ask <id> --context-md "--question"')).toEqual([
    "missing required flag: --question",
  ]);
  expect(await problems("coordinate ask <id> [--question <q>]")).toEqual([
    "missing required flag: --question",
  ]);
  expect(await problems("coordinate ask <id> --question=<q>")).toEqual([]);
});
