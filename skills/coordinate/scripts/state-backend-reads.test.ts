import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inProcessSandbox } from "./lib/cli-fixture.ts";
import type { StateBackend } from "./lib/config.ts";
import { FAKE_HOME, removeAfterAll, stateSnapshot, writeState } from "./lib/fixture.ts";
import { keys } from "./lib/state-store.ts";
import { FAKE_CORE } from "./lib/proc.ts";

const sandbox = inProcessSandbox(removeAfterAll());

describe.each<StateBackend>(["files", "herdr-doc"])("backlog list on %s", (backend) => {
  it.effect(
    "lists every domain with its lease, composed for this machine, and changes nothing",
    () =>
      Effect.gen(function* () {
        const box = sandbox(backend, `coordinate-list-${backend}-`);
        expect((yield* box.run(["start", "app"])).exit).toBe(0);
        expect((yield* box.startOtherDomain("web")).exit).toBe(0);
        const before = backend === "herdr-doc" ? JSON.stringify(box.cores().docs) : "";
        const shown = yield* box.run(["backlog", "list", "--json"], box.outside);
        const app = JSON.parse(
          (yield* box.run(["backlog", "show", "--json", "--domain", "app"])).stdout,
        ) as {
          lease: { expiry: string };
        };
        expect([shown.exit, shown.stderr]).toEqual([0, ""]);
        expect(JSON.parse(shown.stdout)).toEqual({
          machine: FAKE_CORE,
          domains: [
            {
              domain: "app",
              lease: {
                machine: FAKE_CORE,
                address: "t1",
                expiry: app.lease.expiry,
                live: true,
                terminal: "t1",
              },
            },
            {
              domain: "web",
              lease: {
                machine: FAKE_CORE,
                address: "t-web",
                expiry: (
                  JSON.parse(
                    (yield* box.run(["backlog", "show", "--json", "--domain", "web"])).stdout,
                  ) as {
                    lease: { expiry: string };
                  }
                ).lease.expiry,
                live: true,
                terminal: "t-web",
              },
            },
          ],
        });
        const documents = yield* box.run(
          ["backlog", "list", "--json", "--documents", "--domain", "app"],
          box.outside,
        );
        expect(documents.exit).toBe(0);
        expect(JSON.parse(documents.stdout)).toEqual({
          machine: FAKE_CORE,
          domains: [
            {
              domain: "app",
              lease: {
                machine: FAKE_CORE,
                address: "t1",
                expiry: app.lease.expiry,
                live: true,
                terminal: "t1",
              },
              document: app,
              unreadable: null,
              ended: {},
            },
          ],
        });
        if (backend === "herdr-doc") expect(JSON.stringify(box.cores().docs)).toBe(before);
      }),
  );
});

