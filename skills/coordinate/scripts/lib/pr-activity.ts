import { Effect, Schema } from "effect";
import type { Config, ForgeKind } from "./config.ts";
import { forgeKind, type PullRequest } from "./forge.ts";
import { Proc } from "./proc.ts";

/** A canonical, explicit pull request identity. */
export type PrRef = { host: string; slug: string; number: number; key: string };
/** Metadata for one submitted activity, without its body. */
export type PrActivity = {
  kind: "review" | "conversation-comment" | "review-comment";
  id: string;
  author: string;
  url: string;
  at: string;
  reviewState?: string;
};
/** A read could not establish a complete, valid result. */
export class PrActivityError extends Schema.TaggedError<PrActivityError>()("PrActivityError", {
  ref: Schema.String,
  message: Schema.String,
}) {}

/**
 * Parse an explicit host/owner/repository#number identity. Hosts are case insensitive;
 * repository spelling is preserved because forge installations may treat it differently.
 * @param input Explicit PR identity, not a URL.
 * @returns Canonical identity, or undefined for invalid input.
 */
export const parsePrRef = (input: string): PrRef | undefined => {
  const m =
    /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)#([1-9][0-9]*)$/i.exec(
      input.trim(),
    );
  if (
    !m ||
    !m[1] ||
    !m[2] ||
    !m[3] ||
    !m[4] ||
    m[1].includes("..") ||
    [m[2], m[3]].some((s) => s === "." || s === "..")
  )
    return undefined;
  const number = Number(m[4]);
  if (!Number.isSafeInteger(number)) return undefined;
  const host = m[1].toLowerCase();
  const slug = `${m[2]}/${m[3]}`;
  return { host, slug, number, key: `${host}/${slug}#${number}` };
};

/**
 * Classify forge output instead of copying untrusted text, which may contain credentials or bodies.
 * @param diagnostic Combined stderr and stdout of a failed forge command.
 * @returns A fixed description of the failure.
 */
export const forgeFailureDetail = (diagnostic: string): string =>
  /HTTP 401\b|bad credentials|not logged in|gh auth login|auth\.(?:required|missing|unauthorized)/i.test(
    diagnostic,
  )
    ? "authentication required or rejected"
    : /HTTP 404\b|not found|api\.operation_not_advertised/i.test(diagnostic)
      ? "not found, inaccessible, or API operation not advertised"
      : /HTTP 429\b|rate limit/i.test(diagnostic)
        ? "rate limited"
        : /HTTP 403\b|forbidden|permission denied/i.test(diagnostic)
          ? "access forbidden"
          : /timed?\s*out|timeout/i.test(diagnostic)
            ? "request timed out"
            : "unclassified failure";

/** The status half of a PR snapshot. */
export type PrStatus = Pick<PullRequest, "state" | "checks" | "review" | "url"> & {
  /** Whether the PR is a draft; absent when the forge did not say (older baselines never have it). */
  draft?: boolean | undefined;
  /** The PR's title; absent when the forge did not say (older baselines never have it). Display only: a change never emits an event. */
  title?: string | undefined;
};

