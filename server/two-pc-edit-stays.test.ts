import { afterEach, describe, expect, it } from "vitest";

import { askStates } from "../shared/open-question.ts";
import type { Message } from "./store.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";
import { arrives, closeTwoPcs, HIGH, LOW, texts, twoPc, visible, type TwoPc } from "./testing/two-pcs.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";
const T = Date.parse("2026-12-24T10:00:00Z");

afterEach(closeTwoPcs);

const types = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { text, at });
const says = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { role: "bot", text, at, patch: { replySource: "final_answer" } });
const edits = (pc: TwoPc, row: Message, text: string) => pc.call<Message>("branch", { id: row.id, text });

async function meet(...pcs: TwoPc[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const pc of pcs) {
    await pc.call("flush");
    for (const other of pcs) if (other !== pc) {
      arrives(pc, other);
      await other.call("poll");
    }
  }
}

/** What `from` has written reaches `to` at once, also while either of them is busy. */
async function copy(from: TwoPc, to: TwoPc): Promise<void> {
  await to.call("ingest", { batch: await from.call<LivePacketBatch>("packets") });
  await to.call("pull");
}

/** Every PC shows `want`, also after a restart. */
async function show(pcs: TwoPc[], want: string[]): Promise<void> {
  for (const again of [false, true]) {
    if (again) {
      for (const pc of pcs) await pc.call("restart");
      await meet(...pcs);
    }
    for (const pc of pcs) expect(texts(await pc.snapshot()).filter(Boolean)).toEqual(want);
  }
}

/** "Old ticket" is answered on every PC, then the first PC's bot is at work on "Keep ticket". */
async function busyBelow(...pcs: TwoPc[]): Promise<Message> {
  const [home, laptop] = pcs as [TwoPc, TwoPc];
  for (const pc of pcs) await pc.call("still");
  await types(home, "Start", T);
  await meet(...pcs);
  const old = await types(laptop, "Old ticket", T + 10);
  await says(laptop, "Old answer", T + 20);
  await meet(...pcs);
  await home.call("live", { value: true });
  await types(home, "Keep ticket", T + 30);
  return old;
}

describe("a message corrected while the bot on another PC answers one below it", { timeout: 90_000 }, () => {
  const orders = [[LOW, HIGH], [HIGH, LOW]].flatMap(([home, laptop]) => [false, true].flatMap((seen) => [false, true].map((early) => [home!, laptop!, seen, early] as const)));
  it.each(orders)("stays corrected (writers %s and %s, the line below seen: %s, the correction there before the answer: %s)", async (first, second, seen, early) => {
    const [home, laptop] = [twoPc("home", first), twoPc("laptop", second)];
    const old = await busyBelow(home, laptop);
    if (seen) await copy(home, laptop);
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer", Date.now());
    if (early) await copy(laptop, home);
    await says(home, "Kept", T + 60);
    await home.call("live", { value: false });
    await meet(home, laptop);
    await show([home, laptop], ["Start", "New ticket", "New answer", "Keep ticket", "Kept"]);
  });

  it("stays corrected on a third PC too", async () => {
    const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)] as const;
    const old = await busyBelow(...pcs);
    await edits(pcs[1], old, "New ticket");
    await says(pcs[1], "New answer", Date.now());
    await says(pcs[0], "Kept", T + 60);
    await pcs[0].call("live", { value: false });
    await meet(...pcs);
    await show([...pcs], ["Start", "New ticket", "New answer", "Keep ticket", "Kept"]);
  });

  it("goes back to the first version once that is picked", async () => {
    const [home, laptop] = [twoPc("home", LOW), twoPc("laptop", HIGH)];
    const old = await busyBelow(home, laptop);
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer", Date.now());
    await laptop.call("head", { id: old.id });
    await says(home, "Kept", T + 60);
    await home.call("live", { value: false });
    await meet(home, laptop);
    await show([home, laptop], ["Start", "Old ticket", "Old answer", "Keep ticket", "Kept"]);
  });
});

