import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, deliver, HIGH, isNotice, LOW, twoPc, versions, visible, type TwoPc } from "./testing/two-pcs.ts";

afterEach(closeTwoPcs);

const liked: Partial<Message> = { reactions: [{ emoji: "👍", by: "user" }] };

/** A's answer sits in both chats, and B has put it into one order with its own rows. A has not heard of that yet. */
async function answerMovedOnB(writerA: string, writerB: string) {
  const a = twoPc("pc-a", writerA);
  const b = twoPc("pc-b", writerB);
  await a.call("append", { text: "start", at: 1_000 });
  await a.call("append", { role: "bot", text: "answer to start", at: 1_500 });
  await deliver(a, b);
  const asked = await b.call<Message>("append", { text: "asked on B", at: 2_000 });
  const { id } = await a.call<Message>("append", { role: "bot", text: "answer on A", at: 3_000 });
  await b.call("append", { role: "bot", text: "answer on B", at: 4_000 });
  await deliver(a, b);
  expect(visible(await b.snapshot()).find((row) => row.id === id)?.parentId).toBe(asked.id);
  return { a, b, id };
}

async function settle(a: TwoPc, b: TwoPc) {
  for (let round = 0; round < 3; round++) {
    await deliver(a, b);
    await deliver(b, a);
  }
}

const kept = (pc: TwoPc, id: string) => versions(pc, id).map((row) => [row.text, row.reactions?.length ?? 0]).sort();

describe.each([["A before B", LOW, HIGH], ["B before A", HIGH, LOW]])("a change that is made and taken back on B (writer order: %s)", (_order, writerA, writerB) => {
  it("leaves the same reaction on A beside it", { timeout: 60_000 }, async () => {
    const { a, b, id } = await answerMovedOnB(writerA, writerB);
    await a.call("patch", { id, patch: liked });
    await b.call("patch", { id, patch: liked });
    await b.call("patch", { id, patch: { reactions: undefined } });
    await settle(a, b);
    for (const pc of [a, b]) expect(kept(pc, id)).toEqual([["answer on A", 0], ["answer on A", 1]]);
  });

  it("leaves another text on A beside it", { timeout: 60_000 }, async () => {
    const { a, b, id } = await answerMovedOnB(writerA, writerB);
    await a.call("patch", { id, patch: { text: "changed on A" } });
    await b.call("patch", { id, patch: { text: "changed on B" } });
    await b.call("patch", { id, patch: { text: "answer on A" } });
    await settle(a, b);
    for (const pc of [a, b]) expect(kept(pc, id)).toEqual([["answer on A", 0], ["changed on A", 0]]);
  });

  it("leaves A's next text beside it, also after B took over an earlier one by itself", { timeout: 60_000 }, async () => {
    const { a, b, id } = await answerMovedOnB(writerA, writerB);
    await a.call("patch", { id, patch: { text: "second text on A" } });
    await deliver(a, b);
    expect(kept(b, id)).toEqual([["second text on A", 0]]);
    await a.call("patch", { id, patch: { text: "third text on A" } });
    await b.call("patch", { id, patch: { text: "changed on B" } });
    await b.call("patch", { id, patch: { text: "second text on A" } });
    await settle(a, b);
    for (const pc of [a, b]) expect(kept(pc, id)).toEqual([["second text on A", 0], ["third text on A", 0]]);
  });
});

const MIDDLE = "5b000000-0000-4000-8000-000000000000";

describe.each([["A before C", LOW, MIDDLE], ["C before A", MIDDLE, LOW]])("a reaction B takes off while A and a third PC change it too (writer order: %s)", (_order, writerA, writerC) => {
  it("stays off on B's own version beside A's", { timeout: 60_000 }, async () => {
    const { a, b, id } = await answerMovedOnB(writerA, HIGH);
    const c = twoPc("pc-c", writerC);
    const react = (pc: TwoPc, emoji?: string) => pc.call("patch", { id, patch: { reactions: emoji ? [{ emoji, by: "user" }] : undefined } });
    const marks = (pc: TwoPc) => versions(pc, id).map((row) => row.reactions?.[0]?.emoji ?? "none").sort();
    await react(a, "👍");
    await deliver(a, b);
    await deliver(a, c);
    await react(a);
    await react(c, "👀");
    for (const pc of [a, c]) {
      await pc.call("flush");
      arrives(pc, b);
    }
    await b.call("pull");
    const reactions = async (pc: TwoPc) => (await pc.snapshot()).rows.find((row) => row.id === id)?.reactions;
    expect(await reactions(b)).toEqual([{ emoji: "👀", by: "user" }]);
    await react(b);
    await react(a, "🎉");
    for (let round = 0; round < 3; round++) {
      for (const from of [a, b, c]) for (const to of [a, b, c]) if (from !== to) await deliver(from, to);
    }
    for (const pc of [a, b, c]) {
      expect(marks(pc)).toEqual(["none", "🎉"].sort());
      expect(await reactions(pc)).toEqual([{ emoji: "🎉", by: "user" }]);
    }
  });
});

// Red when B's id sorts last: B's own order was written over an earlier one, and nothing stored says that no person on B wrote it.
describe.each([["A before B", LOW, HIGH, it.fails], ["B before A", HIGH, LOW, it]] as const)("changes only A makes to a row B put in order (writer order: %s)", (_order, writerA, writerB, check) => {
  check("all reach B, however often B put it in order in between", { timeout: 60_000 }, async () => {
    const { a, b, id } = await answerMovedOnB(writerA, writerB);
    for (const text of ["second", "third", "fourth"]) {
      await a.call("patch", { id, patch: { text } });
      await deliver(a, b);
    }
    await a.call("patch", { id, patch: { text: "last" } });
    await settle(a, b);
    for (const pc of [a, b]) {
      expect(kept(pc, id)).toEqual([["last", 0]]);
      expect(visible(await pc.snapshot()).filter(isNotice)).toEqual([]);
    }
  });
});