type Obj = Record<string, unknown>;
export const obj = (value: unknown): Obj => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected object");
  return value as Obj;
};
const text = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0) throw new Error("expected nonempty string");
  return value;
};
const id = (value: unknown): string => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("invalid id");
  return String(value);
};
export const link = (value: unknown, ref: PrRef, forge: ForgeKind): string => {
  const raw = text(value);
  if (
    [...raw].some((char) => {
      const code = char.codePointAt(0)!;
      return (
        code < 32 ||
        (code >= 127 && code <= 159) ||
        (code >= 0x200b && code <= 0x200f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    })
  )
    throw new Error("invalid URL");
  if (/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw)) throw new Error("encoded URL control");
  const url = new URL(raw);
  const [owner, repo] = ref.slug.split("/");
  const prefix = `/${owner}/${repo}/`;
  const routes =
    forge === "github"
      ? [`${prefix}pull/${ref.number}`, `${prefix}issues/${ref.number}`]
      : [`${prefix}pulls/${ref.number}`, `${prefix}issues/${ref.number}`];
  const pathname = forge === "github" ? url.pathname.toLowerCase() : url.pathname;
  if (
    url.protocol !== "https:" ||
    url.hostname !== ref.host ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    !routes.some((route) => (forge === "github" ? route.toLowerCase() : route) === pathname)
  )
    throw new Error("invalid URL provenance");
  return raw;
};
export const normalize = (
  value: unknown,
  kind: PrActivity["kind"],
  forge: ForgeKind,
  ref: PrRef,
): PrActivity | undefined => {
  const row = obj(value);
  const rawState = kind === "review" ? text(row.state).toUpperCase() : undefined;
  const state =
    forge === "forgejo" && rawState === "COMMENT"
      ? "COMMENTED"
      : forge === "forgejo" && rawState === "REQUEST_CHANGES"
        ? "CHANGES_REQUESTED"
        : rawState;
  if (state === "PENDING") return undefined;
  if (state && !["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"].includes(state))
    throw new Error("unknown review state");
  const at = text(kind === "review" ? row.submitted_at : row.created_at);
  if (!Number.isFinite(Date.parse(at))) throw new Error("invalid timestamp");
  const author = row.user === null ? "[deleted]" : text(obj(row.user).login);
  if (
    author !== "[deleted]" &&
    (author.length > 100 || !/^[a-z0-9][a-z0-9_.-]*(?:\[bot\])?$/i.test(author))
  )
    throw new Error("invalid author");
  return {
    kind,
    id: id(row.id),
    author,
    url: link(row.html_url, ref, forge),
    at,
    ...(state ? { reviewState: state } : {}),
  };
};

/** What a caller already knows about a PR, so `readPr` can skip requests. */
export type ReadPrOptions = {
  /** Status (and change fingerprint) read by a batched query: skips the GitHub status request. */
  known?: { status: PrStatus; fingerprint: string } | undefined;
  /** The fingerprint of the last full read: activity lists are skipped while it still matches. */
  since?: string | undefined;
};

/**
 * Read a PR and return its status and, unless `options.since` still matches its change fingerprint,
 * all provably available activity metadata.
 * @param config Forge host configuration.
 * @param ref Canonical PR identity.
 * @returns A complete snapshot or a typed failure; no partial snapshot is returned.
 */
export const readPr = Effect.fn("readPr")(function* (
  config: Pick<Config, "forges">,
  ref: PrRef,
  options: ReadPrOptions = {},
) {
  const parsed = parsePrRef(ref.key);
  const fail = (message: string) => new PrActivityError({ ref: ref.key, message });
  if (
    !parsed ||
    parsed.host !== ref.host ||
    parsed.slug !== ref.slug ||
    parsed.number !== ref.number
  )
    return yield* fail("invalid PR identity");
  const kind = yield* forgeKind(ref.host, config.forges).pipe(
    Effect.mapError((e) => fail(e.message)),
  );
  const proc = yield* Proc;
  const run = (argv: string[]) =>
    proc.run(argv, { timeoutMs: 60_000 }).pipe(
      Effect.mapError((e) =>
        fail(e.timedOut ? "forge command timed out" : "forge command could not start"),
      ),
      Effect.flatMap((out) => {
        if (out.exitCode === 0) return Effect.succeed(out.stdout);
        const detail = forgeFailureDetail(`${out.stderr}\n${out.stdout}`);
        return Effect.fail(fail(`forge command failed (exit ${out.exitCode}): ${detail}`));
      }),
    );
  const decode = <A>(f: () => A) =>
    Effect.try({ try: f, catch: () => fail("malformed or incomplete forge response") });
  const base = `repos/${ref.slug}`;
  const fj = (path: string, page?: number) =>
    Effect.gen(function* () {
      const output = yield* run([
        "forgejo",
        "--agent",
        "api",
        `/${path}`,
        "--host",
        ref.host,
        "--method",
        "GET",
        "--include",
        ...(page === undefined ? [] : ["--page", String(page), "--limit", "100"]),
      ]);
      return yield* decode(() => {
        const env = obj(JSON.parse(output));
        const result = obj(env.result);
        if (
          env.status !== "success" ||
          typeof result.status !== "number" ||
          !Number.isInteger(result.status) ||
          result.status < 100 ||
          result.status > 599 ||
          result.truncated === true
        )
          throw new Error("failed response");
        return { body: result.body, headers: obj(result.headers), status: result.status };
      }).pipe(
        Effect.flatMap((result) =>
          result.status >= 200 && result.status < 300
            ? Effect.succeed(result)
            : Effect.fail(fail(`Forgejo API returned HTTP ${result.status}`)),
        ),
      );
    });
  const gh = (path: string) =>
    run(["gh", "api", "--hostname", ref.host, "--method", "GET", "--include", path]);
  const ghScan = (path: string) =>
    Effect.gen(function* () {
      const rows: unknown[] = [];
      for (let page = 1; page <= 20; page++) {
        const raw = yield* gh(`${path}?per_page=100&page=${page}`);
        const result = yield* decode(() => {
          const split = raw.search(/\r?\n\r?\n/);
          if (split < 0) throw new Error("missing headers");
          const headers = raw.slice(0, split);
          if (!/^HTTP\/\S+ 2\d\d\b/.test(headers)) throw new Error("bad HTTP status");
          const body: unknown = JSON.parse(raw.slice(split).trim());
          if (!Array.isArray(body)) throw new Error("expected array");
          return { body, next: /(?:^|\n)link:\s*[^\n]*rel="next"/i.test(headers) };
        });
        rows.push(...result.body);
        if (!result.next) return { rows, paginated: page > 1 };
      }
      return yield* fail("GitHub pagination exceeded 20 pages");
    });
  const reconcile = (
    scan: () => Effect.Effect<{ rows: unknown[]; paginated: boolean }, PrActivityError, Proc>,
  ) =>
    Effect.gen(function* () {
      let previous: string | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = yield* scan();
        const fingerprint = yield* decode(() =>
          JSON.stringify(result.rows.map((item) => id(obj(item).id))),
        );
        if (attempt === 0 && !result.paginated) return result.rows;
        if (fingerprint === previous) return result.rows;
        previous = fingerprint;
      }
      return yield* fail("forge collection changed during pagination; retry required");
    });
  const ghPages = (path: string) => reconcile(() => ghScan(path));
  const fjScan = (path: string, expected?: number) =>
    Effect.gen(function* () {
      const rows: unknown[] = [];
      const seen = new Set<string>();
      let initialTotal: number | undefined;
      for (let page = 1; page <= 20; page++) {
        const result = yield* fj(path, page);
        const count = yield* Effect.try({
          try: () => {
            if (!Array.isArray(result.body)) throw new Error("expected array");
            for (const item of result.body) {
              const key = id(obj(item).id);
              if (seen.has(key)) throw new Error("repeated item across pages");
              seen.add(key);
              rows.push(item);
            }
            const rawTotal = Object.entries(result.headers).find(
              ([key]) => key.toLowerCase() === "x-total-count",
            )?.[1];
            const total =
              expected ??
              (typeof rawTotal === "string" && /^\d+$/.test(rawTotal)
                ? Number(rawTotal)
                : undefined);
            if (
              total === undefined ||
              !Number.isSafeInteger(total) ||
              total < rows.length ||
              (initialTotal !== undefined && initialTotal !== total)
            )
              throw new Error("missing or inconsistent total");
            initialTotal = total;
            return total;
          },
          catch: () =>
            fail(
              "Forgejo collection incomplete: missing totals, repeated items, or inconsistent pagination",
            ),
        });
        if (rows.length === count) return { rows, paginated: page > 1 };
        if ((result.body as unknown[]).length === 0)
          return yield* fail(
            "Forgejo collection incomplete: pagination unsupported or ended early",
          );
      }
      return yield* fail("Forgejo pagination exceeded 20 pages");
    });
  const fjCollection = (path: string, expected?: number) => reconcile(() => fjScan(path, expected));
  let status: PrStatus;
  let fingerprint: string | undefined;
  const unchanged = () =>
    options.since !== undefined && fingerprint !== undefined && fingerprint === options.since;
  let reviews: unknown[];
  let comments: unknown[];
  let inline: unknown[] = [];
  if (kind === "github") {
    if (options.known !== undefined) {
      status = options.known.status;
      fingerprint = options.known.fingerprint;
    } else {
      const raw = yield* run([
        "gh",
        "pr",
        "view",
        String(ref.number),
        "-R",
        `${ref.host}/${ref.slug}`,
        "--json",
        "state,url,reviewDecision,statusCheckRollup,isDraft,title",
      ]);
      status = yield* decode((): PrStatus => {
        const p = obj(JSON.parse(raw));
        if (
          !["OPEN", "CLOSED", "MERGED"].includes(String(p.state)) ||
          (p.statusCheckRollup != null && !Array.isArray(p.statusCheckRollup)) ||
          (p.reviewDecision != null &&
            (typeof p.reviewDecision !== "string" ||
              !["", "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(p.reviewDecision)))
        )
          throw new Error("invalid status");
        const checks = (p.statusCheckRollup ?? []).map(obj);
        for (const check of checks) {
          for (const field of ["conclusion", "state", "status"]) {
            if (check[field] != null && typeof check[field] !== "string")
              throw new Error("invalid check field");
          }
          const checkStatus =
            typeof check.status === "string" ? check.status.toUpperCase() : undefined;
          const state = typeof check.state === "string" ? check.state.toUpperCase() : undefined;
          const conclusion =
            typeof check.conclusion === "string" ? check.conclusion.toUpperCase() : undefined;
          if (
            checkStatus !== undefined &&
            !["QUEUED", "IN_PROGRESS", "COMPLETED", "WAITING", "REQUESTED", "PENDING"].includes(
              checkStatus,
            )
          )
            throw new Error("unknown check status");
          if (
            state !== undefined &&
            !["EXPECTED", "ERROR", "FAILURE", "PENDING", "SUCCESS"].includes(state)
          )
            throw new Error("unknown check state");
          if (
            conclusion !== undefined &&
            conclusion !== "" &&
            ![
              "SUCCESS",
              "FAILURE",
              "NEUTRAL",
              "CANCELLED",
              "SKIPPED",
              "TIMED_OUT",
              "ACTION_REQUIRED",
              "STARTUP_FAILURE",
              "STALE",
            ].includes(conclusion)
          )
            throw new Error("unknown check conclusion");
          if (!checkStatus && !state) throw new Error("missing check status");
          if (checkStatus === "COMPLETED" && !conclusion && !state)
            throw new Error("missing conclusion");
        }
        const states = checks.map((c) => String(c.conclusion || c.state || "").toUpperCase());
        return {
          state: String(p.state).toLowerCase() as PullRequest["state"],
          url: link(p.url, ref, kind),
          ...(typeof p.isDraft === "boolean" ? { draft: p.isDraft } : {}),
          ...(typeof p.title === "string" && p.title !== "" ? { title: p.title } : {}),
          review:
            p.reviewDecision === "APPROVED"
              ? "approved"
              : p.reviewDecision === "CHANGES_REQUESTED"
                ? "changes_requested"
                : "none",
          checks:
            checks.length === 0
              ? "none"
              : states.some((s) =>
                    [
                      "FAILURE",
                      "ERROR",
                      "TIMED_OUT",
                      "CANCELLED",
                      "ACTION_REQUIRED",
                      "STARTUP_FAILURE",
                      "STALE",
                    ].includes(s),
                  )
                ? "fail"
                : checks.some(
                      (c) => String(c.status ?? "COMPLETED").toUpperCase() !== "COMPLETED",
                    ) || states.some((s) => s === "PENDING" || s === "EXPECTED" || s === "")
                  ? "pending"
                  : "pass",
        };
      });
    }
    if (unchanged()) return { status, fingerprint, activities: undefined };
    reviews = yield* ghPages(`${base}/pulls/${ref.number}/reviews`);
    comments = yield* ghPages(`${base}/issues/${ref.number}/comments`);
    inline = yield* ghPages(`${base}/pulls/${ref.number}/comments`);
    inline = yield* decode(() => {
      const states = new Map(reviews.map((r) => [id(obj(r).id), text(obj(r).state).toUpperCase()]));
      return inline.filter((comment) => {
        const parent = obj(comment).pull_request_review_id;
        if (parent == null) return true;
        return states.get(id(parent)) !== "PENDING";
      });
    });
  } else {
    const response = yield* fj(`${base}/pulls/${ref.number}`);
    status = yield* decode((): PrStatus => {
      const p = obj(response.body);
      if (!["open", "closed"].includes(String(p.state)) || typeof p.merged !== "boolean")
        throw new Error("invalid status");
      return {
        state: p.merged ? "merged" : (p.state as "open" | "closed"),
        url: link(p.html_url, ref, kind),
        ...(typeof p.draft === "boolean" ? { draft: p.draft } : {}),
        ...(typeof p.title === "string" && p.title !== "" ? { title: p.title } : {}),
        checks: "unknown",
        review: "none",
      };
    });
    fingerprint = yield* decode(() => {
      const p = obj(response.body);
      return typeof p.updated_at === "string" &&
        Number.isSafeInteger(p.comments) &&
        Number.isSafeInteger(p.review_comments)
        ? `${p.updated_at}|${p.comments}|${p.review_comments}`
        : undefined;
    });
    if (unchanged()) return { status, fingerprint, activities: undefined };
    reviews = yield* fjCollection(`${base}/pulls/${ref.number}/reviews`);
    comments = yield* fjCollection(`${base}/issues/${ref.number}/comments`);
    for (const review of reviews) {
      const r = yield* decode(() => {
        const row = obj(review);
        const count = row.comments_count;
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
          throw new Error("missing comment count");
        return { id: id(row.id), count, state: text(row.state).toUpperCase() };
      });
      if (r.state === "PENDING") continue;
      inline.push(
        ...(yield* fjCollection(`${base}/pulls/${ref.number}/reviews/${r.id}/comments`, r.count)),
      );
    }
  }
  const activities = yield* decode(() => {
    const result = [
      ...reviews.map((r) => normalize(r, "review", kind, ref)),
      ...comments.map((r) => normalize(r, "conversation-comment", kind, ref)),
      ...inline.map((r) => normalize(r, "review-comment", kind, ref)),
    ].filter((a): a is PrActivity => a !== undefined);
    const keys = result.map((a) => `${a.kind}:${a.id}`);
    if (new Set(keys).size !== keys.length) throw new Error("duplicate activity");
    return result;
  });
  return { status, fingerprint, activities };
});

/**
 * Read a PR directly and return status and all provably available activity metadata.
 * @param config Forge host configuration.
 * @param ref Canonical PR identity.
 * @returns A complete snapshot or a typed failure; no partial snapshot is returned.
 */
export const fetchPrActivity = Effect.fn("fetchPrActivity")(function* (
  config: Pick<Config, "forges">,
  ref: PrRef,
) {
  const { status, activities } = yield* readPr(config, ref);
  return { status, activities: activities! };
});
