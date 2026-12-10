import { afterAll, describe, expect, it } from "@effect/vitest";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import {
  BacklogError,
  backlogView,
  findingAdd,
  findingClose,
  findingPromote,
  itemAdd,
  itemClose,
  itemUpdate,
  policyAdd,
  readDocument,
  recordRetro,
  showBacklog,
} from "./backlog-doc.ts";
import { cli } from "./cli-fixture.ts";
import { resolveConfig } from "./config.ts";
import {
  cliEnv,
  cliState,
  eachBackend,
  failureIn,
  FINDING_DETAIL,
  readState,
  writeState,
  withProc,
  stateSnapshot,
  tempDir,
  inEnv,
} from "./fixture.ts";
import { domainOfCaller, Refused } from "./fleet.ts";
import { decisionKey, FINDING_DETAIL_SHAPE, validateBacklog } from "./backlog-store/schema.ts";
import { start } from "./lifecycle.ts";
import { fakeProc, ok } from "./proc.ts";
import { keys } from "./state-store.ts";
import { domainStatus } from "./status.ts";

const dirs: string[] = [];
const dir = () => {
  const made = tempDir();
  dirs.push(made);
  return made;
};
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});
const config = (state: string) =>
  resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c");
const hcFake = () =>
  fakeProc((argv) => {
    if (argv[0] === "hc" && argv[1] === "ls") return ok('{"terminals":[]}');
    if (argv[0] === "hc" && argv[1] === "label") return ok("{}");
    if (argv[0] === "hc" && argv[1] === "get")
      return ok(
        JSON.stringify({
          address: "t9",
          state: "live",
          labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
        }),
      );
    if (argv[0] === "hc" && argv[1] === "run") return ok('{"address":"t-watch"}');
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  });
const NOW = "2026-11-17T10:00:00.000Z";
const APP = keys.backlog("app");
const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };
const LATER = "2026-11-18T09:30:00.000Z";

const started = (prepare: (state: string) => void = () => undefined) =>
  Effect.gen(function* () {
    const state = dir();
    prepare(state);
    const cfg = yield* config(state);
    yield* withProc(
      inEnv(start(cfg, "app", Date.parse(NOW)), { HC_TERMINAL_ID: "t9" }),
      hcFake().layer,
    );
    return { state, cfg, path: join(state, "backlogs", "app.json") };
  });
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const tagged = (error: unknown) =>
  error instanceof Refused || error instanceof BacklogError
    ? { tag: error.constructor.name, message: error.message }
    : { tag: "none", message: String(error) };

describe("start", () => {
  it.effect("records an old Markdown backlog as legacy without reading it", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* config(state);
      mkdirSync(join(state, "md"));
      writeFileSync(join(state, "md", "app-backlog.md"), "## Open\n- i1 not an item {{\n");
      const lines = yield* withProc(
        inEnv(start(cfg, "app"), { HC_TERMINAL_ID: "t9" }),
        hcFake().layer,
      );
      const path = join(state, "backlogs", "app.json");
      expect(lines.slice(1)).toEqual([
        `created backlog ${path}`,
        `recorded legacy Markdown backlog ${join(state, "md", "app-backlog.md")} (reference only, not read)`,
        "watcher starting (t-watch)",
        `harness policy revision 0 (${join(state, "delegate-harness-policy.json")})`,
        "global (legacy): enabled pi, claude; default none",
        "domain app (inherit): enabled pi, claude; default none",
      ]);
      expect(read(path).legacy).toBe(join(state, "md", "app-backlog.md"));
      expect(read(path).items).toEqual([]);
    }),
  );

  it.effect("keeps an existing document when run again", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "keep me", json: false, now: NOW }));
      const lines = yield* withProc(
        inEnv(start(cfg, "app"), { HC_TERMINAL_ID: "t9" }),
        hcFake().layer,
      );
      expect(lines.slice(1)).toEqual([
        `backlog ${path}`,
        "watcher starting (t-watch)",
        `harness policy revision 0 (${join(cfg.stateDir, "delegate-harness-policy.json")})`,
        "global (legacy): enabled pi, claude; default none",
        "domain app (inherit): enabled pi, claude; default none",
      ]);
      expect(read(path).items.map((item: { title: string }) => item.title)).toEqual(["keep me"]);
    }),
  );

  it.effect("lets status run for a domain that has only its document", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      expect(
        yield* withProc(domainStatus(cfg, "app", false, Date.parse(NOW)), hcFake().layer),
      ).toEqual(["app: 0 live delegates, 0 ended"]);
    }),
  );
});

describe("item add", () => {
  it.effect("adds open items with short sequential ids", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      expect(
        yield* withProc(itemAdd(cfg, "app", { title: " fix login ", json: false, now: NOW })),
      ).toEqual(["added i1: fix login"]);
      const printed = yield* withProc(
        itemAdd(cfg, "app", { title: "docs", json: true, now: LATER }),
      );
      const second = {
        id: "i2",
        title: "docs",
        status: "open",
        touches: [],
        decided: [],
        ask: null,
        answered: [],
        due: null,
        delegates: [],
        createdAt: LATER,
        closedAt: null,
        outcome: null,
      };
      expect(JSON.parse(printed.join("\n"))).toEqual(second);
      const doc = read(path);
      expect(doc.items.map((item: { id: string }) => item.id)).toEqual(["i1", "i2"]);
      expect(doc.items[1]).toEqual(second);
      expect(doc.nextId).toBe(3);
    }),
  );

  it.effect.each([
    ["", "title is empty"],
    ["   ", "title is empty"],
    ["two\nlines", "title must be one line"],
  ])("refuses the title %j and leaves the file unchanged", ([title, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "first", json: false, now: NOW }));
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(itemAdd(cfg, "app", { title, json: false, now: NOW }));
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("refuses a domain that was never started", () =>
    Effect.gen(function* () {
      const state = dir();
      const error = yield* failureIn(
        itemAdd(yield* config(state), "app", { title: "x", json: false, now: NOW }),
      );
      expect(tagged(error)).toEqual({
        tag: "Refused",
        message: `no backlog for app at ${join(state, "backlogs", "app.json")}; run coordinate start app`,
      });
    }),
  );

  it.effect("fails as could-not-check on an invalid document, writing nothing", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      writeFileSync(path, '{"schemaVersion":2}');
      const error = yield* failureIn(itemAdd(cfg, "app", { title: "x", json: false, now: NOW }));
      expect(tagged(error).tag).toBe("BacklogError");
      expect(readFileSync(path, "utf8")).toBe('{"schemaVersion":2}');
    }),
  );

  it.effect("never loses or corrupts a write when eight writers race", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* Effect.all(
        Array.from({ length: 8 }, (_, index) =>
          withProc(itemAdd(cfg, "app", { title: `w${index}`, json: false, now: NOW })),
        ),
        { concurrency: "unbounded" },
      );
      const doc = read(path);
      expect(doc.items.map((item: { id: string }) => item.id)).toEqual([
        "i1",
        "i2",
        "i3",
        "i4",
        "i5",
        "i6",
        "i7",
        "i8",
      ]);
      expect(doc.items.map((item: { title: string }) => item.title).toSorted()).toEqual([
        "w0",
        "w1",
        "w2",
        "w3",
        "w4",
        "w5",
        "w6",
        "w7",
      ]);
      expect(doc.nextId).toBe(9);
      expect(readdirSync(join(path, "..")).toSorted()).toEqual(["app.json"]);
    }),
  );
});

describe("item close", () => {
  it.effect("closes as done or dismissed with the outcome and time", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(itemAdd(cfg, "app", { title: "b", json: false, now: NOW }));
      expect(
        yield* withProc(
          itemClose(cfg, "app", {
            id: "i1",
            outcome: "shipped",
            dismissed: false,
            json: false,
            now: LATER,
          }),
        ),
      ).toEqual(["done i1: shipped"]);
      const printed = yield* withProc(
        itemClose(cfg, "app", {
          id: "i2",
          outcome: "not needed",
          dismissed: true,
          json: true,
          now: LATER,
        }),
      );
      expect(JSON.parse(printed.join("\n")).status).toBe("dismissed");
      const doc = read(path);
      expect(
        doc.items.map((item: { status: string; closedAt: string; outcome: string }) => [
          item.status,
          item.closedAt,
          item.outcome,
        ]),
      ).toEqual([
        ["done", LATER, "shipped"],
        ["dismissed", LATER, "not needed"],
      ]);
    }),
  );

  it.effect.each([
    ["i1", "", "closing i1 needs an outcome: outcome is empty"],
    ["i1", " ", "closing i1 needs an outcome: outcome is empty"],
    ["i7", "done", "no item i7 in app"],
  ])("refuses %s with outcome %j and leaves the file unchanged", ([id, outcome, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(
        itemClose(cfg, "app", { id, outcome, dismissed: false, json: false, now: LATER }),
      );
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("refuses to close an item twice", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      const close = { id: "i1", outcome: "ok", dismissed: false, json: false, now: LATER };
      yield* withProc(itemClose(cfg, "app", close));
      expect(tagged(yield* failureIn(itemClose(cfg, "app", close)))).toEqual({
        tag: "Refused",
        message: "i1 is already done",
      });
    }),
  );
});

const finding = (fields: Partial<Parameters<typeof findingAdd>[2]>) => ({
  kind: "issue" as const,
  title: "flaky test",
  detail: "fails one run in ten",
  path: undefined,
  from: undefined,
  source: undefined,
  json: false,
  now: undefined,
  ...fields,
});

describe("finding add", () => {
  it.effect("adds open findings with short ids f1, f2", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      expect(yield* withProc(findingAdd(cfg, "app", finding({ title: " flaky test " })))).toEqual([
        "added f1: flaky test",
      ]);
      const printed = yield* withProc(
        findingAdd(
          cfg,
          "app",
          finding({
            kind: "opportunity",
            title: "cache builds",
            detail: "CI rebuilds deps\nevery run",
            path: "ci/build.yml",
            json: true,
          }),
        ),
      );
      const second = {
        id: "f2",
        kind: "opportunity",
        title: "cache builds",
        detail: "CI rebuilds deps\nevery run",
        path: "ci/build.yml",
        from: null,
        status: "open",
        closedAt: null,
        outcome: null,
      };
      expect(JSON.parse(printed.join("\n"))).toEqual(second);
      const doc = read(path);
      expect(doc.findings.map((entry: { id: string }) => entry.id)).toEqual(["f1", "f2"]);
      expect(doc.findings[1]).toEqual(second);
      expect(doc.nextId).toBe(3);
    }),
  );

  it.effect("links a finding to the item it came from", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
      yield* withProc(findingAdd(cfg, "app", finding({ from: "i1" })));
      expect(
        read(path).findings.map((entry: { id: string; from: string }) => [entry.id, entry.from]),
      ).toEqual([["f2", "i1"]]);
    }),
  );

  it.effect.each<[Parameters<typeof finding>[0], string]>([
    [{ from: "i9" }, "no item i9 in app to file a finding from"],
    [{ title: "" }, "title is empty"],
    [{ title: "two\nlines" }, "title must be one line"],
    [{ path: "a\nb" }, "path must be one line"],
    [{ path: " " }, "path is empty"],
    [{ detail: " " }, "detail is empty"],
    [
      { detail: undefined },
      `a finding needs a detail: pass --detail-md with ${FINDING_DETAIL_SHAPE}`,
    ],
  ])("refuses %j and leaves the file unchanged", ([fields, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(findingAdd(cfg, "app", finding(fields)));
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );
});

const hcGet = (labels: Record<string, string>) =>
  fakeProc((argv) => {
    if (argv.slice(0, 3).join(" ") === "hc get t2")
      return ok(JSON.stringify({ address: "t2", name: "fix-a", state: "live", labels }));
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  });
const addFrom = (cfg: Effect.Success<ReturnType<typeof config>>, env: Record<string, string>) =>
  Effect.flatMap(inEnv(domainOfCaller(undefined), env), (domain) =>
    findingAdd(cfg, domain, finding({ from: "i1" })),
  );

