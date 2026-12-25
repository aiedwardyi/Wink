import { afterEach, describe, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";
import { closeLivePcs, livePair, type LivePc } from "./testing/two-live-pcs.ts";
import { closeTwoPcs, deliver, HIGH, LOW, twoPc, type TwoPc } from "./testing/two-pcs.ts";
import type { PcRoutines, RoutinePress } from "./testing/two-pcs-worker.ts";

afterEach(async () => {
  await closeTwoPcs();
  await closeLivePcs();
});

const HOUR = 60 * 60_000;
const act = (pc: TwoPc, text?: string, id?: string, more: { title?: string; at?: number } = {}) => pc.call<PcRoutines>("routines", { text, id, ...more });
const ids = async (pc: TwoPc) => (await act(pc)).routines.map((routine) => routine.id);
const cardOn = async (pc: TwoPc, id: string) => (await pc.snapshot()).rows.find((row) => row.card?.requestId === id)?.card;

/** Confirms the card on this PC, and gives the routine it made. */
async function confirm(pc: TwoPc, id: string): Promise<string> {
  const { result } = await pc.call<RoutinePress>("routine", { id, text: "allow" });
  expect(result).toMatchObject({ state: "applied" });
  return result.claimed && result.state === "applied" ? result.resultId : "";
}

/** A card made on A and confirmed on both PCs, which have not reached each other since. */
async function confirmedTwice(first = LOW, second = HIGH, at?: number) {
  const a = twoPc("pc-a", first);
  const b = twoPc("pc-b", second);
  const card = await a.call<string>("routine", { at });
  await deliver(a, b);
  const [onB, onA] = [await confirm(b, card), await confirm(a, card)];
  return { a, b, card, onA, onB };
}

async function meet(a: TwoPc, b: TwoPc) {
  for (let round = 0; round < 3; round++) {
    await deliver(a, b);
    await deliver(b, a);
  }
}

async function expectOnly(kept: string, card: string, holder: TwoPc, other: TwoPc) {
  expect({ holder: await ids(holder), other: await ids(other) }).toEqual({ holder: [kept], other: [] });
  for (const pc of [holder, other]) expect(await cardOn(pc, card)).toMatchObject({ answered: "allow", routineRequest: { resultId: kept } });
}

describe.each([["lower", LOW, HIGH], ["higher", HIGH, LOW]])("a card confirmed on both PCs before they reach each other, made on the PC with the %s writer", (_order, first, second) => {
  describe.each([["weekly routine", undefined], ["one-time alarm", Date.now() + HOUR]])("%s", (_kind, at) => {
    it.each(["the PC that made it", "the other PC"])("stays once when the answer of %s arrives first", { timeout: 60_000 }, async (sender) => {
      const { a, b, card, onA } = await confirmedTwice(first, second, at);
      if (sender === "the other PC") await deliver(b, a);
      await meet(a, b);
      await expectOnly(onA, card, a, b);
    });
  });

  it("stays once when the PC that made it runs an older Wink", { timeout: 60_000 }, async () => {
    const a = twoPc("pc-a", first);
    const b = twoPc("pc-b", second);
    await act(a, "older");
    const card = await a.call<string>("routine");
    await deliver(a, b);
    await confirm(b, card);
    const onA = await confirm(a, card);
    await meet(a, b);
    await expectOnly(onA, card, a, b);
  });

  it("stays on the PC that confirmed it when only that one did", { timeout: 60_000 }, async () => {
    const a = twoPc("pc-a", first);
    const b = twoPc("pc-b", second);
    const card = await a.call<string>("routine");
    await deliver(a, b);
    const onB = await confirm(b, card);
    expect(await ids(b)).toEqual([onB]);
    await meet(a, b);
    await expectOnly(onB, card, b, a);
  });

  it.each(["card", "file"])("stays once when the PC stops before it could write the %s", { timeout: 60_000 }, async (step) => {
    const { a, b, card, onA, onB } = await confirmedTwice(first, second);
    // With the lower writer on B, the card already names A's routine there, so only the file is left to write.
    await act(b, "failing", undefined, { title: step });
    await deliver(a, b);
    if (step === "file" || second === HIGH) expect(await ids(b)).toEqual([onB]);
    await b.close();
    const again = twoPc("pc-b", second, { dataDir: b.dataDir, folder: b.folder });
    expect(await ids(again)).toEqual([]);
    await meet(a, again);
    await expectOnly(onA, card, a, again);
  });

  it("stays once at the next sync when the routines file could not be written", { timeout: 60_000 }, async () => {
    const { a, b, card, onA, onB } = await confirmedTwice(first, second);
    await act(b, "failing", undefined, { title: "file" });
    await deliver(a, b);
    expect(await ids(b)).toEqual([onB]);
    await act(b, "failing");
    await a.call("append", { text: "next" });
    await deliver(a, b);
    expect(await ids(b)).toEqual([]);
    await meet(a, b);
    await expectOnly(onA, card, a, b);
  });

  it("stays once when the other PC stopped after it made the routine and before its card said so", { timeout: 60_000 }, async () => {
    const a = twoPc("pc-a", first);
    const b = twoPc("pc-b", second);
    const card = await a.call<string>("routine");
    await deliver(a, b);
    await act(b, "failing", undefined, { title: "card" });
    await expect(b.call("routine", { id: card, text: "allow" })).rejects.toThrow("the card cannot be written");
    expect(await ids(b)).toHaveLength(1);
    await b.close();
    const again = twoPc("pc-b", second, { dataDir: b.dataDir, folder: b.folder });
    expect(await ids(again)).toHaveLength(1);
    const onA = await confirm(a, card);
    await meet(a, again);
    await expectOnly(onA, card, a, again);
  });
});

it("stays once when two PCs confirm a card of a third one that is off", { timeout: 60_000 }, async () => {
  const a = twoPc("pc-a", HIGH);
  const b = twoPc("pc-b", LOW);
  const c = twoPc("pc-c", "8a000000-0000-4000-8000-000000000000");
  const card = await a.call<string>("routine");
  await deliver(a, b);
  await deliver(a, c);
  const made = [await confirm(b, card), await confirm(c, card)].sort();
  await meet(b, c);
  expect([...await ids(b), ...await ids(c)]).toEqual([made[0]]);
  for (const pc of [b, c]) expect(await cardOn(pc, card)).toMatchObject({ routineRequest: { resultId: made[0] } });
});

describe("when one of the two routines goes, nothing else does", () => {
  it("keeps one made by hand and one of another card, both with the same words", { timeout: 60_000 }, async () => {
    const { a, b, onA, onB } = await confirmedTwice();
    const [byHand] = (await act(b, "make", onB)).routines.map((routine) => routine.id).filter((id) => id !== onB);
    const twin = await confirm(b, await b.call<string>("routine"));
    await meet(a, b);
    expect(await ids(a)).toEqual([onA]);
    expect((await ids(b)).sort()).toEqual([byHand, twin].sort());
  });

  it("keeps one the person changed after confirming it", { timeout: 60_000 }, async () => {
    const { a, b, onA, onB } = await confirmedTwice();
    await act(b, "change", onB, { title: "Install check, mine" });
    await meet(a, b);
    expect([await ids(a), await ids(b)]).toEqual([[onA], [onB]]);
  });

  it("keeps the other PC's routine when the person had deleted this one", { timeout: 60_000 }, async () => {
    const { a, b, card, onA, onB } = await confirmedTwice();
    await act(a, "delete", onA);
    await meet(a, b);
    await expectOnly(onB, card, b, a);
  });

  it("keeps the card of a run that already happened", { timeout: 60_000 }, async () => {
    const at = Date.now() + HOUR;
    const { a, b, card, onA } = await confirmedTwice(LOW, HIGH, at);
    await act(b, "due", undefined, { at });
    const [run] = (await act(b, "ready")).runs;
    await act(b, "ends", run!.id);
    await meet(a, b);
    await expectOnly(onA, card, a, b);
    expect((await act(b)).runs).toMatchObject([{ id: run!.id, status: "completed" }]);
    for (const pc of [a, b]) expect((await pc.snapshot()).rows.filter((row) => row.routineRun).map((row) => row.routineRun!.status)).toEqual(["completed"]);
  });

  it("lets a run end that is under way", { timeout: 60_000 }, async () => {
    const at = Date.now() + HOUR;
    const { a, b, card, onA } = await confirmedTwice(LOW, HIGH, at);
    await act(b, "due", undefined, { at });
    const [run] = (await act(b, "ready")).runs;
    expect(run).toMatchObject({ status: "running" });
    await meet(a, b);
    await expectOnly(onA, card, a, b);
    expect((await act(b)).runs).toMatchObject([{ id: run!.id, status: "running" }]);
    expect((await act(b, "ends", run!.id)).runs).toMatchObject([{ id: run!.id, status: "completed" }]);
  });

  it("does not start a run that still waits for its bot", { timeout: 60_000 }, async () => {
    const at = Date.now() + HOUR;
    const { a, b } = await confirmedTwice(LOW, HIGH, at);
    expect((await act(b, "due", undefined, { at })).runs).toMatchObject([{ status: "queued" }]);
    await meet(a, b);
    expect((await act(b, "ready")).runs).toMatchObject([{ status: "cancelled" }]);
  });
});

describe("with live sync", () => {
  const threadId = "thread-shared";
  const held = async (pc: LivePc) => (await pc.call<PcRoutines>("routines")).routines.map((routine) => routine.id);
  const shown = async (pc: LivePc, id: string) => (await pc.call<Message[]>("rows")).find((row) => row.card?.requestId === id)?.card;

  it.each(["lower", "higher"])("a card made on the PC with the %s writer and confirmed on both stays once", { timeout: 60_000 }, async (order) => {
    const { a, b, cut, connected } = await livePair();
    const [maker, other] = order === "lower" ? [a, b] : [b, a];
    const id = await maker.call<string>("routine", { threadId });
    await vi.waitFor(async () => expect(await shown(other, id)).toBeDefined(), { timeout: 10_000 });
    for (const pc of [a, b]) await pc.call("setAutoBroadcast", { autoBroadcastCommits: false });
    for (const pc of [other, maker]) expect(await pc.call<RoutinePress>("routine", { threadId, id, text: "allow" })).toMatchObject({ result: { state: "applied" } });
    const [kept] = await held(maker);
    expect(await held(other)).toHaveLength(1);
    for (const pc of [a, b]) await pc.call("setAutoBroadcast", { autoBroadcastCommits: true });
    await cut();
    await connected();
    for (const pc of [a, b]) await pc.call("append", { text: "back", threadId });
    await vi.waitFor(async () => {
      expect([await held(maker), await held(other)]).toEqual([[kept], []]);
      for (const pc of [a, b]) expect(await shown(pc, id)).toMatchObject({ answered: "allow", routineRequest: { resultId: kept } });
    }, { timeout: 10_000 });
  });
});
