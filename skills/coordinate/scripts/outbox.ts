type Finding = {
  type: "finding";
  kind: "issue" | "opportunity";
  title: string;
  detailMarkdown: string;
  from?: string;
  path?: string;
};

type Notify = { type: "notify"; text: string };

const nonBlank = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

export const validateOutboxLine = (line: string): string | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return "not a JSON object";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return "not a JSON object";
  const record = value as Record<string, unknown>;
  if (record.type === "notify")
    return nonBlank(record.text) ? undefined : "a notify line needs text";
  if (record.type === "finding") {
    if (record.kind !== "issue" && record.kind !== "opportunity")
      return "a finding line needs kind issue or opportunity";
    if (!nonBlank(record.title)) return "a finding line needs a title";
    if (!nonBlank(record.detailMarkdown)) return "a finding line needs detailMarkdown";
    if (record.detail !== undefined)
      return "plain-text detail is not supported; use detailMarkdown";
    for (const field of ["from", "path"] as const) {
      if (record[field] !== undefined && !nonBlank(record[field]))
        return `finding ${field} must be non-blank when provided`;
    }
    return undefined;
  }
  return typeof record.type === "string" ? `unknown type ${record.type}` : "a line needs a type";
};

const usage = (): never => {
  throw new Error(
    "Usage: bun outbox.ts validate <json-line> | notify <text> | finding <issue|opportunity> <title> <detailMarkdown> [from] [path]",
  );
};

const main = (args: string[]): void => {
  const [command, ...values] = args;
  if (command === "validate") {
    const line = values.join(" ");
    if (!line) usage();
    const error = validateOutboxLine(line);
    if (error !== undefined) throw new Error(error);
    console.log(line);
    return;
  }
  if (command === "notify") {
    const text = values.join(" ");
    if (!nonBlank(text)) usage();
    console.log(JSON.stringify({ type: "notify", text } satisfies Notify));
    return;
  }
  if (command === "finding") {
    const [kind, title, detailMarkdown, from, path] = values;
    if (
      (kind !== "issue" && kind !== "opportunity") ||
      !nonBlank(title) ||
      !nonBlank(detailMarkdown) ||
      (from !== undefined && !nonBlank(from)) ||
      (path !== undefined && !nonBlank(path))
    )
      usage();
    const finding: Finding = {
      type: "finding",
      kind: kind as Finding["kind"],
      title,
      detailMarkdown,
      ...(from === undefined ? {} : { from }),
      ...(path === undefined ? {} : { path }),
    };
    console.log(JSON.stringify(finding));
    return;
  }
  usage();
};

if (import.meta.main) {
  try {
    main(Bun.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