describe("finding add from a delegate terminal", () => {
  it.effect.each<[string, Record<string, string>]>([
    ["a delegate", { "fleet.domain": "app" }],
    ["a coordinator", { "fleet.domain": "app", "fleet.role": "coordinator" }],
  ])("files into the domain labelled on %s terminal", ([_name, labels]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
      expect(yield* withProc(addFrom(cfg, { HC_TERMINAL_ID: "t2" }), hcGet(labels).layer)).toEqual([
        "added f2: flaky test",
      ]);
      expect(read(path).findings.map((entry: { from: string }) => entry.from)).toEqual(["i1"]);
    }),
  );

  it.effect("refuses a terminal with no domain label", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      expect(
        tagged(yield* failureIn(addFrom(cfg, { HC_TERMINAL_ID: "t2" }), hcGet({}).layer)),
      ).toEqual({
        tag: "Refused",
        message: "terminal t2 carries no fleet.domain label; pass --domain",
      });
    }),
  );

  it.effect("refuses outside a Herdr terminal", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      expect(tagged(yield* failureIn(addFrom(cfg, {}), hcGet({}).layer))).toEqual({
        tag: "Refused",
        message: "HC_TERMINAL_ID is unset: run this inside a Herdr terminal, or pass --domain",
      });
    }),
  );
});

describe("finding close", () => {
  it.effect("closes as acted or dismissed with the outcome and time", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(findingAdd(cfg, "app", finding({ title: "a" })));
      yield* withProc(findingAdd(cfg, "app", finding({ title: "b" })));
      expect(
        yield* withProc(
          findingClose(cfg, "app", {
            id: "f1",
            outcome: "filed as i3",
            dismissed: false,
            json: false,
            now: LATER,
          }),
        ),
      ).toEqual(["acted f1: filed as i3"]);
      const printed = yield* withProc(
        findingClose(cfg, "app", {
          id: "f2",
          outcome: "not worth it",
          dismissed: true,
          json: true,
          now: LATER,
        }),
      );
      expect(JSON.parse(printed.join("\n")).status).toBe("dismissed");
      expect(
        read(path).findings.map((entry: { status: string; closedAt: string; outcome: string }) => [
          entry.status,
          entry.closedAt,
          entry.outcome,
        ]),
      ).toEqual([
        ["acted", LATER, "filed as i3"],
        ["dismissed", LATER, "not worth it"],
      ]);
    }),
  );

  it.effect.each([
    ["f1", "", "closing f1 needs an outcome: outcome is empty"],
    ["f1", "a\nb", "closing f1 needs an outcome: outcome must be one line"],
    ["f7", "done", "no finding f7 in app"],
    ["i1", "done", "no finding i1 in app"],
  ])("refuses %s with outcome %j and leaves the file unchanged", ([id, outcome, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(findingAdd(cfg, "app", finding({})));
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(
        findingClose(cfg, "app", { id, outcome, dismissed: false, json: false, now: LATER }),
      );
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("refuses to close a finding twice", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      yield* withProc(findingAdd(cfg, "app", finding({})));
      const close = { id: "f1", outcome: "ok", dismissed: true, json: false, now: LATER };
      yield* withProc(findingClose(cfg, "app", close));
      expect(tagged(yield* failureIn(findingClose(cfg, "app", close)))).toEqual({
        tag: "Refused",
        message: "f1 is already dismissed",
      });
    }),
  );
});

