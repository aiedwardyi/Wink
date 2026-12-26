import { afterEach, describe, expect, it } from "vitest";

import type { RoutineRunCardData } from "../shared/routine-run.ts";
import type { Message } from "./store.ts";
import { closeTwoPcs, deliver, HIGH, isNotice, LOW, twoPc, versions, visible, type TwoPc } from "./testing/two-pcs.ts";

afterEach(closeTwoPcs);

const card = (status: RoutineRunCardData["status"]): Partial<Message> => ({
  kind: "routine.run", text: `Routine "Install check" ${status}`,
  // SAFETY: Sync carries the card whole, and this chat reads only these fields.
  routineRun: { runId: "run-1", routineId: "routine-1", routineName: "Install check", status } as RoutineRunCardData,
});

describe.each([["A before B", LOW, HIGH], ["B before A", HIGH, LOW]])("a routine runs on A while a turn ends on B (writer order: %s)", (_order, writerA, writerB) => {
  /** A's card waits in both chats, and B has put it into one order with its own lines. A has not heard of that yet. */
  async function cardMovedOnB() {
    const a = twoPc("pc-a", writerA);
    const b = twoPc("pc-b", writerB);
    await a.call("append", { text: "base", at: 1_000 });
    await deliver(a, b);

    // The person asks on B; meanwhile A's routine puts its card in the same chat.
    await b.call("append", { text: "asked on B", at: 2_000 });
    const { id } = await a.call<Message>("append", { role: "bot", at: 3_000, patch: card("queued") });
    await a.call("flush");
    await b.call("append", { text: "answer on B", role: "bot", at: 4_000 });
    // B's turn ends: it reads the card and puts both lines in one order.
    await deliver(a, b);
    return { a, b, id };
  }

  async function settle(a: TwoPc, b: TwoPc) {
    for (let round = 0; round < 3; round++) {
      await deliver(b, a);
      await deliver(a, b);
    }
  }

  it.each(["completed", "failed", "cancelled", "missed"] as const)("shows on both PCs that the run has %s", { timeout: 60_000 }, async (end) => {
    const { a, b, id } = await cardMovedOnB();
    // The run starts on A before A has heard of that, and B reads the first change.
    await a.call("patch", { id, patch: card("running") });
    await deliver(a, b);
    // The run finishes, still before A reads B's order.
    await a.call("patch", { id, patch: card(end) });
    await settle(a, b);

    const [onA, onB] = [await a.snapshot(), await b.snapshot()];
    const seen = [onA, onB].map((pc) => ({
      status: visible(pc).find((row) => row.id === id)?.routineRun?.status, notices: visible(pc).filter(isNotice).length,
    }));
    expect(seen).toEqual([{ status: end, notices: 0 }, { status: end, notices: 0 }]);
    for (const pc of [a, b]) expect(versions(pc, id)).toHaveLength(1);
  });

  it("keeps both cards when the person reacted to one of them", { timeout: 60_000 }, async () => {
    const { a, b, id } = await cardMovedOnB();
    await b.call("patch", { id, patch: { reactions: [{ emoji: "👍", by: "user" }] } });
    await a.call("patch", { id, patch: card("completed") });
    await settle(a, b);
    for (const pc of [a, b]) expect(versions(pc, id).map((row) => [row.routineRun?.status, row.reactions?.length ?? 0]).sort()).toEqual([["completed", 0], ["queued", 1]]);
  });

  it("keeps both cards when they name two different ends", { timeout: 60_000 }, async () => {
    const { a, b, id } = await cardMovedOnB();
    await b.call("patch", { id, patch: card("failed") });
    await a.call("patch", { id, patch: card("completed") });
    await settle(a, b);
    for (const pc of [a, b]) expect(versions(pc, id).map((row) => row.routineRun?.status).sort()).toEqual(["completed", "failed"]);
  });
});
