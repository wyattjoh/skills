import { Effect, Schema } from "effect";
import { type Backlog, FINDING_DETAIL_SHAPE } from "./backlog-store/schema.ts";
import { Refused } from "./fleet.ts";
import type { Harness } from "./harness.ts";
import * as hc from "./herdr.ts";
import { shellWord as word, UNSET_GIT } from "./git-env.ts";
import { DEFAULT_TIMEOUT_MS, type Proc, SpawnError } from "./proc.ts";

// A remote launch on another Herdr machine: everything there goes through `hc exec --on` and
// `hc file write --on`, so the machine needs the harness, git and a few base tools (see
// preflightRemote), never the coordinate CLI.

/**
 * The recorded checkout of a repo on another machine, or a refusal naming the missing entry.
 * @param boundary The domain's Boundary.
 * @param repo The repo's main checkout on this machine (the owned path).
 * @param machine Herdr machine name.
 * @returns The absolute checkout path on that machine.
 */
export const remoteCheckout = Effect.fn("remoteCheckout")(function* (
  boundary: Backlog["boundary"],
  repo: string,
  machine: string,
) {
  const checkout = boundary.checkouts?.[repo]?.[machine];
  if (checkout !== undefined) return checkout;
  return yield* new Refused({
    message: `${repo} has no checkout on ${machine}; record one with coordinate backlog boundary add ${repo} --machine ${machine} --checkout <path>`,
  });
});

/**
 * A list as prose: "a", "a and b", "a, b, and c".
 * @param items Items.
 * @returns The list.
 */
export const spoken = (items: readonly string[]): string =>
  items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

// What fetch and the process scan run on a remote, besides git and sha256sum or shasum.
const BASE_TOOLS = [
  "base64",
  "fold",
  "split",
  "mktemp",
  "ps",
  "bun",
  "uname",
  "tr",
  "sed",
  "sleep",
  "wc",
  "cut",
  "tail",
  "dirname",
  "mkdir",
] as const;

/**
 * Confirm the harness, git and the base tools fetch and the process scan need (base64, fold,
 * split, mktemp, sha256sum or shasum, ps, bun, uname, readlink, id, tr, sed, sleep, wc, cut,
 * tail, dirname, mkdir, a working shell `kill`, and an OS-appropriate process scan) are on the machine, and
 * the checkout is a Git repository there. A missing piece refuses the launch; an unreachable
 * machine fails the check.
 * @param machine Herdr machine name.
 * @param harness Harness to launch.
 * @param checkout Recorded checkout on that machine.
 * @returns The machine's login shell, for the launch.
 */
export const preflightRemote = Effect.fn("preflightRemote")(function* (
  machine: string,
  harness: Harness,
  checkout: string,
) {
  const out = yield* hc.execOn(
    machine,
    [
      UNSET_GIT,
      // Fetch needs the encoding tools; end and sweep scan processes with ps and the platform's
      // process-inspection tool.
      `for tool in ${harness} git ${BASE_TOOLS.join(" ")}; do command -v "$tool" >/dev/null 2>&1 || echo "missing $tool"; done`,
      'git --version >/dev/null 2>&1 || echo "unusable git"',
      'command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || echo "missing sha256sum or shasum"',
      'kill -0 "$$" >/dev/null 2>&1 || echo "unusable kill"',
      [
        'case "$(uname -s)" in',
        '  Linux) command -v readlink >/dev/null 2>&1 || echo "missing readlink"; [ -d /proc/self ] || echo no-proc ;;',
        '  Darwin) command -v id >/dev/null 2>&1 || echo "missing id"; command -v lsof >/dev/null 2>&1 || [ -x /usr/sbin/lsof ] || echo "missing lsof" ;;',
        "  *) echo unsupported-os ;;",
        "esac",
      ].join("\n"),
      `if git -C ${word(checkout)} rev-parse --git-dir >/dev/null 2>&1; then echo repo; fi`,
      'echo "shell $SHELL"',
    ].join("\n"),
    30,
  );
  const lines = out.split("\n");
  const missing = lines.flatMap((line) => (line.startsWith("missing ") ? [line.slice(8)] : []));
  const lacks = [
    ...(missing.length > 0 ? [`${spoken(missing)} on its login PATH`] : []),
    ...(lines.includes("no-proc") ? ["Linux /proc, which the process scan reads"] : []),
    ...(lines.includes("unsupported-os") ? ["a supported OS (Linux or macOS)"] : []),
    ...(lines.includes("unusable git") ? ["a working git --version"] : []),
    ...(lines.includes("unusable kill") ? ["a working shell kill"] : []),
  ];
  if (lacks.length > 0)
    return yield* new Refused({
      message: `${machine} lacks ${lacks.join(", and ")}; setting up ${machine} belongs to ${machine}'s own domain, so file it there`,
    });
  if (!lines.includes("repo"))
    return yield* new Refused({
      message: `${checkout} on ${machine} is not a Git checkout; fix its entry with coordinate backlog boundary rm and add`,
    });
  const shell = lines.find((line) => line.startsWith("shell "))?.slice(6) ?? "";
  return shell === "" ? "/bin/sh" : shell;
});