describe.each<StateBackend>(["files", "herdr-doc"])("attention on %s", (backend) => {
  it.effect(
    "returns one read-only fleet summary from documents, queues, watcher state and live delegates",
    () =>
      Effect.gen(function* () {
        const terminals = {
          t2: {
            address: "t2",
            name: "done delegate",
            state: "live",
            parent: "t1",
            labels: { "fleet.domain": "app", "fleet.session": "s-done" },
            status: { state: "done", app: "claude" },
            foreground: { cwd: "/repo", argv: [] },
          },
          t3: {
            address: "t3",
            name: "asked delegate",
            state: "live",
            parent: "t1",
            labels: { "fleet.domain": "app", "fleet.session": "s-asked" },
            status: { state: "idle", app: "claude" },
            foreground: { cwd: "/repo", argv: [] },
          },
        };
        const listed = ["t2", "t3"].map((address) => ({
          address,
          agent: "claude-code",
          cwd: "/repo",
          state: "live",
          status: address === "t2" ? "done" : "idle",
          turn: 1,
          name: address,
          parent: "t1",
          where: "local",
        }));
        const box = sandbox(backend, `coordinate-attention-${backend}-`, terminals, {
          "=ls --json": listed,
        });
        expect((yield* box.run(["start", "app"])).exit).toBe(0);
        expect((yield* box.startOtherDomain("web")).exit).toBe(0);
        expect((yield* box.run(["item", "add", "finished", "--domain", "app"])).exit).toBe(0);
        expect((yield* box.run(["item", "add", "question", "--domain", "app"])).exit).toBe(0);
        expect(
          (yield* box.run([
            "item",
            "update",
            "i2",
            "--status",
            "waiting-user",
            "--ask",
            "Which option?",
            "--option",
            "a :: first",
            "--rec",
            "a",
            "--why",
            "simplest",
            "--domain",
            "app",
          ])).exit,
        ).toBe(0);

        const document = JSON.parse(
          (yield* box.run(["backlog", "show", "--json", "--domain", "app"])).stdout,
        ) as { items: { id: string; delegates: unknown[] }[] };
        const finished = document.items.find((item) => item.id === "i1");
        const question = document.items.find((item) => item.id === "i2");
        if (!finished || !question) throw new Error("test items were not written");
        finished.delegates = [
          {
            name: "done delegate",
            session: "s-done",
            branch: null,
            worktree: null,
            brief: "",
            report: "",
          },
        ];
        question.delegates = [
          {
            name: "asked delegate",
            session: "s-asked",
            branch: null,
            worktree: null,
            brief: "",
            report: "",
          },
        ];
        writeState(box.state, keys.backlog("app"), document);
        writeState(box.state, keys.queue("app"), {
          version: 1,
          nextOrder: 2,
          entries: [{ item: "i1", machine: "local", order: 1 }],
        });
        mkdirSync(join(box.state, "watch"), { recursive: true });
        writeFileSync(
          join(box.state, "watch", "app.json"),
          JSON.stringify({ unreachable: ["nuc"] }),
        );
        writeFileSync(
          join(box.state, "watch", "web.json"),
          JSON.stringify({ unreachable: ["nuc"] }),
        );

        const beforeBacklog = stateSnapshot(box.state, keys.backlog("app"));
        const beforeQueue = stateSnapshot(box.state, keys.queue("app"));
        const beforeDocs = backend === "herdr-doc" ? JSON.stringify(box.cores().docs) : undefined;
        const beforeWatcher = readFileSync(join(box.state, "watch", "app.json"), "utf8");
        const callsBefore = readFileSync(join(box.state, "bin", "calls.log"), "utf8")
          .toString()
          .split("\n")
          .filter(Boolean).length;

        const shown = yield* box.run(["attention", "--json"], box.outside);
        expect([shown.exit, shown.stderr]).toEqual([0, ""]);
        expect(JSON.parse(shown.stdout)).toEqual({
          counts: { asks: 1, delegates: 1, queued: 1, unreachable: 1 },
          domains: [
            { domain: "app", counts: { asks: 1, delegates: 1, queued: 1, unreachable: 1 } },
            { domain: "web", counts: { asks: 0, delegates: 0, queued: 0, unreachable: 1 } },
          ],
        });
        const addedCalls = readFileSync(join(box.state, "bin", "calls.log"), "utf8")
          .toString()
          .split("\n")
          .filter(Boolean)
          .slice(callsBefore);
        expect(addedCalls.filter((call) => call === "ls --json")).toEqual(["ls --json"]);
        expect(stateSnapshot(box.state, keys.backlog("app"))).toBe(beforeBacklog);
        expect(stateSnapshot(box.state, keys.queue("app"))).toBe(beforeQueue);
        expect(readFileSync(join(box.state, "watch", "app.json"), "utf8")).toBe(beforeWatcher);
        if (beforeDocs !== undefined) expect(JSON.stringify(box.cores().docs)).toBe(beforeDocs);
      }),
  );
});

describe("backlog list off the home", () => {
  it.effect(
    "names another machine's lease holder by machine and address, and exits 2 when the home is down",
    () =>
      Effect.gen(function* () {
        const box = sandbox("herdr-doc", "coordinate-list-remote-");
        expect((yield* box.run(["start", "app"])).exit).toBe(0);
        box.setCores((current) => {
          const stored = current.docs[FAKE_HOME]?.["cs.b.app"];
          if (stored === undefined) throw new Error("app has no backlog on the home");
          stored.value = {
            ...(stored.value as Record<string, unknown>),
            lease: { machine: "fake-remote", address: "t1fn", expiry: "2099-01-01T00:00:00.000Z" },
          };
          stored.version += 1;
        });
        const shown = yield* box.run(["backlog", "list", "--json"], box.outside);
        expect(JSON.parse(shown.stdout)).toEqual({
          machine: FAKE_CORE,
          domains: [
            {
              domain: "app",
              lease: {
                machine: "fake-remote",
                address: "t1fn",
                expiry: "2099-01-01T00:00:00.000Z",
                live: true,
                terminal: "fake-remote/t1fn",
              },
            },
          ],
        });
        box.setCores((current) => {
          current.machines[FAKE_HOME] = "down";
        });
        const down = yield* box.run(["backlog", "list", "--json"], box.outside);
        expect([down.exit, down.stdout]).toEqual([2, ""]);
        expect(down.stderr.includes(`the state home ${FAKE_HOME} is unreachable`)).toBe(true);
      }),
  );
});