describe("finding promote", () => {
  it.effect(
    "adds an open item titled after the finding and closes it as promoted, in one write",
    () =>
      Effect.gen(function* () {
        const { cfg, path } = yield* started();
        yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
        yield* withProc(
          findingAdd(cfg, "app", finding({ title: "share the validator", from: "i1" })),
        );
        expect(
          yield* withProc(
            findingPromote(cfg, "app", { id: "f2", title: undefined, json: false, now: LATER }),
          ),
        ).toEqual(["promoted f2 to i3: share the validator"]);
        const after = read(path);
        expect(
          after.items.map((item: { id: string; title: string; status: string }) => [
            item.id,
            item.title,
            item.status,
          ]),
        ).toEqual([
          ["i1", "fix login", "open"],
          ["i3", "share the validator", "open"],
        ]);
        expect(after.items[1].createdAt).toBe(LATER);
        expect(after.findings).toEqual([
          {
            id: "f2",
            kind: "issue",
            title: "share the validator",
            detail: "fails one run in ten",
            path: null,
            from: "i1",
            status: "acted",
            closedAt: LATER,
            outcome: "promoted to i3",
          },
        ]);
        expect(after.nextId).toBe(4);
      }),
  );

  it.effect("uses a title override and prints both records as JSON", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      yield* withProc(findingAdd(cfg, "app", finding({ title: "flaky test" })));
      const printed = yield* withProc(
        findingPromote(cfg, "app", {
          id: "f1",
          title: " stabilize the watcher test ",
          json: true,
          now: LATER,
        }),
      );
      const parsed = JSON.parse(printed.join("\n"));
      expect([parsed.item.id, parsed.item.title, parsed.item.status]).toEqual([
        "i2",
        "stabilize the watcher test",
        "open",
      ]);
      expect([parsed.finding.id, parsed.finding.status, parsed.finding.outcome]).toEqual([
        "f1",
        "acted",
        "promoted to i2",
      ]);
    }),
  );

  it.effect.each<[string, string | undefined, string]>([
    ["f7", undefined, "no finding f7 in app"],
    ["i1", undefined, "no finding i1 in app"],
    ["f1", "a\nb", "title must be one line"],
    ["f1", " ", "title is empty"],
  ])("refuses %s with title %j and leaves the file unchanged", ([id, title, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(findingAdd(cfg, "app", finding({})));
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(
        findingPromote(cfg, "app", { id, title, json: false, now: LATER }),
      );
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect.each<[boolean, string]>([
    [false, "f1 is already acted"],
    [true, "f1 is already dismissed"],
  ])("refuses a closed finding (dismissed %s) before checking the title", ([dismissed, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(findingAdd(cfg, "app", finding({})));
      yield* withProc(
        findingClose(cfg, "app", { id: "f1", outcome: "ok", dismissed, json: false, now: LATER }),
      );
      const before = readFileSync(path, "utf8");
      const error = yield* failureIn(
        findingPromote(cfg, "app", { id: "f1", title: "a\nb", json: false, now: LATER }),
      );
      expect(tagged(error)).toEqual({ tag: "Refused", message });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );
});

const update = (fields: Partial<Parameters<typeof itemUpdate>[2]>) => ({
  id: "i1",
  status: undefined,
  outcome: undefined,
  decided: [],
  touch: [],
  untouch: [],
  due: undefined,
  ask: undefined,
  context: undefined,
  options: [],
  rec: undefined,
  why: undefined,
  answer: undefined,
  json: false,
  now: LATER,
  ...fields,
});

describe("item update", () => {
  it.effect("sets open, building, in-review and parked, printing the item", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      expect(yield* withProc(itemUpdate(cfg, "app", update({ status: "building" })))).toEqual([
        "updated i1 [building] a",
      ]);
      expect(read(path).items[0].status).toBe("building");
      const printed = yield* withProc(
        itemUpdate(cfg, "app", update({ status: "parked", json: true })),
      );
      expect(JSON.parse(printed.join("\n"))).toEqual(read(path).items[0]);
      expect(read(path).items[0].status).toBe("parked");
      yield* withProc(itemUpdate(cfg, "app", update({ status: "in-review" })));
      expect(read(path).items[0].status).toBe("in-review");
      yield* withProc(itemUpdate(cfg, "app", update({ status: "open" })));
      expect(read(path).items[0].status).toBe("open");
    }),
  );

  it.effect("lists an in-review item as open, ahead of open items, in backlog show", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(itemAdd(cfg, "app", { title: "b", json: false, now: NOW }));
      yield* withProc(itemUpdate(cfg, "app", update({ id: "i2", status: "in-review" })));
      const shown = (yield* withProc(showBacklog(cfg, "app", false))).join("\n");
      expect(shown.split("## Open\n\n")[1]?.split("\n\n")[0]).toBe(
        ["- i2 [in-review] b", "- i1 [open] a"].join("\n"),
      );
    }),
  );

  it.effect("closes through done or dismissed with an outcome, and reopening clears it", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(itemAdd(cfg, "app", { title: "b", json: false, now: NOW }));
      yield* withProc(itemUpdate(cfg, "app", update({ status: "done", outcome: " shipped " })));
      yield* withProc(
        itemUpdate(cfg, "app", update({ id: "i2", status: "dismissed", outcome: "moot" })),
      );
      expect(
        read(path).items.map((entry: Record<string, unknown>) => [
          entry.status,
          entry.closedAt,
          entry.outcome,
        ]),
      ).toEqual([
        ["done", LATER, "shipped"],
        ["dismissed", LATER, "moot"],
      ]);
      expect(
        tagged(
          yield* failureIn(itemUpdate(cfg, "app", update({ status: "dismissed", outcome: "x" }))),
        ),
      ).toEqual({
        tag: "Refused",
        message: "i1 is already done",
      });
      expect(tagged(yield* failureIn(itemUpdate(cfg, "app", update({ ask: "q" }))))).toEqual({
        tag: "Refused",
        message: "an ask needs an item that is not done or dismissed",
      });
      yield* withProc(itemUpdate(cfg, "app", update({ status: "building" })));
      expect(read(path).items[0]).toMatchObject({
        status: "building",
        closedAt: null,
        outcome: null,
      });
    }),
  );

  it.effect("sets delegated on an item that already has a delegate", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      const doc = read(path);
      const ref = {
        name: "fix-a",
        session: "s-1",
        branch: null,
        worktree: null,
        brief: "/b.md",
        report: "/r.md",
      };
      doc.items[0] = { ...doc.items[0], status: "building", delegates: [ref] };
      writeFileSync(path, JSON.stringify(doc));
      yield* withProc(itemUpdate(cfg, "app", update({ status: "delegated" })));
      expect(read(path).items[0]).toMatchObject({ status: "delegated", delegates: [ref] });
    }),
  );

  it.effect("appends dated decisions, so waiting-user can rest on one", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({
            status: "waiting-user",
            decided: ["land via PR; waiting on the user to merge"],
          }),
        ),
      );
      yield* withProc(
        itemUpdate(cfg, "app", update({ decided: [" keep v1 ", "no flag"], now: NOW })),
      );
      expect(read(path).items[0]).toMatchObject({
        status: "waiting-user",
        decided: [
          { text: "land via PR; waiting on the user to merge", at: "2026-11-18" },
          { text: "keep v1", at: "2026-11-17" },
          { text: "no flag", at: "2026-11-17" },
        ],
      });
    }),
  );

  it.effect("adds and removes touched repos, and sets and clears the due date", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({ touch: ["/r/api", "/r/web", "/r/api"], due: "2026-12-01" }),
        ),
      );
      expect(read(path).items[0]).toMatchObject({
        touches: ["/r/api", "/r/web"],
        due: "2026-12-01",
      });
      yield* withProc(
        itemUpdate(cfg, "app", update({ touch: ["/r/cli"], untouch: ["/r/api"], due: null })),
      );
      expect(read(path).items[0]).toMatchObject({ touches: ["/r/web", "/r/cli"], due: null });
    }),
  );

  it.effect("attaches a structured ask, rendered with the recommendation first", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "pick a store", json: false, now: NOW }));
      yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({
            status: "waiting-user",
            ask: "Which store?",
            context: "both work",
            options: ["sqlite", "json"],
            rec: "json",
            why: "no dependency",
          }),
        ),
      );
      expect(read(path).items[0].ask).toEqual({
        id: "a1",
        question: "Which store?",
        context: "both work",
        options: ["sqlite", "json"],
        rec: "json",
        recReason: "no dependency",
        discuss: null,
      });
      const shown = (yield* withProc(showBacklog(cfg, "app", false))).join("\n");
      expect(shown.split("## Open\n\n")[1]?.split("\n\n")[0]).toBe(
        [
          "- i1 [waiting-user] pick a store",
          "  - ask: Which store?",
          "    - context: both work",
          "    - json (recommended: no dependency)",
          "    - sqlite",
        ].join("\n"),
      );
      yield* withProc(
        itemUpdate(cfg, "app", update({ ask: "Ship today?", options: ["yes", "no"] })),
      );
      expect(read(path).items[0].ask).toEqual({
        id: "a2",
        question: "Ship today?",
        context: null,
        options: ["yes", "no"],
        rec: null,
        recReason: null,
        discuss: null,
      });
    }),
  );

  it.effect(
    "defaults answered history on legacy items when read and persists it on the next write",
    () =>
      Effect.gen(function* () {
        const { cfg, path } = yield* started();
        yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
        const legacy = read(path);
        delete legacy.items[0].answered;
        writeFileSync(path, JSON.stringify(legacy));

        const shown = JSON.parse((yield* withProc(showBacklog(cfg, "app", true))).join("\n"));
        expect(shown.items[0].answered).toEqual([]);
        expect(read(path).items[0].answered).toBe(undefined);

        yield* withProc(itemUpdate(cfg, "app", update({ decided: ["kept history"], now: NOW })));
        expect(read(path).items[0].answered).toEqual([]);
      }),
  );

  it.effect("records Discuss as an open discussion request, not a completed answer", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({
            status: "waiting-user",
            ask: "Which store?",
            options: ["sqlite", "json"],
          }),
        ),
      );

      const printed = yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({ answer: "Discuss: compare migration support", json: true }),
        ),
      );
      const item = JSON.parse(printed.join("\n"));
      expect(item.status).toBe("waiting-user");
      expect(item.ask).toEqual({
        id: "a1",
        question: "Which store?",
        context: null,
        options: ["sqlite", "json"],
        rec: null,
        recReason: null,
        discuss: { note: "compare migration support", at: "2026-11-18" },
      });
      expect(item.answered).toEqual([]);
      expect(item.decided).toEqual([
        { text: 'Discuss "Which store?": compare migration support', at: "2026-11-18" },
      ]);
      expect(read(path).items[0]).toEqual(item);
      const shown = (yield* withProc(showBacklog(cfg, "app", false))).join("\n");
      expect(shown).toContain("    - discussion requested (2026-11-18): compare migration support");
    }),
  );

  it.effect("migrates missing discussion markers on open and answered asks", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({ status: "waiting-user", ask: "Which store?", options: ["A", "B"] }),
        ),
      );
      yield* withProc(itemUpdate(cfg, "app", update({ answer: "Discuss: compare migration" })));
      expect(read(path).items[0].ask.discuss).toEqual({
        note: "compare migration",
        at: "2026-11-18",
      });
      yield* withProc(itemUpdate(cfg, "app", update({ ask: "Revised question?", options: ["C"] })));
      expect(read(path).items[0].ask.discuss).toBe(null);
      yield* withProc(itemUpdate(cfg, "app", update({ answer: "Discuss" })));
      yield* withProc(itemUpdate(cfg, "app", update({ answer: "C" })));
      expect(read(path).items[0].answered[0].discuss).toBe(null);
      yield* withProc(itemUpdate(cfg, "app", update({ ask: "Where next?", options: ["D"] })));

      const legacy = read(path);
      delete legacy.items[0].ask.discuss;
      delete legacy.items[0].answered[0].discuss;
      delete legacy.items[0].answered[0].note;
      writeFileSync(path, JSON.stringify(legacy));

      const shown = JSON.parse((yield* withProc(showBacklog(cfg, "app", true))).join("\n"));
      expect(shown.items[0].ask.discuss).toBe(null);
      expect(shown.items[0].answered[0].discuss).toBe(null);
      expect(shown.items[0].answered[0].note).toBe(null);
      expect(read(path).items[0].ask.discuss).toBe(undefined);

      yield* withProc(itemUpdate(cfg, "app", update({ decided: ["persist migration"] })));
      expect(read(path).items[0].ask.discuss).toBe(null);
      expect(read(path).items[0].answered[0].discuss).toBe(null);
    }),
  );

  it.effect("rejects malformed discussion request fields", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({ status: "waiting-user", ask: "Which store?", options: ["A", "B"] }),
        ),
      );
      const backlog = read(path);
      backlog.items[0].ask.discuss = { note: 12, at: "tomorrow" };
      expect(validateBacklog(backlog)).toEqual({
        ok: false,
        errors: ["i1.ask.discuss.note must be a string", "i1.ask.discuss.at must be YYYY-MM-DD"],
      });
    }),
  );

  it.effect("keeps a Discuss note verbatim while flattening its decision event", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(itemUpdate(cfg, "app", update({ status: "waiting-user", ask: "Proceed?" })));
      yield* withProc(itemUpdate(cfg, "app", update({ answer: "Discuss", note: "first\nsecond" })));
      const item = read(path).items[0];
      expect(item.status).toBe("waiting-user");
      expect(item.ask.discuss.note).toBe("first\nsecond");
      expect(item.decided.at(-1).text).toBe('Discuss "Proceed?": first second');
      expect(item.answered).toEqual([]);
      expect((yield* withProc(showBacklog(cfg, "app", false))).join("\n")).toContain(
        "discussion requested (2026-11-18): first\nsecond",
      );
    }),
  );

  it.effect("stores a flattened answer note, appends it to the decision, and renders it", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(itemUpdate(cfg, "app", update({ status: "waiting-user", ask: "Proceed?" })));
      yield* withProc(
        itemUpdate(
          cfg,
          "app",
          update({ answer: "yes", answerSource: "user", note: "because\nit is safe" }),
        ),
      );
      const answeredItem = read(path).items[0];
      const answered = answeredItem.answered[0];
      expect(answeredItem.status).toBe("answered");
      expect(answeredItem.decided.at(-1).source).toBe("user");
      expect(answered.note).toBe("because\nit is safe");
      expect(read(path).items[0].decided.at(-1).text).toBe(
        'Re "Proceed?": yes. Note: because it is safe',
      );
      const shown = (yield* withProc(showBacklog(cfg, "app", false))).join("\n");
      expect(shown).toContain(
        `  - answered (${answered.answeredAt}): Proceed? → yes. Note: because it is safe`,
      );
    }),
  );

  it.effect(
    "answering an ask keeps its details in history and records the answer as a dated decision",
    () =>
      Effect.gen(function* () {
        const { cfg, path } = yield* started();
        yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
        yield* withProc(
          itemUpdate(
            cfg,
            "app",
            update({
              status: "waiting-user",
              ask: "Which store?",
              context: "Both options work",
              options: ["sqlite :: embedded", "json :: already installed"],
              rec: "json",
              why: "Already in use",
              now: NOW,
            }),
          ),
        );
        const printed = yield* withProc(
          itemUpdate(
            cfg,
            "app",
            update({ answer: "json, but keep it small", answerSource: "user", json: true }),
          ),
        );
        const answered = {
          id: "i1",
          title: "a",
          status: "answered",
          touches: [],
          decided: [
            {
              text: 'Re "Which store?": json, but keep it small',
              at: "2026-11-18",
              source: "user",
            },
          ],
          ask: null,
          answered: [
            {
              id: "a1",
              question: "Which store?",
              context: "Both options work",
              options: ["sqlite", "json"],
              optionDetails: ["embedded", "already installed"],
              rec: "json",
              recReason: "Already in use",
              discuss: null,
              answer: "json, but keep it small",
              note: null,
              answeredAt: "2026-11-18",
            },
          ],
          due: null,
          delegates: [],
          createdAt: NOW,
          closedAt: null,
          outcome: null,
        };
        expect(JSON.parse(printed.join("\n"))).toEqual(answered);
        expect(read(path).items[0]).toEqual(answered);
        yield* withProc(
          itemUpdate(cfg, "app", update({ ask: "Where next?", options: ["cache"], rec: "cache" })),
        );
        const shown = (yield* withProc(showBacklog(cfg, "app", false))).join("\n");
        const item = shown.split("## Open\n\n")[1]?.split("\n\n")[0] ?? "";
        expect(item).toBe(
          [
            "- i1 [answered] a",
            "  - ask: Where next?",
            "    - cache (recommended)",
            "  - answered (2026-11-18): Which store? → json, but keep it small",
            '  - decided 2026-11-18: Re "Which store?": json, but keep it small',
          ].join("\n"),
        );

        const verbose = (yield* withProc(
          showBacklog(cfg, "app", false, undefined, false, true),
        )).join("\n");
        const verboseItem = verbose.split("## Open\n\n")[1]?.split("\n\n")[0] ?? "";
        expect(verboseItem).toBe(
          [
            "- i1 [answered] a",
            "  - ask: Where next?",
            "    - cache (recommended)",
            "  - answered ask (2026-11-18): Which store?",
            "    - context: Both options work",
            "    - json (recommended: Already in use): already installed",
            "    - sqlite: embedded",
            "    - answer: json, but keep it small",
            '  - decided 2026-11-18: Re "Which store?": json, but keep it small',
          ].join("\n"),
        );

        yield* withProc(
          itemClose(cfg, "app", {
            id: "i1",
            outcome: "finished",
            dismissed: false,
            json: false,
            now: LATER,
          }),
        );
        const done = (yield* withProc(showBacklog(cfg, "app", false, undefined, true)))
          .join("\n")
          .split("## Done\n\n")[1];
        expect(done).toContain("  - answered (2026-11-18): Which store? → json, but keep it small");
        const verboseDone = (yield* withProc(showBacklog(cfg, "app", false, undefined, true, true)))
          .join("\n")
          .split("## Done\n\n")[1];
        expect(verboseDone).toContain("  - answered ask (2026-11-18): Which store?");
        expect(verboseDone).toContain("    - answer: json, but keep it small");
      }),
  );

  it.effect.each<[string, Parameters<typeof itemUpdate>[2], string]>([
    ["an unknown id", update({ id: "i7", status: "parked" }), "no item i7 in app"],
    ["no changes", update({}), "nothing to update on i1"],
    [
      "a note without an answer",
      update({ note: "extra context" }),
      '--note needs --answer; record it as a decision: coordinate item update i1 --decided-md "<decision>"',
    ],
    ["done without an outcome", update({ status: "done" }), "i1 needs --outcome to become done"],
    [
      "dismissed with a blank outcome",
      update({ status: "dismissed", outcome: " " }),
      "i1 needs --outcome to become dismissed",
    ],
    [
      "an outcome without a closing status",
      update({ outcome: "x" }),
      "--outcome needs --status done or dismissed",
    ],
    ["a two-line decision", update({ decided: ["a\nb"] }), "decided must be one line"],
    ["a blank touch", update({ touch: [" "] }), "touch is empty"],
    ["removing an untouched repo", update({ untouch: ["/r/x"] }), "i1 does not touch /r/x"],
    ["a malformed due date", update({ due: "tomorrow" }), "due must be a date as YYYY-MM-DD"],
    ["an impossible due date", update({ due: "2026-02-30" }), "due must be a date as YYYY-MM-DD"],
    ["a thirteenth month", update({ due: "2026-13-01" }), "due must be a date as YYYY-MM-DD"],
    ["a 32nd day", update({ due: "2026-02-32" }), "due must be a date as YYYY-MM-DD"],
    [
      "an ask on an item it closes",
      update({ status: "done", outcome: "x", ask: "q" }),
      "an ask needs an item that is not done or dismissed",
    ],
    [
      "a rec outside the options",
      update({ ask: "q", options: ["a", "b"], rec: "c" }),
      "--rec c must be one of the --option values: a, b",
    ],
    [
      "a rec with no options",
      update({ ask: "q", rec: "a" }),
      "--rec a must be one of the --option values: (none)",
    ],
    ["a reason without a rec", update({ ask: "q", options: ["a"], why: "w" }), "--why needs --rec"],
    [
      "duplicate options",
      update({ ask: "q", options: ["a", "a"] }),
      "--option values must be unique",
    ],
    [
      "ask parts without an ask",
      update({ options: ["a"] }),
      "--context, --option, --rec and --why need --ask",
    ],
    ["a blank question", update({ ask: " " }), "ask is empty"],
    [
      "an answer with no ask",
      update({ answer: "yes" }),
      'i1 has no ask to answer; record it as a decision: coordinate item update i1 --decided-md "<decision>"',
    ],
    [
      "a Markdown note with no answer",
      update({ noteMarkdown: "**Shipped**" }),
      '--note-md needs --answer; record it as a decision: coordinate item update i1 --decided-md "<decision>"',
    ],
    [
      "an answer beside a new ask",
      update({ ask: "q", answer: "yes" }),
      "--answer and --ask cannot be combined",
    ],
    [
      "delegated without a delegate",
      update({ status: "delegated" }),
      "i1 cannot be delegated without a delegate; use --status building for work done in this session",
    ],
    [
      "waiting-user without an ask or decision",
      update({ status: "waiting-user" }),
      "i1 cannot wait on the user without an ask (--ask) or a decision naming the pending integration (--decided)",
    ],
  ])("refuses %s and leaves the file unchanged", ([_name, input, message]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      const before = readFileSync(path, "utf8");
      expect(tagged(yield* failureIn(itemUpdate(cfg, "app", input)))).toEqual({
        tag: "Refused",
        message,
      });
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );
});

