import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inProcessSandbox } from "./lib/cli-fixture.ts";
import { removeAfterAll } from "./lib/fixture.ts";
import { FAKE_CORE } from "./lib/proc.ts";

const sandbox = inProcessSandbox(removeAfterAll());

type Box = ReturnType<typeof sandbox>;

const leaseNow = (box: Box) =>
  Effect.map(
    box.run(["backlog", "show", "--json", "--domain", "app"]),
    (shown) =>
      (
        JSON.parse(shown.stdout) as {
          lease: { machine: string; address: string; expiry: string };
        }
      ).lease,
  );

// Seed a lease directly to model a coordinator on another machine holding it.
const leased = (box: Box, lease: Record<string, string>) => {
  const path = join(box.state, "backlogs", "app.json");
  const document = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...document, lease }));
};

describe("coordinate start leases", () => {
  it.effect("refuses a second start for a domain with a live lease, naming the holder", () =>
    Effect.gen(function* () {
      const box = sandbox("coordinate-lease-live-");
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      const second = yield* box.run(["start", "app"], { ...box.outside, HC_TERMINAL_ID: "t2" });
      const held = yield* leaseNow(box);
      expect([second.exit, second.stdout, second.stderr]).toEqual([
        1,
        "",
        `refused: app already has a coordinator: ${FAKE_CORE}/t1 holds its lease until ${held.expiry}; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it); use coordinate takeover app for an explicit handoff\n`,
      ]);
      leased(box, { machine: "fake-remote", address: "t1fn", expiry: "2099-01-01T00:00:00.000Z" });
      const elsewhere = yield* box.run(["start", "app"]);
      expect([elsewhere.exit, elsewhere.stderr]).toEqual([
        1,
        "refused: app already has a coordinator: fake-remote/t1fn holds its lease until 2099-01-01T00:00:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it); use coordinate takeover app for an explicit handoff\n",
      ]);
      expect(yield* leaseNow(box)).toEqual({
        machine: "fake-remote",
        address: "t1fn",
        expiry: "2099-01-01T00:00:00.000Z",
      });
    }),
  );

  it.effect("lets a new start take a lease its holder has not renewed for three minutes", () =>
    Effect.gen(function* () {
      const box = sandbox("coordinate-lease-lapsed-");
      expect((yield* box.run(["start", "app"])).exit).toBe(0);
      const lapsed = new Date(Date.now() - 1000).toISOString();
      leased(box, { machine: "fake-remote", address: "t1fn", expiry: lapsed });
      const before = Date.now();
      const started = yield* box.run(["start", "app"]);
      expect([started.exit, started.stderr]).toEqual([0, ""]);
      const { expiry, ...holder } = yield* leaseNow(box);
      expect(holder).toEqual({ machine: FAKE_CORE, address: "t1" });
      // Three minutes from the start that took it.
      expect(
        Date.parse(expiry) - before >= 180_000 && Date.parse(expiry) - Date.now() <= 180_000,
      ).toBe(true);
    }),
  );
});
