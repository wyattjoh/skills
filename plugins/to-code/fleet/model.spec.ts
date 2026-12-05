import { describe, expect, it } from "@effect/vitest";

import { Machine } from "@typeonce/effect-machine";
import { Effect } from "effect";

import {
  advanceTicket,
  advanceWorker,
  createTicket,
  createWorker,
  currentAssignment,
  needsOutcome,
  ticketMachine,
  TicketEvents,
  workerMachine,
  WorkerEvents,
} from "./model.ts";
import { reviewTemplate, validateReview } from "./reports.ts";

const seed = {
  workerId: "impl-1",
  role: "implementor" as const,
  assignment: { id: "assignment-1", goal: "Implement ticket", head: null },
};
const binding = {
  ticketId: "ticket-1",
  reviewerId: "review-1",
  assignmentId: "review-assignment-1",
  base: "b000001",
  head: "c000001",
  currentBase: "b000001",
  currentHead: "c000001",
  filename: ".scratch/review-1.md",
};

const rejection = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<string, A> =>
  Effect.flip(effect).pipe(Effect.map(String));

const reviewingTicket = Effect.gen(function* () {
  let ticket = yield* createTicket({
    ticketId: "ticket-1",
    worktree: "/ticket",
    goal: "Implement",
    integrationBranch: "run/demo",
  });
  ticket = yield* advanceTicket(
    ticket,
    TicketEvents.ImplementationRecorded({
      base: binding.base,
      head: binding.head,
      checks: ["bun test: passed"],
    }),
  );
  return yield* advanceTicket(
    ticket,
    TicketEvents.StartReview({ reviewerAssignment: binding.assignmentId }),
  );
});

describe("assignment stop protocol", () => {
  it.effect("repeated unreported stops remain active and reprompt", () =>
    Effect.gen(function* () {
      let worker = yield* createWorker(seed);
      for (let i = 0; i < 3; i++) worker = yield* advanceWorker(worker, WorkerEvents.TryStop({}));
      expect(worker.state.path).toBe("Active");
      expect(worker.value.reprompts).toBe(3);
      expect(needsOutcome(worker)).toBe(true);
    }),
  );

  it.effect("a recorded question permits waiting and only its correlated answer rearms", () =>
    Effect.gen(function* () {
      let worker = yield* createWorker(seed);
      worker = yield* advanceWorker(
        worker,
        WorkerEvents.QuestionRecorded({
          assignmentId: "assignment-1",
          reportId: "question-1",
          question: "Which behavior?",
        }),
      );
      expect(needsOutcome(worker)).toBe(false);
      expect((yield* advanceWorker(worker, WorkerEvents.TryStop({}))).state.path).toBe(
        "AwaitingAnswer",
      );
      expect(
        yield* rejection(
          advanceWorker(
            worker,
            WorkerEvents.Assign({
              assignment: { id: "assignment-2", goal: "Answer", head: null },
              answerTo: null,
            }),
          ),
        ),
      ).toContain("not allowed");
      worker = yield* advanceWorker(
        worker,
        WorkerEvents.Assign({
          assignment: { id: "assignment-2", goal: "Answer", head: null },
          answerTo: "question-1",
        }),
      );
      expect(needsOutcome(worker)).toBe(true);
      expect(currentAssignment(worker)?.id).toBe("assignment-2");
      expect(
        yield* rejection(
          advanceWorker(
            worker,
            WorkerEvents.ImplementationRecorded({
              assignmentId: "assignment-1",
              reportId: "old",
              outcome: "completed",
            }),
          ),
        ),
      ).toContain("not allowed");
    }),
  );

  it.effect("reviewers cannot bypass file validation through implementation completion", () =>
    Effect.gen(function* () {
      const worker = yield* createWorker({
        ...seed,
        role: "reviewer",
        assignment: { ...seed.assignment, head: binding.head },
      });
      expect(
        yield* rejection(
          advanceWorker(
            worker,
            WorkerEvents.ImplementationRecorded({
              assignmentId: "assignment-1",
              reportId: "report-1",
              outcome: "failed",
            }),
          ),
        ),
      ).toContain("not allowed");
      expect(
        yield* rejection(
          advanceWorker(
            worker,
            WorkerEvents.ReviewRecorded({
              assignmentId: "assignment-1",
              reportId: "report-1",
              head: "stale",
            }),
          ),
        ),
      ).toContain("not allowed");
      const reported = yield* advanceWorker(
        worker,
        WorkerEvents.ReviewRecorded({
          assignmentId: "assignment-1",
          reportId: "report-1",
          head: binding.head,
        }),
      );
      expect(needsOutcome(reported)).toBe(false);
    }),
  );

  it.effect("active work cannot retire or be overwritten by a new dispatch", () =>
    Effect.gen(function* () {
      const worker = yield* createWorker(seed);
      expect(yield* rejection(advanceWorker(worker, WorkerEvents.Retire({})))).toContain(
        "not allowed",
      );
      expect(
        yield* rejection(
          advanceWorker(
            worker,
            WorkerEvents.Assign({ assignment: { ...seed.assignment, id: "new" }, answerTo: null }),
          ),
        ),
      ).toContain("not allowed");
    }),
  );

  it.effect("schema codecs restore actual Machine snapshots", () =>
    Effect.gen(function* () {
      const worker = yield* createWorker(seed);
      const encoded = yield* Machine.encodeSnapshot(workerMachine, worker);
      const restored = yield* Machine.decodeSnapshot(
        workerMachine,
        JSON.parse(JSON.stringify(encoded)),
      );
      expect(restored).toEqual(worker);
    }),
  );
});