describe("status --resume", () => {
  it.effect("prints option details in the rendered backlog", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
      yield* withProc(
        itemUpdate(cfg, "app", {
          id: "i1",
          status: "waiting-user",
          outcome: undefined,
          decided: [],
          touch: [],
          untouch: [],
          due: undefined,
          ask: "Which?",
          context: "context",
          options: ["a :: alpha :: tail", "b"],
          rec: "a",
          why: "preferred",
          answer: undefined,
          now: NOW,
          json: false,
        }),
      );
      yield* withProc(itemUpdate(cfg, "app", update({ answer: "Discuss: compare options" })));
      const lines = yield* withProc(
        domainStatus(cfg, "app", true, Date.parse(NOW)),
        hcFake().layer,
      );
      expect(lines).toEqual([
        "app: 0 live delegates, 0 ended",
        "",
        ...(yield* withProc(showBacklog(cfg, "app", false))),
        "",
        `harness policy revision 0 (${join(cfg.stateDir, "delegate-harness-policy.json")})`,
        "global (legacy): enabled pi, claude; default none",
        "domain app (inherit): enabled pi, claude; default none",
        "",
        "no watcher running",
      ]);
      expect(lines[2]?.split("\n").slice(0, 1)).toEqual(["# app backlog"]);
      expect(lines[2]).toContain("    - discussion requested (2026-11-18): compare options");
      expect(lines[2]?.split("\n").filter((line) => /^    - [ab](?: |$)/.test(line))).toEqual([
        "    - a (recommended: preferred): alpha :: tail",
        "    - b",
      ]);
    }),
  );

  it.effect("names an invalid document instead of failing the whole status", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      writeFileSync(path, '{"schemaVersion":2}');
      const lines = yield* withProc(
        domainStatus(cfg, "app", true, Date.parse(NOW)),
        hcFake().layer,
      );
      expect(lines[2]).toBe(
        `could not read the backlog: ${path} is invalid: schemaVersion must be 1; domain must be a non-empty string; focus must be a string or null; legacy must be a string or null; boundary must be an object; policies must be a list; nextId must be a positive integer; nextPolicyId must be a positive integer; items must be a list; findings must be a list`,
      );
    }),
  );

  it.effect("refuses a domain with neither a document nor a legacy Markdown backlog", () =>
    Effect.gen(function* () {
      const state = dir();
      const error = yield* failureIn(
        domainStatus(yield* config(state), "app", true, Date.parse(NOW)),
        hcFake().layer,
      );
      expect(tagged(error)).toEqual({
        tag: "Refused",
        message: `no backlog for app at ${join(state, "backlogs", "app.json")}; run coordinate start app`,
      });
    }),
  );

  it.effect("names the missing document when only a legacy Markdown backlog exists", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* config(state);
      mkdirSync(join(state, "md"));
      writeFileSync(join(state, "md", "app-backlog.md"), "## Open\n- old item\n");
      expect(
        yield* withProc(domainStatus(cfg, "app", true, Date.parse(NOW)), hcFake().layer),
      ).toEqual([
        "app: 0 live delegates, 0 ended",
        "",
        `no backlog for app at ${join(state, "backlogs", "app.json")}; run coordinate start app`,
        "",
        "no watcher running",
      ]);
    }),
  );
});

describe("backlog show", () => {
  it.effect("hides closed items by default and prints them with --done", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* config(state);
      mkdirSync(join(state, "md"));
      writeFileSync(join(state, "md", "app-backlog.md"), "old\n");
      yield* withProc(inEnv(start(cfg, "app"), { HC_TERMINAL_ID: "t9" }), hcFake().layer);
      yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
      yield* withProc(itemAdd(cfg, "app", { title: "docs", json: false, now: NOW }));
      yield* withProc(itemAdd(cfg, "app", { title: "ignored", json: false, now: NOW }));
      yield* withProc(
        itemClose(cfg, "app", {
          id: "i2",
          outcome: "merged",
          dismissed: false,
          json: false,
          now: LATER,
        }),
      );
      yield* withProc(
        itemClose(cfg, "app", {
          id: "i3",
          outcome: "not planned",
          dismissed: true,
          json: false,
          now: LATER,
        }),
      );
      expect(yield* withProc(showBacklog(cfg, "app", false))).toEqual([
        [
          "# app backlog",
          "",
          `Legacy Markdown backlog (reference only, not read): ${join(state, "md", "app-backlog.md")}`,
          "",
          "## Boundary",
          "",
          "- Owned: (none)",
          "- Adjacent: (none)",
          "",
          "## Policies",
          "",
          "(none)",
          "",
          "## Open",
          "",
          "- i1 [open] fix login",
          "",
          "## Findings",
          "",
          "(none)",
          "",
          "## Done",
          "",
          "2 closed items hidden (coordinate backlog show --done)",
        ].join("\n"),
      ]);
      expect(yield* withProc(showBacklog(cfg, "app", false, undefined, true))).toEqual([
        [
          "# app backlog",
          "",
          `Legacy Markdown backlog (reference only, not read): ${join(state, "md", "app-backlog.md")}`,
          "",
          "## Boundary",
          "",
          "- Owned: (none)",
          "- Adjacent: (none)",
          "",
          "## Policies",
          "",
          "(none)",
          "",
          "## Open",
          "",
          "- i1 [open] fix login",
          "",
          "## Findings",
          "",
          "(none)",
          "",
          "## Done",
          "",
          "- i2 [done 2026-11-18] docs: merged",
          "- i3 [dismissed 2026-11-18] ignored: not planned",
        ].join("\n"),
      ]);
    }),
  );

  it.effect("lists open findings and leaves closed ones out", () =>
    Effect.gen(function* () {
      const { cfg } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
      yield* withProc(findingAdd(cfg, "app", finding({ title: "flaky test", from: "i1" })));
      yield* withProc(
        findingAdd(cfg, "app", finding({ kind: "opportunity", title: "cache builds" })),
      );
      yield* withProc(findingAdd(cfg, "app", finding({ title: "old typo" })));
      yield* withProc(
        findingClose(cfg, "app", {
          id: "f4",
          outcome: "fixed",
          dismissed: false,
          json: false,
          now: LATER,
        }),
      );
      const shown = (yield* withProc(showBacklog(cfg, "app", false))).join("\n").split("\n");
      const at = shown.indexOf("## Findings");
      expect(shown.slice(at, shown.indexOf("## Done"))).toEqual([
        "## Findings",
        "",
        "- f2 [issue] flaky test (from i1)",
        "- f3 [opportunity] cache builds",
        "",
      ]);
    }),
  );

  it.effect("prints the document with --json", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      expect(
        JSON.parse((yield* withProc(showBacklog(cfg, "app", true, undefined, true))).join("\n")),
      ).toEqual(read(path));
    }),
  );
});

describe("backlog policies", () => {
  it.effect("migrates legacy entries in order on read and persists the new shape on write", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const legacy = {
        schemaVersion: 1,
        domain: "app",
        focus: null,
        legacy: null,
        boundary: { owned: [], adjacent: [] },
        standingYes: [
          { text: "merge doc PRs", at: "2026-11-15" },
          { text: "rebase freely", at: "2026-11-16T08:00:00.000Z" },
        ],
        items: [],
        findings: [],
        nextId: 1,
      };
      writeFileSync(path, JSON.stringify(legacy));

      const shown = JSON.parse((yield* withProc(showBacklog(cfg, "app", true))).join("\n"));
      expect(shown.policies).toEqual([
        { id: "p1", text: "merge doc PRs", at: "2026-11-15" },
        { id: "p2", text: "rebase freely", at: "2026-11-16T08:00:00.000Z" },
      ]);
      expect(shown.nextPolicyId).toBe(3);
      expect(read(path)).toEqual(legacy);

      yield* withProc(
        policyAdd(cfg, "app", {
          text: "future builds use Bun",
          at: undefined,
          wiki: undefined,
          json: false,
          now: NOW,
        }),
      );
      const stored = read(path);
      expect(stored.policies).toEqual([
        { id: "p1", text: "merge doc PRs", at: "2026-11-15" },
        { id: "p2", text: "rebase freely", at: "2026-11-16T08:00:00.000Z" },
        { id: "p3", text: "future builds use Bun", at: "2026-11-17" },
      ]);
      expect(stored.nextPolicyId).toBe(4);
      expect(Object.keys(stored).toSorted()).toEqual([
        "boundary",
        "domain",
        "findings",
        "focus",
        "items",
        "legacy",
        "minimumReaderVersion",
        "nextId",
        "nextPolicyId",
        "policies",
        "schemaVersion",
      ]);
    }),
  );
});

eachBackend("backlog policies (CLI)", () => {
  it.effect("adds, lists, replaces and removes policies by id, refusing unknown ids", () =>
    Effect.gen(function* () {
      const { state } = yield* started((made) => cliState(made));
      const env = cliEnv(state, COORDINATOR);
      const run = (args: string[]) =>
        Effect.map(cli(args, env), (result) => [result.exit, result.stdout, result.stderr]);

      expect(
        yield* run(["backlog", "policy", "add", "first", "--at", "2026-11-19", "--domain", "app"]),
      ).toEqual([0, "added policy p1: first\n", ""]);
      expect(
        yield* run(["backlog", "policy", "add", "second", "--at", "2026-11-19", "--domain", "app"]),
      ).toEqual([0, "added policy p2: second\n", ""]);
      expect(yield* run(["backlog", "policy", "ls", "--domain", "app"])).toEqual([
        0,
        "p1 2026-11-19: first\np2 2026-11-19: second\n",
        "",
      ]);
      const replaced = yield* run([
        "backlog",
        "policy",
        "replace",
        "p1",
        "updated",
        "--at",
        "2026-11-20",
        "--domain",
        "app",
        "--json",
      ]);
      expect([replaced[0], JSON.parse(String(replaced[1] ?? "{}")), replaced[2]]).toEqual([
        0,
        { id: "p1", text: "updated", at: "2026-11-20" },
        "",
      ]);
      expect(yield* run(["backlog", "policy", "rm", "p1", "--domain", "app"])).toEqual([
        0,
        "removed policy p1: updated\n",
        "",
      ]);
      expect(
        yield* run(["backlog", "policy", "add", "third", "--at", "2026-11-21", "--domain", "app"]),
      ).toEqual([0, "added policy p3: third\n", ""]);
      expect(yield* run(["backlog", "policy", "rm", "p3", "--domain", "app"])).toEqual([
        0,
        "removed policy p3: third\n",
        "",
      ]);
      expect(
        yield* run(["backlog", "policy", "add", "fourth", "--at", "2026-11-22", "--domain", "app"]),
      ).toEqual([0, "added policy p4: fourth\n", ""]);
      expect(readState(state, APP).policies).toEqual([
        { id: "p2", text: "second", at: "2026-11-19" },
        { id: "p4", text: "fourth", at: "2026-11-22" },
      ]);
      expect(readState(state, APP).nextPolicyId).toBe(5);
      const beforeUnknown = stateSnapshot(state, APP);
      expect(yield* run(["backlog", "policy", "rm", "p9", "--domain", "app"])).toEqual([
        1,
        "",
        "refused: no policy p9 in app\n",
      ]);
      expect(stateSnapshot(state, APP)).toBe(beforeUnknown);
    }),
  );
});

