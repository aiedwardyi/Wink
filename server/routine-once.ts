import { keptVersions } from "./message-db.ts";
import type { Routine, RoutineManager } from "./routines.ts";
import type { Message, Store } from "./store.ts";
import type { RoutineRequestCardData } from "../shared/routine-request.ts";

type Answer = Pick<RoutineRequestCardData, "resultId" | "appliedAt" | "elsewhere"> & { resultId: string };

function answersOn({ card }: Message): Answer[] {
  const { resultId, appliedAt, elsewhere } = card?.routineRequest ?? {};
  return card?.answered === "allow" && resultId ? [{ resultId, appliedAt, elsewhere }] : [];
}

/** The same on every PC. The PC that made the card goes first: an older Wink there never gives its routine up. */
function firstAnswer(answers: Answer[]): Answer {
  return answers.reduce((a, b) => {
    const order = Number(a.elsewhere ?? false) - Number(b.elsewhere ?? false);
    return order < 0 || (order === 0 && a.resultId <= b.resultId) ? a : b;
  });
}

/** Two PCs can confirm one card before they reach each other. Once they do, one of the two routines stays. */
export function keepRoutinesOnce(store: Pick<Store, "row" | "optionRows" | "patchMessage" | "onChange" | "importingSync">, routines: RoutineManager) {
  function settle(routine: Routine, cards: boolean): void {
    const { id, sourceThreadId, requestMessageId } = routine;
    const row = sourceThreadId && requestMessageId ? store.row(sourceThreadId, requestMessageId) : undefined;
    const request = row?.card?.routineRequest;
    if (!row || !request || row.card!.answered !== "allow") return;
    const own: Answer = { resultId: id, appliedAt: routine.createdAt, elsewhere: routine.botId !== request.botId || undefined };
    const first = firstAnswer([row, ...keptVersions(sourceThreadId!, row.id)].flatMap(answersOn).concat(own));
    // The card goes first: without its routine, this PC would no longer look at it.
    if (request.resultId !== first.resultId) {
      if (!cards) return;
      store.patchMessage(sourceThreadId!, row.id, { card: { ...row.card!, routineRequest: { ...request, ...first } } });
    }
    if (first.resultId !== id) routines.giveUp(id);
  }

  /** `cards` is false until chat sync listens: a card changed before that would not reach the other PC. */
  function check(cards = true): void {
    for (const routine of routines.listRoutines()) {
      try {
        settle(routine, cards);
      } catch (error) {
        console.error("routine: could not settle a card confirmed on two PCs, retrying at the next sync", error);
      }
    }
  }

  let waiting = false;
  store.onChange(() => {
    if (!store.importingSync || waiting) return;
    waiting = true;
    // A write during the import would not go out to the other PC.
    queueMicrotask(() => {
      waiting = false;
      check();
    });
  });

  return {
    check,
    /** The person deleted it: no card of its chat names it as there, and its own must not take the other PC's routine away. */
    removed({ id, sourceThreadId, requestMessageId }: Routine): void {
      if (!sourceThreadId) return;
      const own = requestMessageId ? store.row(sourceThreadId, requestMessageId) : undefined;
      for (const { id: rowId, card } of new Set([...(own ? [own] : []), ...store.optionRows(sourceThreadId)])) {
        const request = card?.routineRequest;
        if (!request?.resultId || (request.resultId !== id && !("routineId" in request.operation && request.operation.routineId === id))) continue;
        const { resultId: _resultId, ...routineRequest } = request;
        store.patchMessage(sourceThreadId, rowId, { card: { ...card!, routineRequest } });
      }
    },
  };
}
