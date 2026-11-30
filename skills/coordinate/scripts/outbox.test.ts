import { describe, expect, it } from "bun:test";
import { validateOutboxLine } from "./outbox.ts";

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
