import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Context, Effect, Schema } from "effect";
import { environment } from "./cli-runtime.ts";
import { cleanGitEnv, shellWord, UNSET_GIT } from "./git-env.ts";
import { LOGIN_PATH_SCRIPT } from "./herdr.ts";
import { Proc } from "./proc.ts";

const CHUNK = 1024 * 1024;
const MAX_BUNDLE = 1024 * 1024 * 1024;
const MAX_DURATION_MS = 300_000;

/** A seed could not be safely prepared, transferred, or imported. */
export class RemoteSeedError extends Schema.TaggedError<RemoteSeedError>()("RemoteSeedError", {
  message: Schema.String,
}) {}

/** Testable limits, which may only lower the production disk and time limits. */
export const RemoteSeedLimits = Context.Reference<{ bytes: number; durationMs: number }>(
  "coordinate/RemoteSeedLimits",
  { defaultValue: () => ({ bytes: MAX_BUNDLE, durationMs: MAX_DURATION_MS }) },
);

const failure = (cause: unknown) => new RemoteSeedError({ message: String(cause) });
const io = <A>(fn: () => Promise<A>) => Effect.tryPromise({ try: fn, catch: failure });

/**
 * Transfer commit histories without forge access, retaining each under
 * refs/coordinate/seeds/<full-oid>. Existing matching refs make retries idempotent. Never delete
 * a seed ref while any delegate may use that commit, including a concurrent or starting delegate.
 * When all such delegates have finished, an operator may run
 * `git update-ref -d refs/coordinate/seeds/<full-oid> <full-oid>` in the target checkout, with
 * launches and other cleanup coordinated externally. The expected old value prevents clobbering a
 * changed ref, but does not itself coordinate concurrent launches.
 *
 * Requires matching Git object formats, complete non-shallow source history, POSIX shell with
 * ulimit, base64, wc, and sha256sum or shasum on the target. Output files are limited to at most
 * 1 GiB during bundle creation, and the operation has a five-minute budget. Cleanup is best effort
 * on disconnect. Failed imports may leave objects or already-created seed refs; a lost success
 * reply is safe to retry. The source refs and worktree are not changed.
 * @param machine Herdr machine name.
 * @param checkout Absolute target checkout path.
 * @param repo Absolute source repository path.
 * @param commits Nonempty distinct full lowercase commit object IDs.
 * @returns An Effect requiring Proc, failing closed on transport or Git errors.
 */
