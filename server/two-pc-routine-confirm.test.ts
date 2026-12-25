import { afterEach, describe, expect, it } from "vitest";

import type { BotRecord } from "./store.ts";
import { closeTwoPcs, deliver, HIGH, LOW, twoPc, type TwoPc } from "./testing/two-pcs.ts";
import type { RoutinePress } from "./testing/two-pcs-worker.ts";

afterEach(closeTwoPcs);

const cardOn = async (pc: TwoPc, id: string) => (await pc.snapshot()).rows.find((row) => row.card?.requestId === id)?.card;

async function cardFromA(first: string, second: string, github = false) {
  const a = twoPc("pc-a", first);
  const b = twoPc("pc-b", second);
  // The same bot has its own id on each PC.
  const [onA, onB] = [await a.call<BotRecord>("bot"), await b.call<BotRecord>("bot")];
  expect(onB.id).not.toBe(onA.id);
  const id = await a.call<string>("routine", { value: github });
  await deliver(a, b);
  // The card crosses with the id of the PC that made it, as it always has.
  expect(await cardOn(b, id)).toMatchObject({ routineRequest: { botId: onA.id } });
  return { a, b, id, onA, onB };
}

describe.each([["lower", LOW, HIGH], ["higher", HIGH, LOW]])("a routine card made on the PC with the %s writer", (_order, first, second) => {
  it("can be confirmed on the PC that made it", { timeout: 60_000 }, async () => {
    const { a, id, onA } = await cardFromA(first, second);
    expect(await a.call<RoutinePress>("routine", { id, text: "allow" })).toMatchObject({ result: { state: "applied" }, owners: [onA.id] });
  });

  it("can be confirmed on the other PC", { timeout: 60_000 }, async () => {
    const { b, id, onB } = await cardFromA(first, second);
    expect(await b.call<RoutinePress>("routine", { id, text: "allow" })).toMatchObject({ result: { state: "applied" }, owners: [onB.id] });
  });

  it("can be confirmed on the other PC when GitHub starts the routine", { timeout: 60_000 }, async () => {
    const { a, b, id, onB } = await cardFromA(first, second, true);
    expect(await b.call<RoutinePress>("routine", { id, text: "allow" })).toMatchObject({ result: { state: "applied" }, owners: [onB.id] });
    await deliver(b, a);
    expect(await a.call<RoutinePress>("routine", { id, text: "allow" })).toMatchObject({ result: { state: "already_settled" }, owners: [] });
  });

  it("is confirmed on both PCs once one pressed it, and makes no second routine", { timeout: 60_000 }, async () => {
    const { a, b, id, onB } = await cardFromA(first, second);
    await b.call<RoutinePress>("routine", { id, text: "allow" });
    await deliver(b, a);
    expect(await cardOn(a, id)).toMatchObject({ answered: "allow" });
    expect(await a.call<RoutinePress>("routine", { id, text: "allow" })).toEqual({ result: { claimed: true, state: "already_settled", behavior: "allow" }, owners: [] });
    expect(await b.call<RoutinePress>("routine", { id, text: "allow" })).toEqual({ result: { claimed: true, state: "already_settled", behavior: "allow" }, owners: [onB.id] });
  });

  it("can be cancelled on the other PC", { timeout: 60_000 }, async () => {
    const { a, b, id } = await cardFromA(first, second);
    expect(await b.call<RoutinePress>("routine", { id, text: "deny" })).toMatchObject({ result: { state: "denied" }, owners: [] });
    await deliver(b, a);
    expect(await cardOn(a, id)).toMatchObject({ answered: "deny" });
    expect(await a.call<RoutinePress>("routine", { id, text: "allow" })).toMatchObject({ result: { state: "already_settled", behavior: "deny" }, owners: [] });
  });
});
