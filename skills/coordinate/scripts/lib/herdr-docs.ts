import { Context, Effect, Layer, Schema } from "effect";
import { environment } from "./cli-runtime.ts";
import { herdr } from "./herdr.ts";
import { Proc, resolveHc } from "./proc.ts";

/**
 * The most serialized JSON a Herdr document may hold.
 */
export const DOC_LIMIT_BYTES = 1024 * 1024;

/**
 * The longest document name Herdr accepts.
 */
export const DOC_NAME_LIMIT = 32;

/**
 * Why Herdr would refuse a document name, or undefined when it accepts it: 1-32 of a-z, 0-9, `-`,
 * `_` and `.`, starting with a letter or digit, and not shaped like a terminal id (`t7`).
 * @param name Document name.
 * @returns The reason, or undefined.
 */
export const docNameProblem = (name: string): string | undefined => {
  if (name.length > DOC_NAME_LIMIT)
    return `${name} is ${name.length} characters, over Herdr's ${DOC_NAME_LIMIT}-character document name limit`;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name))
    return `${name} is not a Herdr document name (a-z 0-9 - _ . starting with a letter or digit)`;
  if (/^t[0-9a-z]+$/.test(name)) return `${name} is shaped like a Herdr terminal id`;
  return undefined;
};

/**
 * One document call over `hc connect`. `on` names the machine that holds the document; leave it
 * out for this core.
 */
export type DocRequest =
  | { method: "doc.get"; params: { name: string; on?: string } }
  | { method: "doc.set"; params: { name: string; value: unknown; version: number; on?: string } };

/**
 * A call's reply: its result, or herdr-core's error kind (`conflict`, `invalid_params`,
 * `unavailable`, `machine_unknown`, ...) and message.
 */
export type DocReply = { ok: true; result: unknown } | { ok: false; kind: string; message: string };

/**
 * `hc connect` could not be run or gave no usable reply (not running, timed out, garbled output).
 */
export class DocUnreachable extends Schema.TaggedError<DocUnreachable>()("DocUnreachable", {
  message: Schema.String,
}) {}

/**
 * Send document calls and receive one reply per call, in order.
 */
export type DocTransport = (
  requests: readonly DocRequest[],
) => Effect.Effect<DocReply[], DocUnreachable>;

// An unreachable machine takes a few seconds for ssh to give up; allow for it.
const CONNECT_TIMEOUT_MS = 30_000;

const Reply = Schema.Struct({
  id: Schema.Number,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(
    Schema.Struct({
      message: Schema.optionalKey(Schema.String),
      data: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ kind: Schema.optionalKey(Schema.String) })),
      ),
    }),
  ),
});

/**
 * Parse `hc connect`'s reply lines into one reply per request id.
 * @param text stdout.
 * @param count How many requests were sent (ids 1 to count).
 * @returns Replies in request order.
 */
export const parseDocReplies = (
  text: string,
  count: number,
): Effect.Effect<DocReply[], DocUnreachable> =>
  Effect.try({
    try: () => {
      const byId = new Map<number, DocReply>();
      for (const line of text.split("\n")) {
        if (line.trim() === "") continue;
        const reply = Schema.decodeUnknownSync(Reply)(JSON.parse(line));
        byId.set(
          reply.id,
          reply.error === undefined
            ? { ok: true, result: reply.result }
            : {
                ok: false,
                kind: reply.error.data?.kind ?? "error",
                message: reply.error.message ?? "herdr-core error",
              },
        );
      }
      return Array.from({ length: count }, (_, index) => {
        const reply = byId.get(index + 1);
        if (reply === undefined)
          throw new Error(`hc connect gave no reply to request ${index + 1}`);
        return reply;
      });
    },
    catch: (cause) =>
      new DocUnreachable({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });

/**
 * The real transport: one `hc connect` process per batch, run through `proc`, one JSON-RPC
 * request per line, closed when stdin ends.
 * @param proc Runs `hc connect`.
 * @returns The transport.
 */
export const hcConnectTransport =
  (proc: Proc["Service"]): DocTransport =>
  (requests) =>
    Effect.gen(function* () {
      const input = requests
        .map((request, index) => JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...request }))
        .map((line) => `${line}\n`)
        .join("");
      const out = yield* herdr(["hc", "connect"], CONNECT_TIMEOUT_MS, input).pipe(
        Effect.mapError((error) => new DocUnreachable({ message: error.message })),
        Effect.provideService(Proc, proc),
      );
      return yield* parseDocReplies(out, requests.length);
    });

