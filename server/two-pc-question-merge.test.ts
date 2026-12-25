import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { askStates } from "../shared/open-question.ts";
import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, deliver, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";

afterEach(closeTwoPcs);

const question = (subtitle: string): Partial<Message> => ({ kind: "options", card: { title: "Q", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true } });

/** The rows `pc` wrote after its first `from` updates, as their bytes went out. */
function written(pc: TwoPc, from: number): Record<string, string> {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    return Object.fromEntries(db.prepare("SELECT json FROM sync_v2_packets WHERE writer = ? AND seq > ? AND json_extract(json, '$.kind') = 'row' ORDER BY seq").all(pc.writer, from)
      .map((row) => JSON.parse(String(row.json))).map((version) => [version.rowId, JSON.stringify(version.value)]));
  } finally {
    db.close();
  }
}

function merges(pc: TwoPc): number {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT COUNT(DISTINCT batch) AS n FROM sync_v2_merges").get()!.n);
  } finally {
    db.close();
  }
}

type Send = (a: TwoPc, b: TwoPc, asked: Message) => Promise<void>;
const splits: Array<[string, Send]> = [
  ["a new question on A, a line typed on B", async (a, b) => {
    await a.call("append", { role: "bot", at: 3_000, patch: question("Book dinner?") });
    await a.call("append", { text: "Yes, for two", at: 5_000 });
    await b.call("append", { text: "Use the south door", at: 4_000 });
    await b.call("append", { text: "Noted", role: "bot", at: 6_000 });
  }],
  ["the old question answered by typing on B, a routine on A", async (a, b, asked) => {
    await a.call("append", { text: "Routine report", role: "bot", at: 3_000 });
    await a.call("append", { role: "bot", at: 3_500, patch: question("Book dinner?") });
    await b.call("append", { text: "No lunch, thanks", at: 4_000 });
    await b.call("patch", { id: asked.id, patch: { card: { ...asked.card!, answered: "No lunch, thanks" } } });
    await b.call("append", { text: "Fine", role: "bot", at: 6_000 });
  }],
  ["the old question answered on both PCs", async (a, b) => {
    await a.call("append", { text: "Routine report", role: "bot", at: 3_000 });
    await a.call("append", { text: "Yes from A", at: 4_000 });
    await b.call("append", { text: "No from B", at: 4_500 });
    await b.call("append", { text: "Fine", role: "bot", at: 6_000 });
  }],
  ["a question too long for one update", async (a, b) => {
    await a.call("append", { role: "bot", at: 3_000, patch: question("Book dinner? ".repeat(60_000)) });
    await a.call("append", { text: "Yes, for two", at: 5_000 });
    await b.call("append", { text: "Use the south door", at: 4_000 });
  }],
];

describe.each([["A before B", LOW, HIGH], ["B before A", HIGH, LOW]])("both PCs join the same split at the same moment (writer order: %s)", (_order, writerA, writerB) => {
  it.each(splits)("write every row alike: %s", { timeout: 60_000 }, async (_name, send) => {
    const a = twoPc("pc-a", writerA);
    const b = twoPc("pc-b", writerB);
    const asked = await a.call<Message>("append", { role: "bot", at: 1_000, patch: question("Book lunch?") });
    await deliver(a, b);
    await send(a, b, asked);
    await a.call("flush");
    await b.call("flush");
    arrives(a, b);
    arrives(b, a);
    const sent = [(await a.snapshot()).outbox, (await b.snapshot()).outbox];
    // Neither has heard that the other joins too.
    await Promise.all([a.call("pull"), b.call("pull")]);
    const joined = [merges(a), merges(b)];
    const [byA, byB] = [written(a, sent[0]), written(b, sent[1])];
    const [onA, onB] = [await a.snapshot(), await b.snapshot()];
    expect(visible(onA).length).toBe(onA.rows.length);
    expect(texts(onA)).toEqual(texts(onB));
    expect(joined).toEqual([1, 1]);
    expect(Object.keys(byA).length).toBeGreaterThan(0);
    expect(byA).toEqual(byB);

    for (let round = 0; round < 2; round++) {
      await deliver(a, b);
      await deliver(b, a);
    }
    const [lastA, lastB] = [await a.snapshot(), await b.snapshot()];
    expect([lastA, lastB].map((pc) => pc.rows.filter(isNotice).length)).toEqual([0, 0]);
    expect(lastA.rows.map((row) => row.id).sort()).toEqual(lastB.rows.map((row) => row.id).sort());
    expect(visible(lastA)).toEqual(visible(lastB));
    const asks = (rows: Message[]) => [...askStates(rows)].map(([card, state]) => [card.id, state.state]);
    expect(asks(visible(lastA))).toEqual(asks(visible(lastB)));
  });
});
