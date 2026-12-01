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

// Self-contained copy of findingDetailProblem (lib/backlog-store/schema.ts): remote machines get
// only this file, so it cannot import the schema. outbox.test.ts asserts the two stay identical.
const DETAIL_SECTIONS = ["What", "Where", "Why it matters", "Suggested fix"] as const;

export const outboxFindingDetailProblem = (detail: string): string | undefined => {
  const missing = DETAIL_SECTIONS.filter(
    (section) => !new RegExp(`\\*\\*${section}:?\\*\\*`, "iu").test(detail),
  );
  return missing.length === 0
    ? undefined
    : `a finding's detail needs the sections ${DETAIL_SECTIONS.map((section) => `**${section}**`).join(", ")}; missing ${missing.map((section) => `**${section}**`).join(", ")}`;
};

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
    if (record.from !== undefined && (!nonBlank(record.from) || !/^i\d+$/.test(record.from)))
      return "finding from must be an item id such as i123";
    if (record.path !== undefined && !nonBlank(record.path))
      return "finding path must be non-blank when provided";
    return outboxFindingDetailProblem(record.detailMarkdown);
  }
  return typeof record.type === "string" ? `unknown type ${record.type}` : "a line needs a type";
};

const usage = (): never => {
  throw new Error(
    "Usage: bun outbox.ts validate <json-line> | notify <text> | finding <issue|opportunity> <title> --detail-file <path> [--from <id>] [--path <p>]",
  );
};

/**
 * Read finding Markdown from a file and serialize a validated finding record.
 * @param args Finding kind, title, detail-file path, and optional finding metadata.
 * @returns A JSONL-ready finding record.
 */
export const createFindingLine = async (args: string[]): Promise<string> => {
  const [kind, title, ...options] = args;
  let detailFile: string | undefined;
  let from: string | undefined;
  let path: string | undefined;
  for (let index = 0; index < options.length; index += 2) {
    const flag = options[index];
    const value = options[index + 1];
    if (value === undefined) usage();
    if (flag === "--detail-file") {
      if (detailFile !== undefined) usage();
      detailFile = value;
      continue;
    }
    if (flag === "--from") {
      if (from !== undefined) usage();
      from = value;
      continue;
    }
    if (flag === "--path") {
      if (path !== undefined) usage();
      path = value;
      continue;
    }
    usage();
  }
  if (kind !== "issue" && kind !== "opportunity") usage();
  if (!nonBlank(title)) usage();
  if (!nonBlank(detailFile)) usage();
  if (from !== undefined && !nonBlank(from)) usage();
  if (path !== undefined && !nonBlank(path)) usage();
  const findingKind = kind as Finding["kind"];
  const findingTitle = title as string;
  const detailPath = detailFile as string;
  let detailMarkdown: string;
  try {
    detailMarkdown = await Bun.file(detailPath).text();
  } catch {
    throw new Error(`cannot read detail file: ${detailPath}`);
  }
  if (!nonBlank(detailMarkdown)) throw new Error("finding detail file must not be blank");
  const finding: Finding = {
    type: "finding",
    kind: findingKind,
    title: findingTitle,
    detailMarkdown,
    ...(from === undefined ? {} : { from }),
    ...(path === undefined ? {} : { path }),
  };
  return JSON.stringify(finding);
};

const main = async (args: string[]): Promise<void> => {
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
    console.log(await createFindingLine(values));
    return;
  }
  usage();
};

if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
