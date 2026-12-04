import { describe, expect, it } from "bun:test";
import {
  addAskToFinding,
  addFinding,
  addItem,
  answerFinding,
  promoteFinding,
  updateItem,
} from "./ops.ts";
import { emptyBacklog } from "./ops.ts";
import { hasMatchingOpenAsk } from "./schema.ts";

const askInput = (id: string, ask: string) => ({
  id,
  appendAsk: true,
  status: undefined,
  outcome: undefined,
  decided: [],
  touch: [],
  untouch: [],
  due: undefined,
  ask,
  context: undefined,
  options: [],
  rec: undefined,
  why: undefined,
  answer: undefined,
  now: "2026-11-30T00:00:00.000Z",
});

describe("multiple open asks", () => {
  it("appends several asks to one item with distinct ids", () => {
    const initial = addItem(emptyBacklog("test", null), { title: "item", now: "2026-11-30" });
    if (!initial.ok) throw new Error(initial.reason);
    const first = updateItem(initial.backlog, askInput("i1", "First question?"));
    if (!first.ok) throw new Error(first.reason);
    const second = updateItem(first.backlog, askInput("i1", "Second question?"));
    if (!second.ok) throw new Error(second.reason);
    expect(second.value.asks?.map(({ id }) => id)).toEqual(["a1", "a2"]);
    expect(hasMatchingOpenAsk(second.backlog, "  Second   question?  ")).toBe(true);
    expect(hasMatchingOpenAsk(second.backlog, "Question not recorded?")).toBe(false);
    expect(
      hasMatchingOpenAsk(second.backlog, "Second question? With context the prompt adds."),
    ).toBe(true);
    expect(hasMatchingOpenAsk(second.backlog, "Second question?extra")).toBe(false);
    expect(hasMatchingOpenAsk(second.backlog, "Second")).toBe(false);
  });

  it("answers a selected item ask and leaves the other open", () => {
    const initial = addItem(emptyBacklog("test", null), { title: "item", now: "2026-11-30" });
    if (!initial.ok) throw new Error(initial.reason);
    const first = updateItem(initial.backlog, askInput("i1", "First question?"));
    if (!first.ok) throw new Error(first.reason);
    const second = updateItem(first.backlog, askInput("i1", "Second question?"));
    if (!second.ok) throw new Error(second.reason);
    const asks = second.value.asks ?? [];
    const [firstAsk, secondAsk] = asks;
    if (!firstAsk || !secondAsk) throw new Error("both asks should be recorded");
    const stale = updateItem(second.backlog, {
      ...askInput("i1", ""),
      ask: undefined,
      askId: "a1",
      answer: "yes",
      expectedAsk: JSON.stringify(secondAsk),
    });
    expect(stale).toEqual({
      ok: false,
      reason: "i1's ask changed; refresh it before answering",
    });
    const answered = updateItem(second.backlog, {
      ...askInput("i1", ""),
      ask: undefined,
      askId: "a1",
      answer: "yes",
      expectedAsk: JSON.stringify(firstAsk),
    });
    if (!answered.ok) throw new Error(answered.reason);
    expect(answered.value.asks?.map(({ id }) => id)).toEqual(["a2"]);
    expect(answered.value.answered[0]?.id).toBe("a1");
  });

  it("moves open finding asks onto the item when the finding is promoted", () => {
    const added = addFinding(emptyBacklog("test", null), {
      kind: "issue",
      title: "finding",
      detail: "detail",
      path: undefined,
      from: undefined,
      source: undefined,
      now: "2026-11-30",
    });
    if (!added.ok) throw new Error(added.reason);
    const asked = addAskToFinding(added.backlog, askInput("f1", "Keep it open?"));
    if (!asked.ok) throw new Error(asked.reason);
    const promoted = promoteFinding(asked.backlog, {
      id: "f1",
      title: undefined,
      now: "2026-11-30T00:00:00.000Z",
    });
    if (!promoted.ok) throw new Error(promoted.reason);
    expect(promoted.value.item.status).toBe("waiting-user");
    expect(promoted.value.item.asks?.map(({ id }) => id)).toEqual(["a1"]);
    expect(promoted.value.finding.asks).toEqual([]);
  });

  it("adds and answers multiple finding asks independently", () => {
    const initial = addFinding(emptyBacklog("test", null), {
      kind: "issue",
      title: "finding",
      detail: "detail",
      path: undefined,
      from: undefined,
      source: undefined,
      now: "2026-11-30",
    });
    if (!initial.ok) throw new Error(initial.reason);
    const first = addAskToFinding(initial.backlog, askInput("f1", "First question?"));
    if (!first.ok) throw new Error(first.reason);
    const second = addAskToFinding(first.backlog, askInput("f1", "Second question?"));
    if (!second.ok) throw new Error(second.reason);
    expect(second.value.asks?.map(({ id }) => id)).toEqual(["a1", "a2"]);
    expect(hasMatchingOpenAsk(second.backlog, "Second question?")).toBe(true);
    const asks = second.value.asks ?? [];
    const [firstAsk, secondAsk] = asks;
    if (!firstAsk || !secondAsk) throw new Error("both asks should be recorded");
    const stale = answerFinding(second.backlog, {
      id: "f1",
      askId: "a1",
      answer: "Yes",
      expectedAsk: JSON.stringify(secondAsk),
      now: "2026-11-30T00:00:00.000Z",
    });
    expect(stale).toEqual({
      ok: false,
      reason: "f1's ask changed; refresh it before answering",
    });
    const answered = answerFinding(second.backlog, {
      id: "f1",
      askId: "a1",
      answer: "Yes",
      expectedAsk: JSON.stringify(firstAsk),
      now: "2026-11-30T00:00:00.000Z",
    });
    if (!answered.ok) throw new Error(answered.reason);
    expect(answered.value.asks?.map(({ id }) => id)).toEqual(["a2"]);
    expect(answered.value.answered?.[0]?.answer).toBe("Yes");
    expect(hasMatchingOpenAsk(answered.backlog, "First question?")).toBe(false);
    expect(hasMatchingOpenAsk(answered.backlog, "First question?")).toBe(false);
    expect(hasMatchingOpenAsk(answered.backlog, "Second question?")).toBe(true);
  });

  it("accepts an answer containing r or n and refuses a two-line answer", () => {
    const initial = addFinding(emptyBacklog("test", null), {
      kind: "issue",
      title: "finding",
      detail: "detail",
      path: undefined,
      from: undefined,
      source: undefined,
      now: "2026-11-30",
    });
    if (!initial.ok) throw new Error(initial.reason);
    const asked = addAskToFinding(initial.backlog, askInput("f1", "Keep it?"));
    if (!asked.ok) throw new Error(asked.reason);
    const twoLines = answerFinding(asked.backlog, {
      id: "f1",
      askId: "a1",
      answer: "Drop\nnow",
      now: "2026-11-30T00:00:00.000Z",
    });
    expect(twoLines).toEqual({ ok: false, reason: "answer must be one line" });
    const answered = answerFinding(asked.backlog, {
      id: "f1",
      askId: "a1",
      answer: "Drop",
      now: "2026-11-30T00:00:00.000Z",
    });
    if (!answered.ok) throw new Error(answered.reason);
    expect(answered.value.answered?.[0]?.answer).toBe("Drop");
  });
});
