import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFindingLine, validateOutboxLine } from "./outbox.ts";

describe("validateOutboxLine", () => {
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
          detailMarkdown: "**What** fails",
          from: "i351",
          path: "skills/coordinate",
        }),
      ),
    ).toBeUndefined();
  });

  it("reads shell-like Markdown literally from the finding detail file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "coordinate-outbox-"));
    const detailFile = join(directory, "finding.md");
    const detailMarkdown = "**Literal Markdown** with `backticks` and $(echo hi)\n";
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