/**
 * A subscription to document changes on this core.
 */
export type DocSubscription = {
  /**
   * Resolves true once herdr-core accepted the subscription, false when it refused or the
   * connection ended first.
   */
  ready: Promise<boolean>;
  /**
   * End the subscription.
   */
  close: () => void;
};

/**
 * Subscribe to changes of documents on this core: `onChange` gets the name and new version of
 * each document set (or deleted) whose name matches a pattern (a trailing `*` matches a prefix). Herdr cannot
 * subscribe to another machine's documents.
 */
export type DocSubscriber = (
  patterns: readonly string[],
  onChange: (name: string, version: number) => void,
) => DocSubscription;

const SubscriptionLine = Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  method: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
  params: Schema.optionalKey(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      data: Schema.optionalKey(
        Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          version: Schema.optionalKey(Schema.Number),
        }),
      ),
    }),
  ),
});

/**
 * Parse one line of a subscription connection.
 * @param line A JSON-RPC line from `hc connect`.
 * @returns The subscribe reply (accepted or refused), a changed document's name and version, or
 *   nothing for heartbeats and lines it cannot read.
 */
export const subscriptionLine = (
  line: string,
): { reply: boolean } | { changed: string; version: number } | undefined => {
  try {
    const parsed = Schema.decodeUnknownSync(SubscriptionLine)(JSON.parse(line));
    if (parsed.id === 1) return { reply: parsed.error === undefined };
    const name = parsed.params?.data?.name;
    const version = parsed.params?.data?.version;
    if (
      parsed.method === "event" &&
      parsed.params?.type === "doc" &&
      name !== undefined &&
      version !== undefined
    )
      return { changed: name, version };
    return undefined;
  } catch {
    return undefined;
  }
};

const ignoreSettle = (_accepted: boolean): void => {};

/**
 * The real subscriber: its own long-lived `hc connect` process (a subscribed connection carries
 * only notifications), sending `events.subscribe` with the patterns and reading doc events until
 * closed. A refusal or an ended connection only stops the notices; nothing is retried. It streams
 * for as long as the subscription lasts, so it spawns directly rather than through `Proc`, which
 * runs a program to completion.
 * @param env The environment `hc connect` runs with.
 * @returns The subscriber.
 */
export const hcConnectSubscriber =
  (env: Record<string, string | undefined>): DocSubscriber =>
  (patterns, onChange) => {
    let settle: (accepted: boolean) => void = ignoreSettle;
    const ready = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      child = Bun.spawn(resolveHc(["hc", "connect"], env), {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env,
      });
    } catch {
      settle(false);
      return { ready, close: () => {} };
    }
    const connection = child;
    const stdin = connection.stdin as import("bun").FileSink;
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events.subscribe", params: { docs: patterns } })}\n`,
    );
    stdin.flush();
    void (async () => {
      let buffered = "";
      const decoder = new TextDecoder();
      try {
        for await (const chunk of connection.stdout as ReadableStream<Uint8Array>) {
          buffered += decoder.decode(chunk, { stream: true });
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            const read = subscriptionLine(line);
            if (read === undefined) continue;
            if ("reply" in read) settle(read.reply);
            else onChange(read.changed, read.version);
          }
        }
      } catch {
        // A closed or failed connection ends the notices; readers keep polling.
      }
      settle(false);
    })();
    return {
      ready,
      close: () => {
        settle(false);
        connection.kill();
      },
    };
  };

/**
 * How coordinate reaches Herdr documents: batched calls and change subscriptions. The real layer
 * talks to `hc connect` (calls through `Proc`); tests provide in-process fake cores instead.
 */
export class HerdrDocs extends Context.Service<
  HerdrDocs,
  { transport: DocTransport; subscribe: DocSubscriber }
>()("coordinate/HerdrDocs") {
  static readonly layer = Layer.effect(
    HerdrDocs,
    Effect.gen(function* () {
      const proc = yield* Proc;
      const env = yield* environment;
      return HerdrDocs.of({
        transport: hcConnectTransport(proc),
        subscribe: hcConnectSubscriber(env),
      });
    }),
  );
}
