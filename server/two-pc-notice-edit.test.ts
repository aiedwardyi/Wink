import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, deliver, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
/** After an edit, which the app stamps with the present. */
const LATER = Date.now() + 86_400_000;

afterEach(closeTwoPcs);

/** Both PCs show the same chat, and B's ends with the notice an earlier version put there, that it also changed on another PC. */
async function chatEndingWithNotice(writerA: string, writerB: string, answer: Partial<Message> = {}) {
  const a = twoPc("pc-a", writerA);
  const b = twoPc("pc-b", writerB);
  await a.call("append", { text: "base", at: 1_000 });
  await deliver(a, b);
  await b.call("append", { text: "typed on B", at: 2_000 });
  await a.call("append", { text: "typed on A", at: 3_000 });
  const above = await a.call<Message>("append", { text: "answer on A", role: "bot", at: 4_000, patch: answer });
  await deliver(a, b);
  await deliver(b, a);
  await deliver(a, b);
  await b.call("migrationNotice", { id: "earlier-notice", at: 4_100 });
  const notice = visible(await b.snapshot()).at(-1)!;
  expect(isNotice(notice)).toBe(true);
  return { a, b, notice, above };
}

async function everyone(pcs: TwoPc[], rounds: number) {
  for (let round = 0; round < rounds; round++) {
    for (const pc of pcs) await pc.call("flush");
    for (const to of pcs) {
      for (const from of pcs) if (from !== to) arrives(from, to);
      await to.call("pull");
    }
  }
}

/** The version switch offers the rows that hang under the very same row. */
async function expectTogether(pcs: TwoPc[], first: string, second: string) {
  for (const pc of pcs) {
    const { rows } = await pc.snapshot();
    const [one, two] = [first, second].map((id) => rows.find((row) => row.id === id)!);
    expect({ pc: pc.writer, parent: one!.parentId }).toEqual({ pc: pc.writer, parent: two!.parentId });
  }
}

describe.each([["A before B", LOW, HIGH], ["B before A", HIGH, LOW]])("both versions of a line under the notice stay together after a join (writer order: %s)", (_order, writerA, writerB) => {
  it.each([["one notice", 1], ["two notices", 2]])("an edited question under %s", { timeout: 60_000 }, async (_name, notices) => {
    const { a, b } = await chatEndingWithNotice(writerA, writerB);
    for (let i = 1; i < notices; i++) await b.call("migrationNotice", { at: 4_500 });
    await a.call("append", { text: "routine on A", role: "bot", at: 5_000 });
    const asked = await b.call<Message>("append", { text: "question", at: 6_000 });
    const edited = await b.call<Message>("branch", { id: asked.id, text: "edited question" });
    await deliver(a, b);
    await expectTogether([b], asked.id, edited.id);
    await everyone([a, b], 3);
    await expectTogether([a, b], asked.id, edited.id);
    for (const pc of [a, b]) expect(texts(await pc.snapshot())).toEqual(["base", "typed on B", "typed on A", "answer on A", "routine on A", "edited question"]);
  });

  it("an answer that was tried again", { timeout: 60_000 }, async () => {
    const { a, b } = await chatEndingWithNotice(writerA, writerB);
    await a.call("append", { text: "routine on A", role: "bot", at: 6_500 });
    await b.call("append", { text: "routine on B", role: "bot", at: 5_000 });
    const notice = await b.call<Message>("migrationNotice", { at: 5_500 });
    const first = await b.call<Message>("append", { text: "first try", role: "bot", at: 6_000 });
    const second = await b.call<Message>("append", { text: "second try", role: "bot", at: 7_000, patch: { parentId: notice.id } });
    await deliver(a, b);
    await expectTogether([b], first.id, second.id);
    await everyone([a, b], 3);
    // no person chose between the two, so both show
    for (const pc of [a, b]) expect(texts(await pc.snapshot())).toEqual(["base", "typed on B", "typed on A", "answer on A", "routine on B", "routine on A", "first try", "second try"]);
  });

  it("an answer and the summary it replaced", { timeout: 60_000 }, async () => {
    const { a, b } = await chatEndingWithNotice(writerA, writerB);
    const early = await a.call<Message>("append", { text: "routine on A", role: "bot", at: 4_800 });
    const covered = await b.call<Message>("append", { text: "routine on B", role: "bot", at: 5_000 });
    const notice = await b.call<Message>("migrationNotice", { at: 5_500 });
    const summary = await b.call<Message>("compaction", { compaction: {
      v: 1, summary: "What was said so far.", coveredThroughId: covered.id, firstKeptId: null, contextWindow: 1_000, estimatedTokensBefore: 900, sourceMessageCount: 4,
    } });
    const next = await b.call<Message>("append", { text: "answer on B", role: "bot", at: 7_000, patch: { parentId: notice.id } });
    await deliver(a, b);
    await expectTogether([b], summary.id, next.id);
    await everyone([a, b], 3);
    for (const pc of [a, b]) {
      const { rows } = await pc.snapshot();
      expect(rows.find((row) => row.id === summary.id)?.parentId).toBe(next.id);
      expect(rows.find((row) => row.id === summary.id)).toMatchObject({ compaction: { uncoveredIds: [early.id] } });
    }
    // A has no such notice, so its copy names the row above it.
    expect((await a.snapshot()).rows.find((row) => row.id === next.id)?.parentId).toBe(covered.id);
  });

  it("a question from B that was edited on A", { timeout: 90_000 }, async () => {
    const { a, b } = await chatEndingWithNotice(writerA, writerB);
    const c = twoPc("pc-c", MIDDLE);
    await everyone([a, b, c], 2);
    // C sleeps while the question and its edit go back and forth, and a routine posts there.
    const asked = await b.call<Message>("append", { text: "question", at: 6_000 });
    await deliver(b, a);
    const edited = await a.call<Message>("branch", { id: asked.id, text: "edited question" });
    await deliver(a, b);
    await c.call("append", { text: "routine on C", role: "bot", at: 5_000 });
    // B is the first to hear of it, and puts it in order.
    await deliver(c, b);
    await expectTogether([b], asked.id, edited.id);
    await everyone([a, b, c], 3);
    await expectTogether([a, b, c], asked.id, edited.id);
  });

  it("an edited reply to a question card, when only the card it answers is noted down", { timeout: 60_000 }, async () => {
    const ask = (title: string): Partial<Message> => ({ kind: "options", card: { title, subtitle: title, options: ["Yes", "No"], askUser: true, staysOpen: true } });
    const { a, b, above } = await chatEndingWithNotice(writerA, writerB, ask("First question?"));
    const reply = await b.call<Message>("append", { text: "Yes", at: 6_000 });
    const edited = await b.call<Message>("branch", { id: reply.id, text: "No" });
    await a.call("append", { text: "asked later", role: "bot", at: LATER, patch: ask("Second question?") });
    await deliver(a, b);
    await expectTogether([b], reply.id, edited.id);
    await everyone([a, b], 3);
    await expectTogether([a, b], reply.id, edited.id);
    for (const pc of [a, b]) expect(visible(await pc.snapshot()).find((row) => row.id === edited.id)?.answersCard).toBe(above.id);
  });
});
