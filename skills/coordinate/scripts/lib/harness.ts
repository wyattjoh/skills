/**
 * Delegate harnesses this fork supports.
 */
export type Harness = "pi" | "claude";

/**
 * The first-message prefix that invokes a user-invoked skill: `/name` in Claude Code,
 * `/skill:name` in pi.
 * @param harness Harness.
 * @param skill Skill name.
 * @returns The prefix.
 */
export const skillPrefix = (harness: Harness, skill: string): string =>
  harness === "pi" ? `/skill:${skill}` : `/${skill}`;

/**
 * What a new delegate is told first: read its brief, or run an installed skill with arguments. A
 * skill start may carry a brief too, for the boundary, stop points and report the skill does not know.
 * `wiki` is the WIKI.md listing the wiki pages that cover its work, when any do.
 */
export type DelegateFirstMessage =
  | { kind: "brief"; path: string; wiki?: string }
  | { kind: "skill"; skill: string; args: string; brief?: string; wiki?: string };

/**
 * What a new agent is told first: a delegate's message, or `coordinate` (args: the domain), which
 * starts a coordinator; only spawn uses it, never delegate.
 */
export type FirstMessage =
  | DelegateFirstMessage
  | { kind: "skill"; skill: "coordinate"; args: string };

/**
 * Render the first message.
 * @param harness Harness.
 * @param message Brief or skill.
 * @returns Text sent as the agent's initial prompt.
 */
export const firstMessage = (harness: Harness, message: FirstMessage): string => {
  const wiki =
    "wiki" in message && message.wiki
      ? `The wiki pages that cover this work are listed in ${message.wiki}; open the ones your task touches.`
      : "";
  if (message.kind === "brief")
    return [`Read ${message.path} and do what it says.`, wiki].filter(Boolean).join(" ");
  const brief =
    "brief" in message && message.brief
      ? `Also read ${message.brief} and follow its Boundary, Stop points and Report sections.`
      : "";
  return [skillPrefix(harness, message.skill), message.args.trim(), brief, wiki]
    .filter((part) => part !== "")
    .join(" ");
};

/**
 * How to start or resume one delegate.
 */
export type LaunchSpec = {
  harness: Harness;
  name: string;
  session: string;
  model: string | undefined;
  /**
   * pi `--thinking` level or Claude `--effort`.
   */
  effort: string | undefined;
  extraArgs: readonly string[];
  /** Whether this launch is a delegate whose question tool must be unavailable. */
  disableQuestionTool: boolean;
  /**
   * Initial prompt; undefined when resuming.
   */
  message: string | undefined;
  resume: boolean;
};

/**
 * Claude Code effort levels.
 */
export const CLAUDE_EFFORTS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * pi thinking levels.
 */
export const PI_THINKING: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * The agent's argv. pi's `--session-id` both creates and reopens a session in the folder;
 * Claude takes `--session-id` to start and `--resume` to reopen.
 * @param spec Launch spec.
 * @returns argv.
 */
export const agentArgv = (spec: LaunchSpec): string[] => {
  const model = spec.model ? ["--model", spec.model] : [];
  const message = spec.message === undefined ? [] : [spec.message];
  const questionTool =
    spec.disableQuestionTool && spec.harness === "pi"
      ? ["--exclude-tools", "ask_user_question"]
      : spec.disableQuestionTool
        ? ["--disallowedTools", "AskUserQuestion"]
        : [];
  if (spec.harness === "pi")
    return [
      "pi",
      ...questionTool,
      "--session-id",
      spec.session,
      "--name",
      spec.name,
      ...model,
      ...(spec.effort ? ["--thinking", spec.effort] : []),
      ...spec.extraArgs,
      ...message,
    ];
  return [
    "claude",
    ...questionTool,
    ...(spec.resume ? ["--resume", spec.session] : ["--session-id", spec.session]),
    "--name",
    spec.name,
    ...model,
    ...(spec.effort ? ["--effort", spec.effort] : []),
    ...spec.extraArgs,
    ...message,
  ];
};

/**
 * Use the user's login shell for PATH. Load the launch directory's environment when direnv is
 * installed, since `exec` skips the prompt hook. A direnv failure must not fall back to the agent.
 * @param shell Login shell path.
 * @param argv Agent argv.
 * @returns Wrapped argv.
 */
export const inLoginShell = (shell: string, argv: readonly string[]): string[] => {
  const posix = /\/(zsh|bash|sh|ksh|dash)$/.test(shell) ? shell : "/bin/sh";
  const launch =
    'if command -v direnv >/dev/null 2>&1; then exec direnv exec . "$@"; fi; exec "$@"';
  return [posix, "-lic", launch, posix, ...argv];
};

/**
 * The harness a terminal runs, from hc's app or program name.
 * @param app `status.app` or the listed agent program.
 * @returns The harness, or undefined for anything else.
 */
export const harnessOf = (app: string | undefined): Harness | undefined =>
  app === "pi" ? "pi" : app === "claude-code" || app === "claude" ? "claude" : undefined;
