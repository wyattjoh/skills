import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findingDetailProblem } from "./lib/backlog-store/schema.ts";
import { createFindingLine, outboxFindingDetailProblem, validateOutboxLine } from "./outbox.ts";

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

  it("reads shell-like Markdown literally from the finding detail file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "coordinate-outbox-"));
    const detailFile = join(directory, "finding.md");
    const detailMarkdown =
      "**What** `backticks` and $(echo hi)\n**Where** a\n**Why it matters** b\n**Suggested fix** c\n";
    try {
      await writeFile(detailFile, detailMarkdown);
      const line = await createFindingLine([
        "issue",
        "Literal detail",
        "--detail-file",
        detailFile,
        "--from",
        "i351",
        "--path",
        "skills/coordinate",
      ]);
      expect(validateOutboxLine(line)).toBeUndefined();
      expect(JSON.parse(line)).toEqual({
        type: "finding",
        kind: "issue",
        title: "Literal detail",
        detailMarkdown,
        from: "i351",
        path: "skills/coordinate",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires detail-file instead of an inline Markdown argument", async () => {
    await expect(createFindingLine(["issue", "Inline detail", "**What** fails"])).rejects.toThrow(
      "Usage: bun outbox.ts",
    );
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