eachBackend("retros (CLI)", () => {
  it.effect(
    "lists, shows and closes a retro, links its findings and shows it in backlog show",
    () =>
      Effect.gen(function* () {
        const { state, cfg } = yield* started((made) => cliState(made));
        yield* withProc(itemAdd(cfg, "app", { title: "fix-a", json: false, now: NOW }));
        yield* withProc(
          recordRetro(cfg, "app", {
            item: "i1",
            session: "s-impl",
            reason: "problem",
            ref: {
              name: "retro-fix-a",
              session: "s-retro",
              branch: null,
              worktree: "/wiki",
              brief: "",
              report: "",
            },
            now: NOW,
          }),
        );
        const env = cliEnv(state, COORDINATOR);
        const run = (args: string[]) =>
          Effect.map(cli(args, env), (result) => [result.exit, result.stdout, result.stderr]);
        const line = "- r1 [running] retro-fix-a · reviews i1, session s-impl · reason problem";

        expect(
          yield* run([
            "finding",
            "add",
            "brief the stop point",
            "--kind",
            "opportunity",
            "--source",
            "retro:retro-fix-a",
            "--detail-md",
            FINDING_DETAIL,
            "--domain",
            "app",
          ]),
        ).toEqual([0, "added f2: brief the stop point\n", ""]);
        expect(yield* run(["retro", "list", "--domain", "app"])).toEqual([
          0,
          `${line} · findings f2\n`,
          "",
        ]);
        const shown = String((yield* run(["backlog", "show", "--domain", "app"]))[1]).split("\n");
        expect(shown.slice(shown.indexOf("## Retros"), shown.indexOf("## Done"))).toEqual([
          "## Retros",
          "",
          `${line} · findings f2`,
          "",
        ]);
        const wikiRefusal = yield* run([
          "retro",
          "close",
          "r1",
          "--outcome-md",
          "x",
          "--wiki",
          "no-such-page",
          "--domain",
          "app",
        ]);
        expect(wikiRefusal).toEqual([
          1,
          "",
          `refused: no page [[no-such-page]] in the app wiki (${join(state, "wiki", "app")}) or the shared wiki (${join(state, "wiki", "_shared")})\n`,
        ]);
        expect(
          yield* run(["retro", "close", "r1", "--outcome-md", "one finding", "--domain", "app"]),
        ).toEqual([0, "done r1: one finding\n", ""]);
        expect(yield* run(["retro", "list", "--domain", "app"])).toEqual([0, "(none)\n", ""]);
        const listed = yield* run(["retro", "list", "--done", "--domain", "app", "--json"]);
        expect([listed[0], JSON.parse(String(listed[1])), listed[2]]).toEqual([
          0,
          [
            {
              id: "r1",
              item: "i1",
              session: "s-impl",
              reason: "problem",
              status: "done",
              delegate: { name: "retro-fix-a", session: "s-retro" },
              createdAt: NOW,
              closedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
              wiki: null,
              findings: ["f2"],
              outcome: "one finding",
            },
          ],
          "",
        ]);
        const closedAt = String(JSON.parse(String(listed[1]))[0].closedAt);
        expect(yield* run(["retro", "show", "r1", "--domain", "app"])).toEqual([
          0,
          [
            `- r1 [done ${closedAt.slice(0, 10)}] retro-fix-a · reviews i1, session s-impl · reason problem · findings f2`,
            "  - delegate retro-fix-a session s-retro worktree /wiki",
            `  - started: ${NOW}`,
            "  - outcome: one finding",
            `  - closed: ${closedAt}`,
            "",
          ].join("\n"),
          "",
        ]);
        expect(
          yield* run(["retro", "close", "r1", "--outcome-md", "again", "--domain", "app"]),
        ).toEqual([1, "", "refused: r1 is already done\n"]);
        expect(yield* run(["retro", "show", "r9", "--domain", "app"])).toEqual([
          1,
          "",
          "refused: no retro r9 in app\n",
        ]);
      }),
  );
});

describe("coordinator lease", () => {
  it.effect("is kept by every later command on the document", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      yield* withProc(
        policyAdd(cfg, "app", {
          text: "say yes to renames",
          at: undefined,
          wiki: undefined,
          json: false,
          now: NOW,
        }),
      );
      expect(read(path).lease).toEqual({
        machine: "fake-core",
        address: "t9",
        expiry: "2026-11-17T10:03:00.000Z",
      });
    }),
  );

  it.effect("refuses a malformed lease", () =>
    Effect.gen(function* () {
      const { path } = yield* started();
      const backlog = read(path);
      backlog.lease = { machine: "", address: 7, expiry: "soon" };
      expect(validateBacklog(backlog)).toEqual({
        ok: false,
        errors: [
          "lease.machine must be a non-empty string",
          "lease.address must be a non-empty string",
          "lease.expiry must be an ISO time",
        ],
      });
      backlog.lease = "fake-remote";
      expect(validateBacklog(backlog)).toEqual({ ok: false, errors: ["lease must be an object"] });
    }),
  );
});

describe("invalid documents", () => {
  const item = (fields: Record<string, unknown>) => ({
    id: "i1",
    title: "a",
    status: "open",
    touches: [],
    decided: [],
    ask: null,
    due: null,
    delegates: [],
    createdAt: NOW,
    closedAt: null,
    outcome: null,
    ...fields,
  });
  const doc = (fields: Record<string, unknown>) => ({
    schemaVersion: 1,
    domain: "app",
    focus: null,
    legacy: null,
    boundary: { owned: [], adjacent: [] },
    policies: [],
    items: [],
    findings: [],
    nextId: 3,
    nextPolicyId: 1,
    ...fields,
  });
  it.effect.each([
    ["a non-object", [], "the document must be a JSON object"],
    ["a missing list", doc({ items: undefined }), "items must be a list"],
    ["a duplicate id", doc({ items: [item({}), item({})] }), "i1.id i1 is not unique"],
    [
      "an id not below nextId",
      doc({ items: [item({ id: "i3" })] }),
      "i3.id i3 is not below nextId 3",
    ],
    [
      "done without an outcome",
      doc({ items: [item({ status: "done", closedAt: NOW })] }),
      "i1.outcome must be a non-empty string",
    ],
    [
      "delegated without a delegate",
      doc({ items: [item({ status: "delegated" })] }),
      "i1 is delegated but has no delegate",
    ],
    [
      "waiting-user with no ask or decision",
      doc({ items: [item({ status: "waiting-user" })] }),
      "i1 is waiting-user but has no ask and no decision",
    ],
    [
      "option details with the wrong length",
      doc({
        items: [
          item({
            status: "waiting-user",
            ask: {
              question: "q",
              context: null,
              options: ["a", "b"],
              optionDetails: ["detail"],
              rec: "a",
              recReason: null,
            },
          }),
        ],
      }),
      "i1.ask.optionDetails must have the same length as options",
    ],
    [
      "a rec outside its options",
      doc({
        items: [
          item({
            status: "waiting-user",
            ask: { question: "q", context: null, options: ["a", "b"], rec: "c", recReason: null },
          }),
        ],
      }),
      "i1.ask.rec must be one of its options",
    ],
    [
      "an unknown decision source",
      doc({ items: [item({ decided: [{ text: 'Re \\"q\\": a', at: NOW, source: "panel" }] })] }),
      "i1.decided[0].source must be coordinator or user",
    ],
  ])("reports %s as could-not-check", ([_name, value, reason]) =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      writeFileSync(path, JSON.stringify(value));
      expect(tagged(yield* failureIn(showBacklog(cfg, "app", false)))).toEqual({
        tag: "BacklogError",
        message: `${path} is invalid: ${reason}`,
      });
    }),
  );
});

describe("retention", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const closedItem = (n: number, closedAt: string) => ({
    id: `i${n}`,
    title: `item ${n}`,
    status: "done",
    touches: [],
    decided: [],
    ask: null,
    answered: [],
    due: null,
    delegates: [],
    createdAt: NOW,
    closedAt,
    outcome: `shipped ${n}`,
  });
  const openItem = (n: number) => ({
    ...closedItem(n, NOW),
    status: "open",
    closedAt: null,
    outcome: null,
  });
  const seed = (path: string, items: unknown[], findings: unknown[], nextId: number) =>
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 1,
        domain: "app",
        focus: null,
        legacy: null,
        boundary: { owned: [], adjacent: [] },
        policies: [],
        items,
        findings,
        nextId,
      }),
    );
  const archived = (path: string) =>
    readFileSync(path.replace(/\.json$/, ".archive.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  const ids = (records: { id: string }[]) => records.map((record) => record.id);

  it.effect("moves the oldest closed item to the archive when a 51st is closed", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      const fifty = Array.from({ length: 50 }, (_, index) => closedItem(index + 1, at(index + 1)));
      seed(path, [...fifty, openItem(51)], [], 52);
      yield* withProc(
        itemClose(cfg, "app", {
          id: "i51",
          outcome: "last",
          dismissed: false,
          json: false,
          now: at(60),
        }),
      );
      const doc = read(path);
      expect(ids(doc.items)).toEqual(Array.from({ length: 50 }, (_, index) => `i${index + 2}`));
      expect(archived(path)).toEqual([fifty[0]]);
    }),
  );

  it.effect(
    "lists archived closed items under Done with --done, after the ones the document keeps",
    () =>
      Effect.gen(function* () {
        const { cfg, path } = yield* started();
        const fifty = Array.from({ length: 50 }, (_, index) =>
          closedItem(index + 1, at(index + 1)),
        );
        seed(path, [...fifty, openItem(51)], [], 52);
        yield* withProc(
          itemClose(cfg, "app", {
            id: "i51",
            outcome: "last",
            dismissed: false,
            json: false,
            now: at(60),
          }),
        );
        const done = (yield* withProc(showBacklog(cfg, "app", false, new Set(), true)))
          .join("\n")
          .split("## Done\n\n")[1]
          ?.split("\n");
        expect([done?.length, done?.[0], done?.at(-2), done?.at(-1)]).toEqual([
          51,
          "- i51 [done 2026-01-01] item 51: last",
          "- i2 [done 2026-01-01] item 2: shipped 2",
          "- i1 [done 2026-01-01] item 1: shipped 1",
        ]);
        const hidden = (yield* withProc(showBacklog(cfg, "app", false)))
          .join("\n")
          .split("## Done\n\n")[1];
        expect(hidden).toBe("50 closed items hidden (coordinate backlog show --done)");
      }),
  );

  it.effect(
    "archives closed items and findings from one pool in close order and keeps open ones",
    () =>
      Effect.gen(function* () {
        const { cfg, path } = yield* started();
        const closedFinding = (n: number, closedAt: string | null) => ({
          id: `f${n}`,
          kind: "issue",
          title: `finding ${n}`,
          detail: null,
          path: null,
          from: null,
          status: closedAt === null ? "open" : "acted",
          closedAt,
          outcome: closedAt === null ? null : `fixed ${n}`,
        });
        const items = Array.from({ length: 25 }, (_, index) =>
          closedItem(index + 1, at(2 * index + 2)),
        );
        const findings = Array.from({ length: 25 }, (_, index) =>
          closedFinding(index + 26, at(2 * index + 1)),
        );
        seed(
          path,
          [openItem(51), ...items, openItem(52)],
          [closedFinding(53, null), ...findings, closedFinding(54, null)],
          55,
        );
        yield* withProc(
          findingClose(cfg, "app", {
            id: "f54",
            outcome: "a",
            dismissed: false,
            json: false,
            now: at(90),
          }),
        );
        yield* withProc(
          itemClose(cfg, "app", {
            id: "i52",
            outcome: "b",
            dismissed: true,
            json: false,
            now: at(91),
          }),
        );
        yield* withProc(itemAdd(cfg, "app", { title: "fresh", json: false, now: at(92) }));
        const doc = read(path);
        expect(archived(path)).toEqual([findings[0], items[0]]);
        expect(ids(doc.items)).toEqual([
          "i51",
          ...Array.from({ length: 24 }, (_, index) => `i${index + 2}`),
          "i52",
          "i55",
        ]);
        expect(ids(doc.findings)).toEqual([
          "f53",
          ...Array.from({ length: 24 }, (_, index) => `f${index + 27}`),
          "f54",
        ]);
      }),
  );

  it.effect("archives each record exactly once when sixty closes race", () =>
    Effect.gen(function* () {
      const { cfg, path } = yield* started();
      seed(
        path,
        Array.from({ length: 60 }, (_, index) => openItem(index + 1)),
        [],
        61,
      );
      yield* Effect.all(
        Array.from({ length: 60 }, (_, index) =>
          withProc(
            itemClose(cfg, "app", {
              id: `i${index + 1}`,
              outcome: "raced",
              dismissed: false,
              json: false,
              now: at(index + 1),
            }),
          ),
        ),
        { concurrency: "unbounded" },
      );
      const kept = ids(read(path).items);
      const moved = ids(archived(path));
      expect(kept.length).toBe(50);
      expect(moved.length).toBe(10);
      expect([...kept, ...moved].toSorted()).toEqual(
        Array.from({ length: 60 }, (_, index) => `i${index + 1}`).toSorted(),
      );
      expect(readdirSync(join(path, "..")).toSorted()).toEqual(["app.archive.jsonl", "app.json"]);
    }),
  );
});