/**
 * Make a delegate's worktree with git on the machine, inside its checkout, refusing a path or
 * branch that already exists or a base that is not a commit. Given this machine's base commit, it
 * never starts silently from a different one: when the checkout's base differs, it fetches origin
 * there (moving no branch or working tree) and starts from the local commit, or refuses with
 * both commits when the machine still lacks it. Adds `.scratch/` to the repo's info/exclude
 * there when git does not already ignore it.
 * @param machine Herdr machine name.
 * @param input Checkout, delegate name, branch, optional base, and this machine's base commit.
 * @returns The worktree path, the base name and commit, the checkout's own base commit when the
 * launch started from the local one instead, and whether the exclude was added.
 */
export const remoteWorktree = Effect.fn("remoteWorktree")(function* (
  machine: string,
  input: {
    checkout: string;
    name: string;
    branch: string;
    base: string | undefined;
    localSha?: string | undefined;
  },
) {
  const cwd = `${input.checkout}/.claude/worktrees/${input.name}`;
  const base =
    input.base === undefined
      ? [
          'base="$(git symbolic-ref --short --quiet refs/remotes/origin/HEAD 2>/dev/null || true)"',
          'base_ref="$base"',
          'case "$base" in',
          "  origin/*)",
          '    branch="${base#origin/}"',
          '    if git rev-parse --verify --quiet "refs/heads/$branch^{commit}" >/dev/null; then',
          "      base=$branch",
          '      base_ref="$branch"',
          '    elif git rev-parse --verify --quiet "refs/remotes/$base^{commit}" >/dev/null; then',
          '      base_ref="$base"',
          "    else",
          "      base=",
          "      base_ref=",
          "    fi",
          "    ;;",
          "esac",
          'if [ -z "$base" ]; then',
          "  for candidate in main master; do",
          '    if git rev-parse --verify --quiet "refs/heads/$candidate^{commit}" >/dev/null; then',
          "      base=$candidate",
          '      base_ref="$candidate"',
          "      break",
          "    fi",
          "  done",
          "fi",
          '[ -n "$base" ] || { echo no-default; exit 0; }',
        ].join("\n")
      : `base=${word(input.base)}\nbase_ref=$base`;
  const out = yield* hc.execOn(
    machine,
    [
      UNSET_GIT,
      `cd ${word(input.checkout)} || exit 3`,
      `if [ -e ${word(cwd)} ]; then echo exists; exit 0; fi`,
      `if git show-ref --verify --quiet ${word(`refs/heads/${input.branch}`)}; then echo branch-exists; exit 0; fi`,
      base,
      '[ -n "$base" ] || { echo no-default; exit 0; }',
      'case "$base" in',
      "  origin/*|refs/*) ;;",
      "  *)",
      '    if ! git rev-parse --verify --quiet "$base_ref^{commit}" >/dev/null; then',
      '      candidate="origin/$base"',
      '      if git rev-parse --verify --quiet "$candidate^{commit}" >/dev/null; then',
      '        base="$candidate"; base_ref="$candidate"',
      "      fi",
      "    fi",
      "    ;;",
      "esac",
      ...(input.localSha === undefined
        ? [
            'sha=$(git rev-parse --verify --quiet "$base_ref^{commit}") || { echo "no-base $base"; exit 0; }',
          ]
        : [
            `want=${word(input.localSha)}`,
            'sha=$(git rev-parse --verify --quiet "$base_ref^{commit}") || {',
            '  git cat-file -e "$want^{commit}" 2>/dev/null || { echo "no-base $base"; exit 0; }',
            '  sha="$want"',
            "}",
          ]),
      ...(input.localSha === undefined
        ? []
        : [
            `want=${word(input.localSha)}`,
            'if [ "$sha" != "$want" ]; then',
            // A fetch only moves origin's refs; the checkout's branches and files stay as they are.
            '  if ! git cat-file -e "$want^{commit}" 2>/dev/null; then',
            "    GIT_TERMINAL_PROMPT=0 git fetch -q origin >&2 || echo fetch-failed",
            "  fi",
            '  git cat-file -e "$want^{commit}" 2>/dev/null || { echo "stale $sha $base_ref"; exit 0; }',
            '  echo "moved $sha"',
            '  sha="$want"',
            "fi",
          ]),
      `git worktree add -q ${word(cwd)} -b ${word(input.branch)} "$sha" >&2 || exit 4`,
      'echo "made $sha $base_ref"',
      `if ! git -C ${word(cwd)} check-ignore -q .scratch/BRIEF.md; then`,
      '  exclude="$(git rev-parse --path-format=absolute --git-common-dir)/info/exclude"',
      '  mkdir -p "$(dirname "$exclude")"',
      '  if [ -s "$exclude" ] && [ -n "$(tail -c 1 "$exclude")" ]; then printf \'\\n\' >> "$exclude"; fi',
      "  printf '.scratch/\\n' >> \"$exclude\"",
      "  echo excluded",
      "fi",
    ].join("\n"),
    60,
  );
  const lines = out.split("\n");
  if (lines.includes("exists"))
    return yield* new Refused({ message: `${cwd} already exists on ${machine}` });
  if (lines.includes("branch-exists"))
    return yield* new Refused({
      message: `branch ${input.branch} already exists in ${input.checkout} on ${machine}`,
    });
  if (lines.includes("no-default"))
    return yield* new Refused({
      message: `cannot determine the default branch in ${input.checkout} on ${machine}; pass --base`,
    });
  const noBase = lines.find((line) => line.startsWith("no-base "));
  if (noBase !== undefined)
    return yield* new Refused({
      message: `${noBase.slice(8)} is not a commit in ${input.checkout} on ${machine}`,
    });
  const stale = lines.find((line) => line.startsWith("stale "))?.split(" ");
  if (stale !== undefined)
    return yield* new Refused({
      message: `${stale.slice(2).join(" ")} in ${input.checkout} on ${machine} is at ${stale[1]}, but the local base is ${input.localSha}, which ${machine} lacks ${lines.includes("fetch-failed") ? "and could not fetch from origin" : "even after a fetch"}; update the checkout on ${machine} (push the local base, or fetch it there), or pick another machine with --machine`,
    });
  const made = lines.find((line) => line.startsWith("made "))?.split(" ") ?? [];
  return {
    cwd,
    baseSha: made[1] ?? "",
    base: made.slice(2).join(" "),
    remoteSha: lines.find((line) => line.startsWith("moved "))?.slice(6),
    excluded: lines.includes("excluded"),
  };
});

