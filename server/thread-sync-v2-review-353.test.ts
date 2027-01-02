import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { askStates } from "../shared/open-question.ts";
import type { Message } from "./store.ts";
import { closeTwoPcs, HIGH, isNotice, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.now() - 3_600_000;
afterEach(closeTwoPcs);

const lines = async (pc: TwoPc) => texts(await pc.snapshot());
const id = (start: string) => `${start}-0000-4000-8000-000000000000`;
/** A bot line. `start` fixes the row's id, as the order of two ids decides which end is joined first. */
const bot = (pc: TwoPc, text: string, at: number, start?: string, patch: Partial<Message> = {}) =>
  pc.call<Message>("append", { role: "bot", text, at: T + at, patch: { ...patch, ...(start && { id: id(start) }) } });
const types = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { text, at: T + at });

/** Live updates between PCs: each goes over once. `take` leaves the rest on its way. */
function wire() {
  const sent = new Map<string, number>();
  const live = async (from: TwoPc, to: TwoPc, take = Infinity) => {
    const key = `${from.writer} ${to.writer}`;
    for (;;) {
      const batch = await from.call<LivePacketBatch>("packets", { after: sent.get(key) ?? 0 });
      const packets = batch.packets.slice(0, take);
      if (!packets.length) return;
      sent.set(key, packets.at(-1)!.seq);
      await to.call("ingest", { batch: { ...batch, packets } });
      if (take !== Infinity) return;
    }
  };
  /** Every PC sends all it has to every other one, four times over. */
  const meet = async (...pcs: TwoPc[]) => {
    for (let round = 0; round < 4; round++) {
      for (const from of pcs) for (const to of pcs) if (from !== to) await live(from, to);
      for (const pc of pcs) await pc.call("pull");
    }
  };
  return { live, meet };
}

async function start(...others: TwoPc[]) {
  const [home] = others as [TwoPc];
  const net = wire();
  for (const pc of others) await pc.call("still");
  await types(home, "Start", 0);
  for (const pc of others.slice(1)) await net.live(home, pc);
  return net;
}
const holds = (screen: ReadonlyArray<string | undefined>, wanted: readonly string[]) => expect(wanted.filter((line) => !screen.includes(line))).toEqual([]);

/** B is still able to take in lines, to start again and to show them. */
async function goesOn(a: TwoPc, b: TwoPc, live: (from: TwoPc, to: TwoPc) => Promise<void>) {
  await bot(a, "Newer", 900);
  const said: string[] = [];
  const tries = (work: Promise<unknown>) => work.catch((error: Error) => { said.push(error.message); });
  await tries(live(a, b));
  await tries(b.call("pull"));
  await tries(b.call("restart"));
  expect(said).toEqual([]);
  expect(await lines(b)).toContain("Newer");
}