describe("backlog-store", () => {
  it("imports only files inside its own folder", () => {
    const folder = join(import.meta.dirname, "backlog-store");
    const specifiers = readdirSync(folder)
      .toSorted()
      .flatMap((name) =>
        [
          ...readFileSync(join(folder, name), "utf8").matchAll(
            /(?:from|import)\s+["']([^"']+)["']/g,
          ),
        ].map((match) => `${name}: ${match[1]}`),
      );
    expect(specifiers).toEqual([
      "asks.test.ts: vitest",
      "asks.test.ts: ./ops.ts",
      "asks.test.ts: ./ops.ts",
      "asks.test.ts: ./schema.ts",
      "attention.ts: ./schema.ts",
      "attention.ts: ./schema.ts",
      "ops.ts: ./schema.ts",
      "pr-links.ts: ./ops.ts",
      "pr-links.ts: ./schema.ts",
      "render.ts: ./schema.ts",
    ]);
  });
});

eachBackend("backlog reader version", () => {
  it.effect("reads current and legacy documents as reader version 1", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* started((made) => cliState(made));
      const current = readState(state, APP);
      expect(current.minimumReaderVersion).toBe(1);
      const legacy = { ...current };
      delete legacy.minimumReaderVersion;
      writeState(state, APP, legacy);
      expect((yield* withProc(readDocument(cfg, "app"))).backlog.minimumReaderVersion).toBe(1);
      expect(readState(state, APP).minimumReaderVersion).toBe(undefined);
    }),
  );

  it.effect("refuses a newer minimum before validating the rest of the document", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* started((made) => cliState(made));
      writeState(state, APP, {
        ...readState(state, APP),
        minimumReaderVersion: 3,
        schemaVersion: 2,
      });
      const error = yield* failureIn(readDocument(cfg, "app"));
      const expected =
        "this backlog requires coordinate reader version 3; update coordinate using the installation's update method, then re-arm the watcher with `coordinate watch --arm` (for Agent Toolkit installs, run `atk sources update skills`)";
      expect(error instanceof BacklogError).toBe(true);
      expect(error instanceof BacklogError ? error.minimumReaderVersion : undefined).toBe(3);
      expect(error instanceof BacklogError ? error.message.endsWith(expected) : false).toBe(true);
    }),
  );
});

eachBackend("coordinate CLI", () => {
  it.effect("exits 1 with the reason on invalid input, and 0 for backlog show --json", () =>
    Effect.gen(function* () {
      const { state } = yield* started((made) => cliState(made));
      const env = cliEnv(state, COORDINATOR);
      const before = stateSnapshot(state, APP);
      const refused = yield* cli(["item", "add", "", "--domain", "app"], env);
      expect([refused.exit, refused.stderr]).toEqual([1, "refused: title is empty\n"]);
      expect(stateSnapshot(state, APP)).toBe(before);
      const shown = yield* cli(["backlog", "show", "--json", "--domain", "app"], env);
      expect([shown.exit, JSON.parse(shown.stdout)]).toEqual([0, readState(state, APP)]);
    }),
  );

  it.effect("parses finding add and finding close flags", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* started((made) => cliState(made));
      yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
      const env = cliEnv(state, COORDINATOR);
      const run = (args: string[]) =>
        Effect.map(cli(args, env), (result) => [result.exit, result.stdout, result.stderr]);
      expect(
        yield* run([
          "finding",
          "add",
          "flaky test",
          "--kind",
          "issue",
          "--detail",
          "fails one run in ten",
          "--path",
          "src/login.test.ts",
          "--from",
          "i1",
          "--domain",
          "app",
        ]),
      ).toEqual([0, "added f2: flaky test\n", ""]);
      expect(
        yield* run([
          "finding",
          "close",
          "f2",
          "--outcome",
          "duplicate",
          "--dismissed",
          "--domain",
          "app",
        ]),
      ).toEqual([0, "dismissed f2: duplicate\n", ""]);
      const [stored] = readState(state, APP).findings;
      expect([stored.kind, stored.detail, stored.path, stored.from, stored.status]).toEqual([
        "issue",
        "fails one run in ten",
        "src/login.test.ts",
        "i1",
        "dismissed",
      ]);
      const before = stateSnapshot(state, APP);
      const [code, , stderr] = yield* run([
        "finding",
        "add",
        "x",
        "--kind",
        "bug",
        "--domain",
        "app",
      ]);
      expect([code, String(stderr).split("\n").filter(Boolean).at(-1)]).toEqual([
        1,
        '  Invalid value for flag --kind: "bug". Expected: "issue" | "opportunity"',
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
    }),
  );

  it.effect("runs item update with every ask flag, and exits 1 with no write on a bad rec", () =>
    Effect.gen(function* () {
      const { cfg, state } = yield* started((made) => cliState(made));
      yield* withProc(itemAdd(cfg, "app", { title: "a", json: false, now: NOW }));
      const env = cliEnv(state, COORDINATOR);
      const run = (args: string[]) =>
        cli(["item", "update", "i1", "--domain", "app", ...args], env);
      const flags = ["--status", "waiting-user", "--ask", "Which?", "--context", "c"];
      const before = stateSnapshot(state, APP);
      const refused = yield* run([...flags, "--option", "a", "--option", "b", "--rec", "z"]);
      expect([refused.exit, refused.stderr]).toEqual([
        1,
        "refused: --rec z must be one of the --option values: a, b\n",
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
      const updated = yield* run([
        ...flags,
        "--option",
        "a :: alpha :: tail",
        "--option",
        "b",
        "--rec",
        "a",
        "--why",
        "w",
        "--touch",
        "/r/api",
        "--due",
        "2026-12-01",
        "--decided",
        "scope is api only",
        "--json",
      ]);
      expect([updated.exit, JSON.parse(updated.stdout)]).toEqual([
        0,
        readState(state, APP).items[0],
      ]);
      expect(readState(state, APP).items[0]).toMatchObject({
        status: "waiting-user",
        ask: {
          question: "Which?",
          context: "c",
          options: ["a", "b"],
          optionDetails: ["alpha :: tail", ""],
          rec: "a",
          recReason: "w",
        },
        touches: ["/r/api"],
        due: "2026-12-01",
        decided: [{ text: "scope is api only" }],
      });
      const shown = (yield* withProc(showBacklog(cfg, "app", false))).join("\n");
      expect(shown.split("\n").filter((line) => /^    - [ab](?: |$)/.test(line))).toEqual([
        "    - a (recommended: w): alpha :: tail",
        "    - b",
      ]);
      const cleared = yield* run(["--no-due", "--answer", "a"]);
      expect([
        cleared.exit,
        readState(state, APP).items[0].due,
        readState(state, APP).items[0].ask,
        readState(state, APP).items[0].decided.map((entry: { text: string }) => entry.text),
      ]).toEqual([0, null, null, ["scope is api only", 'Re "Which?": a']]);
    }),
  );
});

const command = (env: Record<string, string>, args: string[]) =>
  Effect.map(cli(args, env), (done) => [done.exit, done.stdout + done.stderr]);
const prepared = () =>
  Effect.gen(function* () {
    const { state, cfg } = yield* started((made) => cliState(made));
    yield* withProc(itemAdd(cfg, "app", { title: "fix login", json: false, now: NOW }));
    yield* withProc(findingAdd(cfg, "app", finding({ from: "i1" })));
    return { state, cfg };
  });

eachBackend("single-record CLI reads and refusals", () => {
  it.effect("renders items and findings and shares the single-record JSON view with MCP", () =>
    Effect.gen(function* () {
      const { state, cfg } = yield* prepared();
      const env = cliEnv(state, COORDINATOR);
      expect((yield* command(env, ["item", "close", "i1", "--outcome-md", "**Shipped**"]))[0]).toBe(
        0,
      );
      const itemMarkdown = yield* command(env, ["backlog", "show", "i1"]);
      expect(itemMarkdown).toEqual([0, expect.stringContaining("  - outcome: **Shipped**")]);
      const findingMarkdown = yield* command(env, ["backlog", "show", "f2"]);
      expect(findingMarkdown).toEqual([0, expect.stringContaining("  - detail:")]);
      for (const [id, kind] of [
        ["i1", "item"],
        ["f2", "finding"],
      ] as const) {
        const [mcp] = yield* withProc(
          backlogView(cfg, "app", { id, done: false, policies: false, verbose: false }),
        );
        expect(JSON.parse(mcp ?? "{}")).toMatchObject({ kind, [kind]: { id } });
        expect(yield* command(env, ["backlog", "show", id, "--json"])).toEqual([0, `${mcp}\n`]);
        expect(yield* command(env, [kind, "show", id, "--json"])).toEqual([0, `${mcp}\n`]);
      }
      expect(yield* command(env, ["backlog", "show", "i99", "--json"])).toEqual([
        1,
        "refused: no item or finding i99 in app\n",
      ]);
    }),
  );

  it.effect("lists open ask ids when the supplied one does not match", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const env = cliEnv(state, COORDINATOR);
      for (const id of ["i1", "i1", "f2", "f2"]) {
        expect((yield* command(env, ["ask", id, "--question", "Which?"]))[0]).toBe(0);
      }
      expect(yield* command(env, ["item", "answer", "i1", "--ask-id", "a99", "yes"])).toEqual([
        1,
        "refused: i1 has no open ask a99; open ask ids: a1, a2\n",
      ]);
      expect(
        yield* command(env, ["finding", "answer", "f2", "--ask-id", "a99", "--answer", "yes"]),
      ).toEqual([1, "refused: f2 has no open ask a99; open ask ids: a3, a4\n"]);
    }),
  );

  it.effect("names the matching command when the record id has the other kind", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const env = cliEnv(state, COORDINATOR);
      expect([
        yield* command(env, ["item", "close", "f2", "--outcome-md", "fixed"]),
        yield* command(env, ["item", "update", "f2", "--status", "building"]),
        yield* command(env, ["item", "answer", "f2", "yes"]),
        yield* command(env, ["finding", "close", "i1", "--outcome-md", "fixed"]),
        yield* command(env, ["finding", "answer", "i1", "--ask-id", "a1", "--answer", "yes"]),
      ]).toEqual([
        [1, 'refused: f2 is a finding; use coordinate finding close f2 --outcome-md "<outcome>"\n'],
        [1, 'refused: f2 is a finding; use coordinate finding edit f2 --title "<title>"\n'],
        [
          1,
          'refused: f2 is a finding; use coordinate finding answer f2 --ask-id <ask-id> --answer "<answer>"\n',
        ],
        [1, 'refused: i1 is an item; use coordinate item close i1 --outcome-md "<outcome>"\n'],
        [1, 'refused: i1 is an item; use coordinate item answer i1 --ask-id <ask-id> "<answer>"\n'],
      ]);
    }),
  );
});