/**
 * The main checkout a folder on another machine belongs to, read by git there.
 * @param machine Herdr machine name.
 * @param folder A worktree or checkout on that machine.
 * @returns Its main checkout's path there, or undefined when git does not know the folder.
 */
export const remoteMainCheckout = Effect.fn("remoteMainCheckout")(function* (
  machine: string,
  folder: string,
) {
  const out = yield* hc.execOn(
    machine,
    [
      UNSET_GIT,
      `git -C ${word(folder)} rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true`,
    ].join("\n"),
    30,
  );
  const common = out.trim();
  if (common === "") return undefined;
  return common.endsWith("/.git") ? common.slice(0, -"/.git".length) : common;
});

/**
 * Whether a folder exists on another machine.
 * @param machine Herdr machine name.
 * @param path Absolute path there.
 * @returns True when it is a folder there.
 */
export const remoteFolderExists = Effect.fn("remoteFolderExists")(function* (
  machine: string,
  path: string,
) {
  const out = yield* hc.execOn(machine, `if [ -d ${word(path)} ]; then echo present; fi`, 30);
  return out.split("\n").includes("present");
});

// The remote shell's exit code when the working folder is missing there: not git's 128, and paired
// with a marker line on stderr so a program's own exit code is never mistaken for it.
const MISSING_CWD_EXIT = 97;
const MISSING_CWD_MARKER = "coordinate: no working folder";

const Executed = Schema.Struct({
  code: Schema.NullOr(Schema.Number),
  stdout: Schema.String,
  stderr: Schema.String,
  timed_out: Schema.Boolean,
});

/**
 * A `Proc` that runs every program on another Herdr machine through `hc exec --on`, with the user's
 * login PATH there (read from `$SHELL -lc`, as `hc.execOn` and so `preflightRemote` do, since
 * `sh -l` reads no zsh profile and the core's own PATH can lack tools such as a mise shim), in the
 * given working folder there, with git's repository-location variables unset. `options.env` only
 * reaches the local `hc`: Herdr runs the program in the remote core's environment. Its
 * exit code and output come back exactly, so the git helpers judge a remote checkout as they judge
 * a local one. When the machine does not answer, or the working folder is missing there, the run
 * fails with a `SpawnError` saying which.
 * @param machine Herdr machine name.
 * @param local The `Proc` that runs `hc` here.
 * @returns The remote runner.
 */