describe("review of 1.0.353", { timeout: 60_000 }, () => {
  it("a PC goes on after two joins that cross reach it together with a line it did not have", async () => {
    const [a, b, c] = [twoPc("a", LOW), twoPc("b", MIDDLE), twoPc("c", HIGH)];
    const { live, meet } = await start(a, b, c);
    for (const [text, at] of [["C1", 10], ["C2", 20], ["C3", 30], ["C4", 40]] as const) await bot(c, text, at);
    // the last one of these is a line whose end is still on its way
    await live(c, a, 3);
    await bot(a, "A1", 50);
    await bot(b, "B1", 60);
    await live(b, c);
    await live(a, c);
    await live(c, b);
    await live(c, a);
    await meet(a, b, c).catch(() => {});
    await goesOn(a, b, live);
  });

  it("a line joined below another PC's line stays when a third PC's longer line comes in", async () => {
    const [a, b, c] = [twoPc("a", LOW), twoPc("b", MIDDLE), twoPc("c", HIGH)];
    const { live, meet } = await start(a, b, c);
    for (const [text, at] of [["A1", 10], ["A2", 20], ["A3", 30]] as const) await bot(a, text, at);
    await bot(c, "C1", 40, "41000000");
    await bot(b, "B1", 50, "98000000");
    await live(c, b);
    expect(await lines(b)).toEqual(["Start", "C1", "B1"]);
    await live(a, b);
    const all = ["Start", "A1", "A2", "A3", "C1", "B1"];
    const now = await lines(b);
    await meet(a, b, c);
    const rest = await Promise.all([a, b, c].map(lines));
    expect({ now, rest }).toEqual({ now: all, rest: [all, all, all] });
  });

  it("the newest end stays when the other PCs' end is a line above it", async () => {
    const [a, b, c] = [twoPc("a", LOW), twoPc("b", MIDDLE), twoPc("c", HIGH)];
    const { live, meet } = await start(a, b, c);
    await bot(a, "A1", 10, "a1000000");
    await live(a, c);
    await bot(c, "C1", 20, "c1000000");
    await live(c, a);
    await bot(b, "B1", 30, "b1000000");
    await live(b, a);
    expect(await lines(a)).toEqual(["Start", "A1", "C1", "B1"]);
    await bot(b, "B2", 40, "b2000000");
    await meet(a, b, c);
    const all = ["Start", "A1", "C1", "B1", "B2"];
    expect(await Promise.all([a, b, c].map(lines))).toEqual([all, all, all]);
  });

  it("a PC keeps its own lines when another one's automatic join is only half here", async () => {
    const [a, b, c] = [twoPc("a", LOW), twoPc("b", MIDDLE), twoPc("c", HIGH)];
    const { live } = await start(a, b, c);
    await b.call("live", { value: true });
    await bot(c, "C1", 10);
    await bot(a, "A1", 20);
    await bot(a, "A2", 30);
    await live(c, b);
    await bot(b, "B1", 40);
    await live(a, b);
    await bot(b, "B2", 50);
    await bot(b, "B3", 60);
    await bot(a, "A3", 45);
    await b.call("live", { value: false });
    await b.call("settle");
    await live(a, b);
    // C's line has not reached A yet
    await live(b, a);
    const snapshot = await a.snapshot();
    holds(texts(snapshot), ["Start", "A1", "A2", "A3"]);
    expect(visible(snapshot).filter(isNotice)).toHaveLength(0);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keeps a corrected question when a bot on %s wrote below the original", async (first, second) => {
    const [a, b] = [twoPc("a", first), twoPc("b", second)];
    const { live, meet } = await start(a, b);
    const old = await types(b, "Book Monday", 10);
    await live(b, a);
    await b.call("branch", { id: old.id, text: "Book Tuesday" });
    await bot(a, "Alarm", 20);
    await meet(a, b);
    for (const pc of [a, b]) {
      expect(await lines(pc)).toContain("Book Tuesday");
      expect(await lines(pc)).not.toContain("Book Monday");
      expect((await pc.snapshot()).rows.map((row) => row.text)).toEqual(expect.arrayContaining(["Book Monday", "Alarm"]));
    }
    await b.call("head", { id: old.id });
    await meet(a, b);
    for (const pc of [a, b]) expect(await lines(pc)).toContain("Book Monday");
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keeps each answer with its question when %s answered the original", async (first, second) => {
    const [a, b] = [twoPc("a", first), twoPc("b", second)];
    const { live, meet } = await start(a, b);
    const old = await types(b, "Book Monday", 10);
    await live(b, a);
    await bot(a, "Monday booked", 20);
    await b.call("branch", { id: old.id, text: "Book Tuesday" });
    await bot(b, "Tuesday booked", 30);
    await meet(a, b);
    const edited = await Promise.all([a, b].map(lines));
    await b.call("head", { id: old.id });
    await meet(a, b);
    expect(edited).toEqual([a, b].map(() => ["Start", "Book Tuesday", "Tuesday booked"]));
    for (const pc of [a, b]) expect(await lines(pc)).toEqual(["Start", "Book Monday", "Monday booked"]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("brings only independent lines across an edit in time order when %s answered", async (first, second) => {
    const [a, b, c] = [twoPc("a", first), twoPc("b", second), twoPc("c", MIDDLE)];
    const { live, meet } = await start(a, b, c);
    const old = await types(b, "Book Monday", 10);
    await live(b, a);
    await live(b, c);
    await bot(a, "Checking Monday", 15);
    await bot(a, "Report", 25, undefined, { kind: "note" });
    await bot(a, "Monday booked", 35);
    await bot(c, "Alarm", 20, undefined, { origin: "c" });
    await b.call("branch", { id: old.id, text: "Book Tuesday" });
    await types(b, "Make it 3pm", 30);
    await meet(a, b, c);
    for (const pc of [a, b, c]) expect(await lines(pc)).toEqual(["Start", "Book Tuesday", "Alarm", "Report", "Make it 3pm"]);
    await b.call("head", { id: old.id });
    await meet(a, b, c);
    for (const pc of [a, b, c]) expect(await lines(pc)).toEqual(["Start", "Book Monday", "Checking Monday", "Monday booked"]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keeps a changed question beside its original when joins cross on %s", async (first, third) => {
    const [a, b, c] = [twoPc("a", first), twoPc("b", MIDDLE), twoPc("c", third)];
    const { live, meet } = await start(a, b, c);
    const old = await types(b, "Book Monday", 10);
    await bot(a, "Alarm", 20);
    await live(b, c);
    await b.call("branch", { id: old.id, text: "Book Tuesday" });
    await meet(a, b, c);
    for (const pc of [a, b, c]) expect(await lines(pc)).toEqual(["Start", "Alarm", "Book Tuesday"]);
    await b.call("head", { id: old.id });
    await meet(a, b, c);
    for (const pc of [a, b, c]) expect(await lines(pc)).toEqual(["Start", "Alarm", "Book Monday"]);
  });

  it("lines keep their order when one of them came without the end that goes with it", async () => {
    const [a, b, c] = [twoPc("a", LOW), twoPc("b", MIDDLE), twoPc("c", HIGH)];
    const { live, meet } = await start(a, b, c);
    for (const [text, at] of [["B1", 10], ["B2", 20], ["B3", 30]] as const) await bot(b, text, at);
    await live(b, c, 5);
    await bot(a, "A1", 40);
    await bot(c, "C1", 50);
    await live(a, b);
    expect(await lines(b)).toEqual(["Start", "B1", "B2", "B3", "A1"]);
    await meet(a, b, c);
    for (const pc of [a, b, c]) expect(await lines(pc)).toEqual(["Start", "B1", "B2", "B3", "A1", "C1"]);
  });

  it.each([false, true])("links a late line only to a question its writer saw (seen: %s)", async (seen) => {
    const [a, b] = [twoPc("a", LOW), twoPc("b", HIGH)];
    const { live, meet } = await start(a, b);
    await bot(a, "Which seat?", 10, undefined, { kind: "options", card: { title: "Seat", subtitle: "Which seat?", options: [], askUser: true, staysOpen: true } });
    await bot(b, "Alarm", 20);
    await live(b, a);
    if (seen) await live(a, b);
    await types(b, "Thanks", 30);
    await meet(a, b);
    for (const pc of [a, b]) {
      const rows = visible(await pc.snapshot());
      expect(rows.map((row) => row.text)).toEqual(["Start", "Which seat?", "Alarm", "Thanks"]);
      expect([...askStates(rows).values()].map((state) => state.state)).toEqual([seen ? "answered" : "waiting"]);
    }
  });

  it("the look for old lines leaves the answer to a changed question away", async () => {
    const [a, b, c] = [twoPc("a", LOW), twoPc("b", MIDDLE), twoPc("c", HIGH)];
    const { live, meet } = await start(a, b, c);
    await bot(b, "Hello", 10);
    const old = await types(b, "Book Monday", 20);
    await b.call("live", { value: true });
    for (const [text, at] of [["Alarm 1", 30], ["Alarm 2", 40], ["Alarm 3", 50], ["Alarm 4", 60]] as const) await bot(a, text, at, undefined, { kind: "note", origin: "a" });
    await live(a, b);
    await bot(b, "Monday it is", 70);
    await live(b, a);
    await b.call("branch", { id: old.id, text: "Book Tuesday" });
    await b.call("live", { value: false });
    await b.call("settle");
    await meet(a, b, c);
    for (const pc of [a, b, c]) expect(await lines(pc)).not.toContain("Monday it is");
  });

  it("starts although a chat's next page cannot land, and takes it in later", async () => {
    const [a, b] = [twoPc("a", LOW), twoPc("b", HIGH)];
    const { live } = await start(a, b);
    await bot(a, "A1", 10);
    // the restarted PC takes the kept page in on its own, so it can be writing here
    const db = new DatabaseSync(join(b.dataDir, "messages.db"), { timeout: 5_000 });
    try {
      db.exec("CREATE TRIGGER broken BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'broken'); END");
      await live(a, b).catch(() => {});
      expect(await lines(b)).toEqual(["Start"]);
      await b.call("restart");
      db.exec("DROP TRIGGER broken");
    } finally { db.close(); }
    await b.call("pull");
    expect(await lines(b)).toEqual(["Start", "A1"]);
  });
});