const mutations = (): string[][] => [
  ["backlog", "policy", "add", "ship it"],
  ["backlog", "focus", "login v2"],
  ["item", "add", "another"],
  ["item", "update", "i1", "--decided", "scope is api only"],
  ["item", "close", "i1", "--outcome", "shipped"],
  ["finding", "close", "f2", "--outcome", "fixed"],
  ["finding", "promote", "f2"],
];

eachBackend("coordinator-only mutations", () => {
  it.effect("refuses every mutation but finding add from a delegate, even with --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const env = cliEnv(state, { "fleet.domain": "app", "fleet.session": "s-parent" });
      const before = stateSnapshot(state, APP);
      expect(
        yield* Effect.forEach(mutations(), (args) => command(env, [...args, "--domain", "app"])),
      ).toEqual(
        mutations().map(() => [
          1,
          "refused: only a coordinator changes the backlog, and terminal t1 is not labelled as one; a delegate records what it notices with coordinate finding add\n",
        ]),
      );
      expect(stateSnapshot(state, APP)).toBe(before);
      expect(
        yield* command(env, [
          "finding",
          "add",
          "flaky test",
          "--kind",
          "issue",
          "--from",
          "i1",
          "--detail-md",
          FINDING_DETAIL,
          "--domain",
          "app",
        ]),
      ).toEqual([0, "added f3: flaky test\n"]);
    }),
  );

  it.effect("lets another domain's coordinator route an item in with --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const env = cliEnv(state, { "fleet.role": "coordinator", "fleet.domain": "web" });
      expect(
        yield* command(env, ["item", "add", "rotate keys (from web)", "--domain", "app"]),
      ).toEqual([0, "added i3: rotate keys (from web)\n"]);
      expect(readState(state, APP).items.map((item: { title: string }) => item.title)).toEqual([
        "fix login",
        "rotate keys (from web)",
      ]);
    }),
  );

  it.effect("lets the domain's coordinator run them, with or without --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const env = cliEnv(state, COORDINATOR);
      expect([
        yield* command(env, ["backlog", "focus", "login v2"]),
        yield* command(env, ["item", "close", "i1", "--outcome", "shipped", "--domain", "app"]),
      ]).toEqual([
        [0, "focus: login v2\n"],
        [0, "done i1: shipped\n"],
      ]);
      expect([readState(state, APP).focus, readState(state, APP).items[0].status]).toEqual([
        "login v2",
        "done",
      ]);
    }),
  );

  it.effect("records an answer from outside a terminal with --domain, and nothing else", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      expect(
        yield* command(cliEnv(state, COORDINATOR), [
          "item",
          "update",
          "i1",
          "--status",
          "waiting-user",
          "--ask",
          "Which provider?",
          "--option",
          "-none-",
          "--option",
          "okta",
        ]),
      ).toEqual([0, "updated i1 [waiting-user] fix login\n"]);
      expect(readState(state, APP).items[0].ask).toEqual({
        id: "a1",
        question: "Which provider?",
        context: null,
        options: ["-none-", "okta"],
        rec: null,
        recReason: null,
        discuss: null,
      });
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      const before = stateSnapshot(state, APP);
      expect(yield* command(outside, ["item", "answer", "i1", "okta"])).toEqual([
        1,
        "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
      ]);
      expect(
        (yield* command(outside, [
          "item",
          "update",
          "i1",
          "--answer",
          "okta",
          "--domain",
          "app",
        ]))[0],
      ).toBe(2);
      expect(stateSnapshot(state, APP)).toBe(before);
      expect(
        yield* command(outside, ["item", "answer", "--domain", "app", "--", "i1", "-none-"]),
      ).toEqual([0, "updated i1 [answered] fix login\n"]);
      expect([
        readState(state, APP).items[0].ask,
        readState(state, APP).items[0].decided.map((d: { text: string }) => d.text),
      ]).toEqual([null, ['Re "Which provider?": -none-']]);
    }),
  );

  it.effect("promotes and closes findings from outside a terminal with --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      yield* withProc(findingAdd(yield* config(state), "app", finding({ title: "old crash" })));
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      const before = stateSnapshot(state, APP);
      expect([
        yield* command(outside, ["finding", "promote", "f2"]),
        yield* command(outside, [
          "finding",
          "close",
          "f3",
          "--outcome",
          "duplicate",
          "--dismissed",
        ]),
      ]).toEqual([
        [
          1,
          "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
        ],
        [
          1,
          "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
        ],
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
      expect([
        yield* command(outside, ["finding", "promote", "--domain", "app", "--", "f2"]),
        yield* command(outside, [
          "finding",
          "close",
          "--domain",
          "app",
          "--dismissed",
          "--outcome",
          "Dismissed from the Backlog panel",
          "--",
          "f3",
        ]),
      ]).toEqual([
        [0, "promoted f2 to i4: flaky test\n"],
        [0, "dismissed f3: Dismissed from the Backlog panel\n"],
      ]);
      expect(
        readState(state, APP).findings.map(
          (entry: { id: string; status: string; outcome: string }) => [
            entry.id,
            entry.status,
            entry.outcome,
          ],
        ),
      ).toEqual([
        ["f2", "acted", "promoted to i4"],
        ["f3", "dismissed", "Dismissed from the Backlog panel"],
      ]);
    }),
  );

  it.effect(
    "runs finding promote with --title and --json, and refuses unknown or closed findings with no write",
    () =>
      Effect.gen(function* () {
        const { state } = yield* prepared();
        const env = cliEnv(state, COORDINATOR);
        const promoted = yield* cli(
          ["finding", "promote", "f2", "--title", "stabilize the test", "--json"],
          env,
        );
        const after = readState(state, APP);
        expect([promoted.exit, JSON.parse(promoted.stdout)]).toEqual([
          0,
          { item: after.items[1], finding: after.findings[0] },
        ]);
        expect([after.items[1].id, after.items[1].title, after.findings[0].outcome]).toEqual([
          "i3",
          "stabilize the test",
          "promoted to i3",
        ]);
        const before = stateSnapshot(state, APP);
        expect([
          yield* command(env, ["finding", "promote", "f2"]),
          yield* command(env, ["finding", "promote", "f9"]),
          yield* command(env, ["finding", "promote", "i1"]),
        ]).toEqual([
          [1, "refused: f2 is already acted\n"],
          [1, "refused: no finding f9 in app\n"],
          [1, "refused: i1 is an item; use coordinate item show i1\n"],
        ]);
        expect(stateSnapshot(state, APP)).toBe(before);
      }),
  );

  it.effect("allows boundary edits from outside a terminal with --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const owned = join(dir(), "owned");
      const adjacent = join(dir(), "adjacent");
      const missing = join(dir(), "missing");
      mkdirSync(owned);
      mkdirSync(adjacent);
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);

      expect(yield* command(outside, ["backlog", "boundary", "add", owned])).toEqual([
        1,
        "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
      ]);
      expect(yield* command(outside, ["backlog", "boundary", "rm", owned])).toEqual([
        1,
        "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
      ]);

      expect(
        yield* command(outside, ["backlog", "boundary", "add", owned, "--domain", "app", "--json"]),
      ).toEqual([0, `${JSON.stringify({ owned: [owned], adjacent: [] }, null, 2)}\n`]);
      expect(
        yield* command(outside, [
          "backlog",
          "boundary",
          "add",
          adjacent,
          "--adjacent",
          "--domain",
          "app",
          "--json",
        ]),
      ).toEqual([0, `${JSON.stringify({ owned: [owned], adjacent: [adjacent] }, null, 2)}\n`]);
      expect(readState(state, APP).boundary).toEqual({ owned: [owned], adjacent: [adjacent] });

      expect(
        yield* command(outside, ["backlog", "boundary", "add", owned, "--domain", "app"]),
      ).toEqual([1, `refused: ${owned} is already in the owned Boundary\n`]);
      expect(
        yield* command(outside, ["backlog", "boundary", "add", missing, "--domain", "app"]),
      ).toEqual([1, `refused: ${missing} does not exist\n`]);
      expect(
        yield* command(outside, ["backlog", "boundary", "rm", owned, "--domain", "app", "--json"]),
      ).toEqual([0, `${JSON.stringify({ owned: [], adjacent: [adjacent] }, null, 2)}\n`]);
      expect(
        yield* command(outside, [
          "backlog",
          "boundary",
          "rm",
          adjacent,
          "--domain",
          "app",
          "--json",
        ]),
      ).toEqual([0, `${JSON.stringify({ owned: [], adjacent: [] }, null, 2)}\n`]);
      expect(readState(state, APP).boundary).toEqual({ owned: [], adjacent: [] });
      expect(
        yield* command(outside, ["backlog", "boundary", "rm", missing, "--domain", "app"]),
      ).toEqual([1, `refused: ${missing} is not in the owned Boundary\n`]);
    }),
  );

  it.effect(
    "refuses an answer from a delegate or another non-coordinator terminal, even with --domain",
    () =>
      Effect.gen(function* () {
        const { state } = yield* prepared();
        yield* command(cliEnv(state, COORDINATOR), [
          "item",
          "update",
          "i1",
          "--ask",
          "Which provider?",
        ]);
        const before = stateSnapshot(state, APP);
        expect([
          yield* command(cliEnv(state, { "fleet.domain": "app", "fleet.session": "s-parent" }), [
            "item",
            "answer",
            "i1",
            "okta",
            "--domain",
            "app",
          ]),
          yield* command(cliEnv(state, {}), ["item", "answer", "i1", "okta", "--domain", "app"]),
        ]).toEqual([
          [
            1,
            "refused: only a coordinator changes the backlog, and terminal t1 is not labelled as one; a delegate records what it notices with coordinate finding add\n",
          ],
          [
            1,
            "refused: only a coordinator changes the backlog, and terminal t1 is not labelled as one; a delegate records what it notices with coordinate finding add\n",
          ],
        ]);
        expect(stateSnapshot(state, APP)).toBe(before);
      }),
  );

  it.effect("closes an item from outside a terminal with --domain, and refuses it without", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      const before = stateSnapshot(state, APP);
      expect(
        yield* command(outside, [
          "item",
          "close",
          "--dismissed",
          "--outcome",
          "Dismissed",
          "--",
          "i1",
        ]),
      ).toEqual([
        1,
        "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
      expect(
        yield* command(outside, [
          "item",
          "close",
          "--domain",
          "app",
          "--dismissed",
          "--outcome",
          "Dismissed from the answer flow",
          "--",
          "i1",
        ]),
      ).toEqual([0, "dismissed i1: Dismissed from the answer flow\n"]);
      expect([
        readState(state, APP).items[0].status,
        readState(state, APP).items[0].outcome,
      ]).toEqual(["dismissed", "Dismissed from the answer flow"]);
    }),
  );

  it.effect("changes only an item's status from outside a terminal with --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      const before = stateSnapshot(state, APP);
      expect([
        yield* command(outside, ["item", "update", "--status", "parked", "--", "i1"]),
        yield* command(outside, [
          "item",
          "update",
          "--status",
          "parked",
          "--decided",
          "on hold",
          "--domain",
          "app",
          "--",
          "i1",
        ]),
        yield* command(outside, [
          "item",
          "update",
          "--status",
          "delegated",
          "--domain",
          "app",
          "--",
          "i1",
        ]),
        yield* command(outside, [
          "item",
          "update",
          "--status",
          "waiting-user",
          "--domain",
          "app",
          "--",
          "i1",
        ]),
        yield* command(outside, [
          "item",
          "update",
          "--status",
          "done",
          "--domain",
          "app",
          "--",
          "i1",
        ]),
      ]).toEqual([
        [
          1,
          "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
        ],
        [
          2,
          "could not check: Unchecked: HC_TERMINAL_ID is unset, so this terminal's role cannot be checked: run this inside a Herdr terminal\n",
        ],
        ...["delegated", "waiting-user", "done"].map(() => [
          1,
          "refused: from outside a Herdr terminal, item update sets only --status open, building, in-review, parked; close an item with item close\n",
        ]),
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
      expect(
        yield* command(outside, [
          "item",
          "update",
          "--status",
          "parked",
          "--domain",
          "app",
          "--",
          "i1",
        ]),
      ).toEqual([0, "updated i1 [parked] fix login\n"]);
      expect(readState(state, APP).items[0].status).toBe("parked");
      expect(
        yield* command(outside, [
          "item",
          "update",
          "--status",
          "open",
          "--domain",
          "app",
          "--",
          "i1",
        ]),
      ).toEqual([0, "updated i1 [open] fix login\n"]);
      expect(readState(state, APP).items[0].status).toBe("open");
    }),
  );

  it.effect("treats a -md flag beside --status as a full update from outside a terminal", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      const before = stateSnapshot(state, APP);
      expect(
        yield* Effect.forEach(
          ["--decided-md", "--outcome-md", "--note-md", "--answer-md", "--ask-md"],
          (flag) =>
            command(outside, [
              "item",
              "update",
              "--status",
              "parked",
              flag,
              "x",
              "--domain",
              "app",
              "--",
              "i1",
            ]),
        ),
      ).toEqual(
        Array.from({ length: 5 }, () => [
          2,
          "could not check: Unchecked: HC_TERMINAL_ID is unset, so this terminal's role cannot be checked: run this inside a Herdr terminal\n",
        ]),
      );
      expect(stateSnapshot(state, APP)).toBe(before);
    }),
  );

  it.effect("refuses a status change from a delegate terminal, even with --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const before = stateSnapshot(state, APP);
      expect(
        yield* command(cliEnv(state, { "fleet.domain": "app", "fleet.session": "s-parent" }), [
          "item",
          "update",
          "--status",
          "parked",
          "--domain",
          "app",
          "--",
          "i1",
        ]),
      ).toEqual([
        1,
        "refused: only a coordinator changes the backlog, and terminal t1 is not labelled as one; a delegate records what it notices with coordinate finding add\n",
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
    }),
  );

  it.effect("refuses every other mutation from outside a terminal", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      const before = stateSnapshot(state, APP);
      const others = mutations().filter(
        ([group, verb]) =>
          !(group === "item" && verb === "close") &&
          !(group === "finding" && (verb === "close" || verb === "promote")) &&
          !(group === "backlog" && verb === "focus"),
      );
      expect(
        yield* Effect.forEach(others, (args) =>
          Effect.map(command(outside, [...args, "--domain", "app"]), ([code]) => code),
        ),
      ).toEqual(others.map(() => 2));
      expect(stateSnapshot(state, APP)).toBe(before);
    }),
  );

  it.effect(
    "accepts the panel's edits from outside a terminal and records each for the watcher",
    () =>
      Effect.gen(function* () {
        const { state } = yield* prepared();
        const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
        const inside = cliEnv(state, COORDINATOR);
        expect(
          (yield* command(inside, [
            "item",
            "update",
            "i1",
            "--decided-md",
            "api only",
            "--domain",
            "app",
          ]))[0],
        ).toBe(0);
        expect(
          (yield* command(inside, [
            "backlog",
            "policy",
            "add",
            "--md",
            "ship it",
            "--domain",
            "app",
          ]))[0],
        ).toBe(0);
        const key = decisionKey(readState(state, APP).items[0].decided[0], 0);
        const runs = yield* Effect.forEach(
          [
            ["item", "edit", "i1", "--title", "fix signup"],
            ["item", "edit", "i1", "--decision", key, "--md", "api **and** cli"],
            ["finding", "edit", "f2", "--detail-md", "fails **often**"],
            ["backlog", "policy", "replace", "p1", "--md", "ship it **now**"],
            ["backlog", "focus", "--md", "login v2"],
          ],
          (args) => command(outside, [...args, "--domain", "app"]),
        );
        expect(runs.map(([code]) => code)).toEqual([0, 0, 0, 0, 0]);
        const doc = readState(state, APP);
        expect(
          doc.edits.map((edit: Record<string, unknown>) => [
            edit.id,
            edit.record,
            edit.field,
            edit.old,
            edit.new,
          ]),
        ).toEqual([
          ["c1", "i1", "title", "fix login", "fix signup"],
          ["c2", "i1", "decision", "api only", "api **and** cli"],
          ["c3", "f2", "detail", doc.edits[2].old, "fails **often**"],
          ["c4", "p1", "policy", "ship it", "ship it **now**"],
          ["c5", "focus", "focus", null, "login v2"],
        ]);
        // A stale key is refused, and deleting by the live key records the delete.
        const liveKey = decisionKey(doc.items[0].decided[0], 0);
        expect(
          yield* command(outside, [
            "item",
            "edit",
            "i1",
            "--decision",
            key,
            "--remove",
            "--domain",
            "app",
          ]),
        ).toEqual([
          1,
          `refused: i1 has no decision ${key}; it changed since it was read, so reload and try again (its decisions now: ${liveKey})\n`,
        ]);
        expect(
          yield* command(outside, [
            "item",
            "edit",
            "i1",
            "--decision",
            liveKey,
            "--remove",
            "--domain",
            "app",
          ]),
        ).toEqual([0, `removed decision ${liveKey} from i1\n`]);
        expect(
          (yield* command(outside, ["backlog", "policy", "rm", "p1", "--domain", "app"]))[0],
        ).toBe(0);
        expect(
          readState(state, APP)
            .edits.slice(5)
            .map((edit: Record<string, unknown>) => [edit.field, edit.new]),
        ).toEqual([
          ["decision", null],
          ["policy", null],
        ]);
      }),
  );

  it.effect("accepts the panel's exact argv, including Markdown that starts with a dash", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const inside = cliEnv(state, COORDINATOR);
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      const [owned, next] = [dir(), dir()];
      expect(
        yield* Effect.forEach(
          [
            ["item", "update", "i1", "--decided-md", "api only", "--domain", "app"],
            ["backlog", "policy", "add", "--md", "ship it", "--domain", "app"],
            ["backlog", "boundary", "add", owned, "--adjacent", "--domain", "app"],
          ],
          (args) => Effect.map(command(inside, args), ([code]) => code),
        ),
      ).toEqual([0, 0, 0]);
      const key = decisionKey(readState(state, APP).items[0].decided[0], 0);
      const runs = yield* Effect.forEach(
        [
          ["item", "edit", "--domain", "app", "--title=- fix signup", "--", "i1"],
          ["item", "edit", "--domain", "app", "--decision", key, "--md=- a\n- b", "--", "i1"],
          ["finding", "edit", "--domain", "app", "--detail-md=---", "--", "f2"],
          ["backlog", "policy", "replace", "--domain", "app", "--md=- ship it", "--", "p1"],
          ["backlog", "focus", "--domain", "app", "--md=-login v2"],
          ["backlog", "boundary", "replace", "--domain", "app", "--adjacent", "--", owned, next],
        ],
        (args) => Effect.map(command(outside, args), ([code]) => code),
      );
      expect(runs).toEqual([0, 0, 0, 0, 0, 0]);
      const doc = readState(state, APP);
      expect([
        doc.items[0].title,
        doc.items[0].decided[0].markdown,
        doc.findings[0].detailMarkdown,
        doc.policies[0].markdown,
        doc.focusMarkdown,
        doc.boundary.adjacent,
      ]).toEqual(["- fix signup", "- a\n- b", "---", "- ship it", "-login v2", [next]]);
      const liveKey = decisionKey(doc.items[0].decided[0], 0);
      expect(
        yield* Effect.forEach(
          [
            ["item", "edit", "--domain", "app", "--decision", liveKey, "--remove", "--", "i1"],
            ["backlog", "policy", "rm", "--domain", "app", "--", "p1"],
            ["backlog", "boundary", "rm", next, "--domain", "app", "--json"],
          ],
          (args) => Effect.map(command(outside, args), ([code]) => code),
        ),
      ).toEqual([0, 0, 0]);
      expect(
        readState(state, APP).edits.map((edit: Record<string, unknown>) => edit.field),
      ).toEqual([
        "title",
        "decision",
        "detail",
        "policy",
        "focus",
        "adjacent",
        "decision",
        "policy",
        "adjacent",
      ]);
    }),
  );

  it.effect("records nothing for the coordinator's own edits, and refuses bad edit flags", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const inside = cliEnv(state, COORDINATOR);
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      expect(
        yield* command(inside, ["item", "edit", "i1", "--title", "fix signup", "--domain", "app"]),
      ).toEqual([0, "edited title of i1: fix signup\n"]);
      expect(readState(state, APP).edits).toBe(undefined);
      const before = stateSnapshot(state, APP);
      expect([
        yield* command(outside, [
          "item",
          "edit",
          "i1",
          "--title",
          "a",
          "--outcome-md",
          "b",
          "--domain",
          "app",
        ]),
        yield* command(outside, ["item", "edit", "i1", "--decision", "0:x", "--domain", "app"]),
        yield* command(outside, ["item", "edit", "i1", "--outcome-md", "done", "--domain", "app"]),
        yield* command(outside, ["finding", "edit", "f2", "--domain", "app"]),
        yield* command(outside, ["item", "edit", "i1", "--title", "x"]),
      ]).toEqual([
        [1, "refused: pass exactly one of --title, --outcome-md or --decision\n"],
        [
          1,
          "refused: --decision takes exactly one of --md or --remove, and they need --decision\n",
        ],
        [1, "refused: i1 is open; only a closed item has an outcome\n"],
        [1, "refused: pass exactly one of --title, --detail-md or --outcome-md\n"],
        [
          1,
          "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
        ],
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
    }),
  );

  it.effect("refuses an edit from a delegate terminal, even with --domain", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const before = stateSnapshot(state, APP);
      const env = cliEnv(state, { "fleet.domain": "app", "fleet.session": "s-parent" });
      expect(
        yield* command(env, ["item", "edit", "i1", "--title", "x", "--domain", "app"]),
      ).toEqual([
        1,
        "refused: only a coordinator changes the backlog, and terminal t1 is not labelled as one; a delegate records what it notices with coordinate finding add\n",
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
    }),
  );

  it.effect("exits 2 when the caller's role cannot be checked", () =>
    Effect.gen(function* () {
      const { state } = yield* prepared();
      const before = stateSnapshot(state, APP);
      const { HC_TERMINAL_ID: _unset, ...outside } = cliEnv(state, COORDINATOR);
      expect([
        yield* command(outside, [
          "item",
          "update",
          "i1",
          "--decided",
          "scope is api only",
          "--domain",
          "app",
        ]),
        yield* command(cliEnv(state, COORDINATOR, "unavailable"), [
          "item",
          "close",
          "i1",
          "--outcome",
          "shipped",
          "--domain",
          "app",
        ]),
      ]).toEqual([
        [
          2,
          "could not check: Unchecked: HC_TERMINAL_ID is unset, so this terminal's role cannot be checked: run this inside a Herdr terminal\n",
        ],
        [2, "could not check: HerdrError: herdr-core is not answering\n"],
      ]);
      expect(stateSnapshot(state, APP)).toBe(before);
    }),
  );
});