describe("two PCs that both had the message and its answer", { timeout: 60_000 }, () => {
  async function both(first: string, second: string): Promise<{ home: TwoPc; laptop: TwoPc; old: Message }> {
    const [home, laptop] = [twoPc("home", first), twoPc("laptop", second)];
    for (const pc of [home, laptop]) await pc.call("still");
    await types(home, "Start", T);
    const old = await types(home, "Old ticket", T + 10);
    await says(home, "Old answer", T + 20);
    await copy(home, laptop);
    return { home, laptop, old };
  }

  it.each([[LOW, HIGH, false], [HIGH, LOW, false], [LOW, HIGH, true], [HIGH, LOW, true]])("keep a line below it unless its answer had come to its end (writers %s and %s, the end there: %s)", async (first, second, whole) => {
    const { home, laptop, old } = await both(first, second);
    await types(home, "Keep ticket", T + 30);
    await says(home, "Kept", T + 40);
    const { packets, ...batch } = await home.call<LivePacketBatch>("packets");
    await laptop.call("ingest", { batch: { ...batch, packets: whole ? packets : packets.slice(0, -1) } });
    await laptop.call("pull");
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer", Date.now());
    await meet(home, laptop);
    await show([home, laptop], ["Start", "New ticket", "New answer", ...whole ? [] : ["Keep ticket", "Kept"]]);
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keep a typed answer with the question it answers when the correction got a question of its own (writers %s and %s)", async (first, second) => {
    const { home, laptop, old } = await both(first, second);
    const asks = (pc: TwoPc, text: string, at: number) => pc.call<Message>("append", { role: "bot", text, at, patch: { kind: "options", card: { title: text, subtitle: text, options: [], askUser: true, staysOpen: true } } });
    await types(home, "Plan", T + 30);
    await asks(home, "Which day?", T + 40);
    await copy(home, laptop);
    await edits(laptop, old, "New ticket");
    await asks(laptop, "Which seat?", Date.now());
    await types(home, "Monday", Date.now());
    await says(home, "Booked", Date.now());
    await meet(home, laptop);
    for (const pc of [home, laptop]) {
      const answered = [...askStates(visible(await pc.snapshot()))].flatMap(([card, state]) => state.state === "answered" ? [[card.text, state.by?.text]] : []);
      expect(answered).toEqual([["Which day?", "Monday"]]);
    }
  });

  it.each([[LOW, HIGH], [HIGH, LOW]])("keep what a bot said by itself above the line typed below it (writers %s and %s)", async (first, second) => {
    const { home, laptop, old } = await both(first, second);
    await home.call("append", { role: "bot", text: "Note", at: T + 30, patch: { kind: "note", origin: "home" } });
    await home.call("append", { role: "bot", text: "Woken", at: T + 40, patch: { replySource: "final_answer", replyTurnId: "other" } });
    await types(home, "Keep ticket", T + 50);
    await says(home, "Kept", T + 60);
    await edits(laptop, old, "New ticket");
    await says(laptop, "New answer", Date.now());
    await meet(home, laptop);
    for (const pc of [home, laptop]) expect(texts(await pc.snapshot())).toEqual(expect.arrayContaining(["Note", "Woken", "Keep ticket", "Kept"]));
  });
});

/** Every order of the numbers below `n`. */
const ordersOf = (n: number): number[][] => n ? ordersOf(n - 1).flatMap((order) => Array.from({ length: n }, (_, at) => [...order.slice(0, at), n - 1, ...order.slice(at)])) : [[]];
describe("a corrected message and a line of the other PC, in every order", { timeout: 300_000 }, () => {
  /** Every way to mix the steps of two PCs, each in its own order. */
  const mixes = (home: number, laptop: number): string[] => home && laptop
    ? [...mixes(home - 1, laptop).map((rest) => "H" + rest), ...mixes(home, laptop - 1).map((rest) => "L" + rest)] : ["H".repeat(home) + "L".repeat(laptop)];

  async function life(steps: string, sent: number, arrival: number[]): Promise<void> {
    const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)].slice(0, arrival.length);
    const [home, laptop] = pcs as [TwoPc, TwoPc];
    for (const pc of pcs) await pc.call("still");
    await types(home, "Start", T);
    await meet(...pcs);
    const old = await types(laptop, "Old ticket", T + 10);
    await says(laptop, "Old answer", T + 20);
    await meet(...pcs);
    const todo = {
      H: [() => types(home, "Keep ticket", Date.now()), () => says(home, "Kept", Date.now())],
      L: [() => edits(laptop, old, "New ticket"), () => says(laptop, "New answer", Date.now())],
    };
    // the laptop left it for the edit after it had seen all of it
    let dropped = false;
    for (const [at, who] of [...steps].entries()) {
      const [pc, other] = who === "H" ? [home, laptop] : [laptop, home];
      const step = todo[who as "H" | "L"].shift()!;
      if (who === "L" && todo.L.length) dropped = texts(await laptop.snapshot()).includes("Kept");
      if (todo[who as "H" | "L"].length) await pc.call("live", { value: true });
      await step();
      if (!todo[who as "H" | "L"].length) {
        await pc.call("live", { value: false });
        await pc.call("settle");
      }
      if (sent & (1 << at)) await copy(pc, other);
    }
    for (const from of arrival) for (const to of [...arrival].reverse()) if (from !== to) await copy(pcs[from]!, pcs[to]!);
    await meet(...pcs);
    for (const pc of pcs) {
      const rows = texts(await pc.snapshot());
      const place = ["Old ticket", "Old answer", "New ticket", "New answer", "Keep ticket", "Kept"].map((text) => rows.indexOf(text));
      const story = [steps, sent, arrival.join(""), rows.join(", ")].join(" | ");
      expect(place.slice(0, 2), story).toEqual([-1, -1]);
      expect([place[2]! > 0, place[3]! - place[2]!], story).toEqual([true, 1]);
      if (!dropped) expect([place[4]! > 0, place[5]! - place[4]!], story).toEqual([true, 1]);
      expect(rows, story).toEqual(texts(await home.snapshot()));
    }
    await Promise.all(pcs.map((pc) => pc.close()));
  }

  it.each(mixes(2, 2))("with two PCs (%s)", async (steps) => {
    for (let sent = 0; sent < 16; sent += 4) await Promise.all([0, 1, 2, 3].map((more) => life(steps, sent + more, [0, 1])));
  });

  it.each(ordersOf(3))("with three PCs, in the order %i %i %i", async (...arrival) => {
    for (const sent of [0, 5]) for (const from of [0, 3]) await Promise.all(mixes(2, 2).slice(from, from + 3).map((steps) => life(steps, sent, arrival)));
  });
});
