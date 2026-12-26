// An engine can call a reply its last words and still go on: a Stop hook sends it back to work.
import type { AskEnd } from "../shared/ask-end.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { turnEndStamp } from "./stopped-reply.ts";
import type { Message, Store } from "./store.ts";
import { cutOffBots } from "./task-cut-off.ts";
import { isRecoveringPacket, stoppedSince } from "./task-recovery-flush.ts";

/** Whether an event after an engine's last words says that it works on; a new kind has to answer here. */
const GOES_ON: Record<RuntimeEvent["type"], boolean> = {
  "session.started": true,
  "session.exited": true,
  "session.compacted": true,
  "turn.started": true,
  "turn.notice": true,
  "turn.stage": true,
  "turn.retrying": true,
  "turn.completed": false,
  "item.started": true,
  "item.updated": true,
  "item.completed": true,
  "content.delta": true,
  "request.opened": true,
  "request.resolved": true,
  "thread.token-usage.updated": false,
  "account.rate-limits.updated": false,
  "runtime.error": true,
};

/** Keeps the row that holds each running turn's last words, and takes the mark off once the turn goes on. */
export function lastWordsWatch(takeOff: (threadId: string, messageId: string) => void) {
  const open = new Map<string, { threadId: string; messageId: string }>();
  return {
    said(slot: string, threadId: string, messageId: string) {
      open.set(slot, { threadId, messageId });
    },
    /** `cut` reads how a turn.completed ended the turn early; undefined when it finished. */
    observe(event: RuntimeEvent, cut: () => AskEnd | undefined) {
      const row = open.get(event.threadId);
      const over = event.type === "turn.completed";
      if (!row || !(over || GOES_ON[event.type])) return;
      open.delete(event.threadId);
      if (!over || cut()) takeOff(row.threadId, row.messageId);
    },
  };
}

/** Whether the rows below a line hold the last words of its turn: those of a turn a later line began answer that one. */
export const answeredBy = (below: readonly Message[]) =>
  below.some(({ lastWords }) => lastWords && !below.some(({ id }) => id === lastWords));

/** At start: a group bot's last words get the end a crash kept from them, before anyone reads who still owes an answer. */
export function endLastWords(store: Store): void {
  for (const { threadId, hosted } of store.groups) {
    try {
      const packet = hosted ? null : store.taskPacket(threadId);
      if (!packet || !isRecoveringPacket(packet)) continue;
      const open = [packet.instructionId, ...cutOffBots(packet).map(({ lineId }) => lineId)];
      const rows = store.rowsFrom(threadId, new Set(open.flatMap((id) => id ?? [])));
      for (const [index, { id, at, from, lastWords, turnEnd }] of rows.entries()) {
        // a line their bot took after them is still open
        if (!lastWords || turnEnd || !from || stoppedSince(packet, at) || rows.slice(index).some((row) => row.steered && (row.takenBy ?? from.botId) === from.botId)) continue;
        const voted = rows.some((row) => row.vote && row.turnLineId === lastWords && row.from?.botId === from.botId);
        const end = turnEndStamp(rows, { from, turnLineId: lastWords, ask: false }, undefined, store.row(threadId, lastWords), voted);
        if (end?.id === id) store.patchRow(threadId, id, end.patch);
      }
    } catch (error) {
      console.error(`task state: ${threadId} not settled after its last words`, error);
    }
  }
}