export const seedRemoteCommits = Effect.fn("seedRemoteCommits")(function* (
  machine: string,
  checkout: string,
  repo: string,
  commits: readonly string[],
) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(machine) ||
    !isAbsolute(checkout) ||
    !isAbsolute(repo) ||
    checkout.includes("\0") ||
    repo.includes("\0") ||
    commits.length === 0 ||
    commits.length > 1024 ||
    commits.some((oid) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) ||
    new Set(commits).size !== commits.length
  )
    return yield* new RemoteSeedError({ message: "invalid seed inputs" });
  const limits = yield* RemoteSeedLimits;
  if (
    !Number.isSafeInteger(limits.bytes) ||
    limits.bytes < 1024 ||
    limits.bytes > MAX_BUNDLE ||
    !Number.isSafeInteger(limits.durationMs) ||
    limits.durationMs < 1 ||
    limits.durationMs > MAX_DURATION_MS
  )
    return yield* new RemoteSeedError({ message: "invalid seed limits" });
  const proc = yield* Proc;
  const env = {
    ...cleanGitEnv(yield* environment),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const deadline = performance.now() + limits.durationMs;
  const remaining = () => Math.max(1, Math.floor(deadline - performance.now()));
  const run = (argv: string[], stdin?: string, cleanupBudget?: number) =>
    Effect.gen(function* () {
      const timeoutMs = cleanupBudget ?? remaining();
      const result = yield* proc
        .run(argv, { env, stdin, timeoutMs })
        .pipe(Effect.mapError(failure));
      if (result.exitCode !== 0)
        return yield* new RemoteSeedError({
          message: `${argv[0]} failed (${result.exitCode}): ${result.stderr.slice(0, 4096)}`,
        });
      return result.stdout;
    });
  const git = (args: string[]) => run(["git", "-C", repo, ...args]);
  const remote = (script: string, stdin?: string, cleanupBudget?: number) =>
    Effect.gen(function* () {
      const timeoutMs = cleanupBudget ?? remaining();
      return yield* run(
        [
          "hc",
          "exec",
          "--on",
          machine,
          "--timeout",
          String(Math.max(1, Math.ceil(timeoutMs / 1000))),
          ...(stdin === undefined ? [] : ["--stdin"]),
          "--",
          "sh",
          "-c",
          `${LOGIN_PATH_SCRIPT}\nexec /bin/sh -c "$1"`,
          "sh",
          `${UNSET_GIT}; unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM; export GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0; ${script}`,
        ],
        stdin,
        timeoutMs,
      );
    });
  const work = Effect.gen(function* () {
    const format = (yield* git(["rev-parse", "--show-object-format"])).trim();
    if (
      (format !== "sha1" && format !== "sha256") ||
      commits.some((oid) => oid.length !== (format === "sha1" ? 40 : 64))
    )
      return yield* new RemoteSeedError({ message: "invalid source object format or commit IDs" });
    if ((yield* git(["rev-parse", "--is-shallow-repository"])).trim() !== "false")
      return yield* new RemoteSeedError({ message: "shallow source repositories are unsupported" });
    for (const oid of commits) {
      const type = (yield* git(["cat-file", "-t", oid])).trim();
      if (type !== "commit") return yield* new RemoteSeedError({ message: `not a commit: ${oid}` });
    }
    const targetFormat = yield* remote(
      `git -C ${shellWord(checkout)} rev-parse --show-object-format`,
    );
    if (targetFormat !== `${format}\n`)
      return yield* new RemoteSeedError({
        message: "target object format mismatch or malformed result",
      });
    const refs = commits.map((oid) => `refs/coordinate/seeds/${oid}`);
    const readRefs = Effect.gen(function* () {
      const script = [
        `cd ${shellWord(checkout)} || exit 1`,
        ...refs.flatMap((ref, i) => [
          `if git symbolic-ref -q ${ref} >/dev/null; then exit 10; fi`,
          `value=$(git rev-parse --verify --quiet ${ref}); status=$?`,
          `if [ "$status" = 0 ]; then [ "$value" = ${commits[i]} ] || exit 11; [ "$(git cat-file -t "$value")" = commit ] || exit 12; printf 'present ${commits[i]}\\n'; elif [ "$status" = 1 ]; then printf 'missing ${commits[i]}\\n'; else exit 13; fi`,
        ]),
      ].join("\n");
      const output = yield* remote(script);
      const lines = output.split("\n");
      if (
        lines.pop() !== "" ||
        lines.length !== commits.length ||
        lines.some(
          (line, i) => line !== `present ${commits[i]}` && line !== `missing ${commits[i]}`,
        )
      )
        return yield* new RemoteSeedError({ message: "malformed target refs result" });
      return lines.map((line) => line.startsWith("present "));
    });
    const present = yield* readRefs;
    if (present.every(Boolean)) return;
    const missing = commits.filter((_, i) => !present[i]);
    const objectsPath = (yield* git(["rev-parse", "--git-path", "objects"])).trim();
    if (!objectsPath || objectsPath.includes("\n"))
      return yield* new RemoteSeedError({ message: "invalid objects path" });
    const objects = yield* io(() => realpath(resolve(repo, objectsPath)));
    const local = yield* io(() => mkdtemp(join(tmpdir(), "coordinate-seed-")));
    yield* Effect.gen(function* () {
      const bare = join(local, "repo.git");
      yield* run(["git", "init", "--bare", `--object-format=${format}`, "-q", bare]);
      yield* io(() =>
        writeFile(join(bare, "objects", "info", "alternates"), `${objects}\n`, { mode: 0o600 }),
      );
      const missingRefs = missing.map((oid) => `refs/coordinate/seeds/${oid}`);
      for (let i = 0; i < missing.length; i++)
        yield* run(["git", `--git-dir=${bare}`, "update-ref", missingRefs[i]!, missing[i]!]);
      const bundle = join(local, "seed.bundle");
      // POSIX specifies 512-byte blocks; some shells use 1024. Dividing by 1024 is safe on both.
      yield* run([
        "sh",
        "-c",
        `ulimit -f ${Math.floor(limits.bytes / 1024)} || exit 1; exec "$@"`,
        "sh",
        "git",
        `--git-dir=${bare}`,
        "bundle",
        "create",
        "-q",
        bundle,
        ...missingRefs,
      ]);
      const size = (yield* io(() => stat(bundle))).size;
      if (!Number.isSafeInteger(size) || size <= 0 || size > limits.bytes)
        return yield* new RemoteSeedError({ message: "bundle size outside permitted range" });
      const sha = yield* io(async () => {
        const hash = createHash("sha256");
        for await (const part of createReadStream(bundle, { highWaterMark: CHUNK }))
          hash.update(part);
        return hash.digest("hex");
      });
      const id = randomBytes(16).toString("hex");
      const qdir = shellWord(`/tmp/coordinate-seed-${id}`);
      const marker = randomBytes(32).toString("hex");
      const operation = Effect.gen(function* () {
        const made = yield* remote(
          `umask 077; mkdir ${qdir} && printf %s ${marker} > ${qdir}/owner && printf 'ok\\n'`,
        );
        if (made !== "ok\n")
          return yield* new RemoteSeedError({ message: "malformed remote directory result" });
        const file = yield* io(() => open(bundle, "r"));
        yield* Effect.gen(function* () {
          const buffer = Buffer.alloc(CHUNK);
          for (let offset = 0; offset < size;) {
            const { bytesRead } = yield* io(() =>
              file.read(buffer, 0, Math.min(CHUNK, size - offset), offset),
            );
            if (bytesRead === 0)
              return yield* new RemoteSeedError({ message: "bundle truncated locally" });
            const result = yield* remote(
              `base64 -d >> ${qdir}/seed.bundle && printf 'ok\\n'`,
              buffer.subarray(0, bytesRead).toString("base64"),
            );
            if (result !== "ok\n")
              return yield* new RemoteSeedError({ message: "malformed chunk result" });
            offset += bytesRead;
          }
        }).pipe(Effect.ensuring(Effect.promise(() => file.close())));
        const updates = [
          "start",
          ...refs.map((ref, i) => `${present[i] ? "verify" : "create"} ${ref} ${commits[i]}`),
          "prepare",
          "commit",
          "",
        ].join("\n");
        const script = [
          `cd ${shellWord(checkout)} || exit 1`,
          `file=${qdir}/seed.bundle`,
          `[ "$(wc -c < "$file" | tr -d '[:space:]')" = ${size} ] || exit 2`,
          `sha=$({ sha256sum "$file" 2>/dev/null || shasum -a 256 "$file"; } | cut -d ' ' -f 1)`,
          `[ "$sha" = ${sha} ] || exit 3`,
          'git bundle verify "$file" >/dev/null 2>&1 || exit 4',
          'git bundle unbundle "$file" >/dev/null || exit 5',
          `printf %s ${shellWord(updates)} | git -c core.hooksPath=/dev/null update-ref --no-deref --stdin >/dev/null || exit 6`,
          "printf 'ok\\n'",
        ].join("\n");
        const imported = yield* remote(script).pipe(
          Effect.map((value) => ({ value, error: undefined })),
          Effect.catch((error) => Effect.succeed({ value: undefined, error })),
        );
        if (imported.error !== undefined) {
          // A concurrent identical transaction may have won. Accept only if all refs now match.
          const after = yield* readRefs;
          if (after.every(Boolean)) return;
          return yield* imported.error;
        }
        if (imported.value !== "ok\n")
          return yield* new RemoteSeedError({ message: "malformed import result" });
      });
      yield* operation.pipe(
        Effect.ensuring(
          remote(
            `[ "$(cat ${qdir}/owner 2>/dev/null)" = ${marker} ] && rm -rf ${qdir} || :`,
            undefined,
            5_000,
          ).pipe(
            Effect.timeoutOrElse({ duration: 5_000, orElse: () => Effect.void }),
            Effect.ignore,
          ),
        ),
      );
    }).pipe(Effect.ensuring(Effect.promise(() => rm(local, { recursive: true, force: true }))));
  });
  yield* work.pipe(
    Effect.timeoutOrElse({
      duration: limits.durationMs,
      orElse: () => Effect.fail(new RemoteSeedError({ message: "seed operation timed out" })),
    }),
  );
});