export const remoteProc = (machine: string, local: Proc["Service"]): Proc["Service"] => ({
  run: (argv, options) =>
    Effect.gen(function* () {
      const timeoutS = Math.min(
        600,
        Math.max(1, Math.ceil((options?.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)),
      );
      const failed = (message: string) => new SpawnError({ argv: [...argv], message });
      const out = yield* local.run(
        [
          "hc",
          "exec",
          "--on",
          machine,
          "--json",
          "--timeout",
          String(timeoutS),
          "--",
          "sh",
          "-lc",
          `${hc.LOGIN_PATH_SCRIPT}\n${UNSET_GIT}; if [ -n "$1" ]; then cd "$1" 2>/dev/null || { echo '${MISSING_CWD_MARKER}' >&2; exit ${MISSING_CWD_EXIT}; }; fi; shift; exec "$@"`,
          "sh",
          options?.cwd ?? "",
          ...argv,
        ],
        { timeoutMs: (timeoutS + 10) * 1000, env: options?.env },
      );
      if (out.exitCode !== 0)
        return yield* failed(
          `hc exec on ${machine} failed: ${(out.stderr || out.stdout).trim().slice(0, 300)}`,
        );
      const parsed = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(Executed)(JSON.parse(out.stdout)),
        catch: () => failed(`hc exec on ${machine} printed no result`),
      });
      if (parsed.timed_out || parsed.code === null)
        return yield* failed(`${argv[0]} timed out on ${machine} after ${timeoutS}s`);
      const stderr = Buffer.from(parsed.stderr, "base64").toString("utf8");
      if (parsed.code === MISSING_CWD_EXIT && stderr.endsWith(`${MISSING_CWD_MARKER}\n`))
        return yield* failed(`working folder ${options?.cwd ?? ""} does not exist on ${machine}`);
      return {
        exitCode: parsed.code,
        stdout: Buffer.from(parsed.stdout, "base64").toString("utf8"),
        stderr,
      };
    }),
});

/**
 * Where a remote delegate appends its finding and notify lines: `OUTBOX.jsonl` in its scratch
 * folder on its own machine.
 * @param worktree The delegate's worktree on that machine.
 * @returns The absolute outbox path there.
 */
export const outboxPath = (worktree: string): string => `${worktree}/.scratch/OUTBOX.jsonl`;

/**
 * The brief a remote delegate reads: the coordinator's brief plus a Delegate outbox section that replaces
 * the coordinate CLI, which its machine does not have.
 * @param brief The brief's text.
 * @param machine The delegate's Herdr machine.
 * @param outbox Absolute outbox path there.
 * @returns The brief to write on that machine.
 */
const shellArg = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const remoteBrief = (
  brief: string,
  machine: string,
  outbox: string,
  helper: string,
  item?: string,
): string => {
  const helperArg = shellArg(helper);
  const outboxArg = shellArg(outbox);
  const fromArg = item === undefined ? "" : ` --from '${item}'`;
  return [
    brief.endsWith("\n") || brief === "" ? brief : `${brief}\n`,
    "## Delegate outbox",
    "",
    `This delegate runs on ${machine}, which has no coordinate CLI. Do not run \`coordinate finding add\` or \`coordinate notify\`: wherever this brief says to run one, use the installed helper at \`${helper}\` to create and validate a JSON object, then append it as one line to \`${outbox}\`, preserving earlier lines. Your coordinator's watcher reads the file and applies each line once.`,
    "",
    `- Write finding Markdown to a file with your file-writing tool, then create, validate and append a finding: \`detail_file=.scratch/finding-detail.md; line=$(bun ${helperArg} finding issue '<title>' --detail-file "$detail_file"${fromArg} --path '<path>') && bun ${helperArg} validate "$line" && printf '%s\\n' "$line" >> ${outboxArg}\`. Use kind \`issue\` or \`opportunity\`; \`from\` and \`path\` are optional. Backticks and shell substitutions in the Markdown are read literally from the file.`,
    `- Create then validate then append a notify: \`line=$(bun ${helperArg} notify "<name>: <status>, report at <absolute report path>") && bun ${helperArg} validate "$line" && printf '%s\\n' "$line" >> ${outboxArg}\`.`,
    `- The helper is self-contained at \`${helper}\`; it was copied into this worktree by the remote launch.`,
    "",
    `- The helper emits a finding record with \`type\` set to \`finding\`, \`kind\` set to \`issue\` or \`opportunity\`, a \`title\`, and the required \`detailMarkdown\`; \`from\` and \`path\` are optional. Write \`detailMarkdown\` as Markdown with ${FINDING_DETAIL_SHAPE}. Plain-text \`detail\` is deprecated, and a line without \`detailMarkdown\` is skipped.`,
    '- The notify: `{"type":"notify","text":"<name>: <status>, report at <absolute report path>"}`.',
    "",
  ].join("\n");
};