describe("ticket review and landing", () => {
  it.effect("findings lead to fixes and implementor-requested re-review", () =>
    Effect.gen(function* () {
      let ticket = yield* reviewingTicket;
      ticket = yield* advanceTicket(
        ticket,
        TicketEvents.FindingsRecorded({
          base: binding.base,
          head: binding.head,
          reviewerAssignment: binding.assignmentId,
          checks: ["passed"],
          filename: binding.filename,
        }),
      );
      expect(ticket.state.path).toBe("Fixing");
      expect(
        yield* rejection(
          advanceTicket(
            ticket,
            TicketEvents.FixesRecorded({
              base: binding.base,
              head: binding.head,
              checks: ["passed"],
              reviewerAssignment: "review-assignment-2",
            }),
          ),
        ),
      ).toContain("not allowed");
      ticket = yield* advanceTicket(
        ticket,
        TicketEvents.FixesRecorded({
          base: binding.base,
          head: "c000002",
          checks: ["passed"],
          reviewerAssignment: "review-assignment-2",
        }),
      );
      expect(ticket.state.path).toBe("Reviewing");
    }),
  );

  it.effect(
    "approval is insufficient until delivered; landing requires current checks and ancestry",
    () =>
      Effect.gen(function* () {
        let ticket = yield* reviewingTicket;
        const evidence = {
          base: binding.base,
          head: binding.head,
          checks: ["passed"],
          reviewerAssignment: binding.assignmentId,
          filename: binding.filename,
        };
        ticket = yield* advanceTicket(ticket, TicketEvents.ApprovalRecorded(evidence));
        const land = {
          head: binding.head,
          checkedHead: binding.head,
          integrationHead: "d000001",
          ancestryVerified: true,
        };
        expect(yield* rejection(advanceTicket(ticket, TicketEvents.LandVerified(land)))).toContain(
          "not allowed",
        );
        ticket = yield* advanceTicket(
          ticket,
          TicketEvents.ApprovalDelivered({
            head: binding.head,
            reviewerAssignment: binding.assignmentId,
          }),
        );
        expect(
          yield* rejection(
            advanceTicket(ticket, TicketEvents.LandVerified({ ...land, ancestryVerified: false })),
          ),
        ).toContain("not allowed");
        expect(
          yield* rejection(
            advanceTicket(ticket, TicketEvents.LandVerified({ ...land, checkedHead: "stale" })),
          ),
        ).toContain("not allowed");
        ticket = yield* advanceTicket(ticket, TicketEvents.LandVerified(land));
        expect(ticket.state.path).toBe("Landed");
        expect(
          yield* Machine.decodeSnapshot(
            ticketMachine,
            yield* Machine.encodeSnapshot(ticketMachine, ticket),
          ),
        ).toEqual(ticket);
      }),
  );

  it.effect("head movement invalidates approval and forces new work", () =>
    Effect.gen(function* () {
      let ticket = yield* reviewingTicket;
      ticket = yield* advanceTicket(
        ticket,
        TicketEvents.ApprovalRecorded({
          base: binding.base,
          head: binding.head,
          checks: ["passed"],
          reviewerAssignment: binding.assignmentId,
          filename: binding.filename,
        }),
      );
      ticket = yield* advanceTicket(ticket, TicketEvents.HeadChanged({}));
      expect(ticket.state.path).toBe("Implementing");
      expect(
        yield* rejection(
          advanceTicket(
            ticket,
            TicketEvents.ApprovalDelivered({
              head: binding.head,
              reviewerAssignment: binding.assignmentId,
            }),
          ),
        ),
      ).toContain("not allowed");
    }),
  );
});

describe("shared review Markdown validation", () => {
  it.effect("valid approval and findings use the same binding", () =>
    Effect.gen(function* () {
      const report = yield* validateReview(
        binding.filename,
        reviewTemplate(binding, "approved"),
        binding,
      );
      expect(report.verdict).toBe("approved");
      expect(report.findings).toEqual([]);
      const changes = yield* validateReview(
        binding.filename,
        reviewTemplate(binding, "changes_requested"),
        binding,
      );
      expect(changes.findings[0]?.severity).toBe("medium");
    }),
  );

  it.effect(
    "rejects missing metadata, wrong file, stale assignment/head, and contradictory approval",
    () =>
      Effect.gen(function* () {
        const valid = reviewTemplate(binding, "approved");
        expect(yield* rejection(validateReview(binding.filename, "# Review\n", binding))).toContain(
          "ticket field",
        );
        expect(yield* rejection(validateReview(".scratch/wrong.md", valid, binding))).toContain(
          "filename",
        );
        expect(
          yield* rejection(
            validateReview(
              binding.filename,
              valid.replace(binding.assignmentId, "old-assignment"),
              binding,
            ),
          ),
        ).toContain("assignmentId");
        expect(
          yield* rejection(
            validateReview(binding.filename, valid, { ...binding, currentHead: "c000002" }),
          ),
        ).toContain("stale");
        expect(
          yield* rejection(
            validateReview(
              binding.filename,
              valid.replace("None.", "- [high] Unfixed issue"),
              binding,
            ),
          ),
        ).toContain("medium-or-higher");
      }),
  );
});
