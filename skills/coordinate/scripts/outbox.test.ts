import { describe, expect, it } from "vitest";
import { findingDetailProblem } from "./lib/backlog-store/schema.ts";
import { outboxFindingDetailProblem, runOutbox, validateOutboxLine } from "./outbox.ts";

/**
 * Run the helper in-process with the given files.
 * @param args Arguments after the script path.
 * @param files Readable files by path.
 * @returns The exit code and what it printed.
 */
const run = async (args: string[], files: Record<string, string> = {}) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runOutbox(args, {
    log: (line) => stdout.push(line),
    error: (line) => stderr.push(line),
    readText: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
  });
  return { code, stdout, stderr };
};

const USAGE =
  "Usage: bun outbox.ts validate <json-line> | notify <text> | finding <issue|opportunity> <title> --detail-file <path> [--from <id>] [--path <p>]";
const DETAIL = "**What** a\n**Where** b\n**Why it matters** c\n**Suggested fix** d";

describe("validateOutboxLine", () => {
  it("refuses a finding detail missing a required section, as finding add does", () => {
    const line = JSON.stringify({
      type: "finding",
      kind: "issue",
      title: "Bare",
      detailMarkdown: "**What** only",
    });
    expect(validateOutboxLine(line)).toBe(findingDetailProblem("**What** only"));
  });

  it("keeps its standalone section check identical to the schema check", () => {
    for (const detail of [
      "",
      "no sections",
      "**What** a",
      "**what:** a\n**WHERE** b\n**Why it matters** c\n**Suggested fix:** d",
      "**What** a\n**Where** b\n**Why it matters** c\n**Suggested fix** d",
    ])
      expect(outboxFindingDetailProblem(detail)).toBe(findingDetailProblem(detail));
  });

  it("rejects finding sources that are not item ids", () => {
    const base = {
      type: "finding",
      kind: "issue",
      title: "Bad source",
      detailMarkdown: "**What** a\n**Where** b\n**Why it matters** c\n**Suggested fix** d",
    };
    for (const from of ["delegate-name", "", 123])
      expect(validateOutboxLine(JSON.stringify({ ...base, from }))).toBe(
        "finding from must be an item id such as i123",
      );
  });

  it("accepts each supported outbox shape", () => {
    expect(
      validateOutboxLine(JSON.stringify({ type: "notify", text: "finished" })),
    ).toBeUndefined();
    expect(
      validateOutboxLine(
        JSON.stringify({
          type: "finding",
          kind: "issue",
          title: "Bad behavior",
          detailMarkdown: "**What** a\n**Where** b\n**Why it matters** c\n**Suggested fix** d",
          from: "i351",
          path: "skills/coordinate",
        }),
      ),
    ).toBeUndefined();
  });

  it("reports actionable validation errors", () => {
    expect(validateOutboxLine("{")).toBe("not a JSON object");
    expect(validateOutboxLine(JSON.stringify({ type: "notify", text: " " }))).toBe(
      "a notify line needs text",
    );
    expect(
      validateOutboxLine(
        JSON.stringify({ type: "finding", kind: "issue", title: "x", detail: "y" }),
      ),
    ).toBe("a finding line needs detailMarkdown");
    expect(validateOutboxLine(JSON.stringify({ type: "other" }))).toBe("unknown type other");
  });
});

describe("runOutbox", () => {
  it("prints a finding line built from the detail file, Markdown read literally", async () => {
    const detailMarkdown =
      "**What** `backticks` and $(echo hi)\n**Where** a\n**Why it matters** b\n**Suggested fix** c\n";
    const result = await run(
      [
        "finding",
        "issue",
        "Literal detail",
        "--detail-file",
        "/w/finding.md",
        "--from",
        "i351",
        "--path",
        "skills/coordinate",
      ],
      { "/w/finding.md": detailMarkdown },
    );
    expect(result).toEqual({
      code: 0,
      stdout: [
        JSON.stringify({
          type: "finding",
          kind: "issue",
          title: "Literal detail",
          detailMarkdown,
          from: "i351",
          path: "skills/coordinate",
        }),
      ],
      stderr: [],
    });
  });

  it("requires detail-file instead of an inline Markdown argument", async () => {
    expect(await run(["finding", "issue", "Inline detail", "**What** fails"])).toEqual({
      code: 1,
      stdout: [],
      stderr: [USAGE],
    });
  });

  it("refuses an unreadable or blank detail file", async () => {
    const args = ["finding", "issue", "t", "--detail-file", "/w/missing.md"];
    expect(await run(args)).toEqual({
      code: 1,
      stdout: [],
      stderr: ["cannot read detail file: /w/missing.md"],
    });
    expect(await run(args, { "/w/missing.md": "  \n" })).toEqual({
      code: 1,
      stdout: [],
      stderr: ["finding detail file must not be blank"],
    });
  });

  it("prints a notify line", async () => {
    expect(await run(["notify", "fix-a:", "done"])).toEqual({
      code: 0,
      stdout: ['{"type":"notify","text":"fix-a: done"}'],
      stderr: [],
    });
  });

  it("echoes a valid line and refuses an invalid one with the reason", async () => {
    const line = JSON.stringify({
      type: "finding",
      kind: "issue",
      title: "t",
      detailMarkdown: DETAIL,
    });
    expect(await run(["validate", line])).toEqual({ code: 0, stdout: [line], stderr: [] });
    expect(await run(["validate", '{"type":"notify","text":" "}'])).toEqual({
      code: 1,
      stdout: [],
      stderr: ["a notify line needs text"],
    });
  });

  it("prints usage for an unknown or missing command", async () => {
    expect([await run([]), await run(["other"])]).toEqual([
      { code: 1, stdout: [], stderr: [USAGE] },
      { code: 1, stdout: [], stderr: [USAGE] },
    ]);
  });
});
