import { paneNoteText } from "./context-compaction.ts";
import { guestPanes, ownerNotes, ownPanes, panesReported, stopPaneWakes } from "./pane-owners.ts";
import { webhookWork } from "./webhook-work.ts";
import { isWakeNote, paneWakeStart } from "./pane-wake.ts";
import type { Message, Store } from "./store.ts";

type RoomStore = Pick<Store, "activePath" | "patchRow" | "groupByThread">;

function roomWorkerNotes(rows: readonly Message[], botId: string) {
  return rows.filter(row => row.roomWorker?.botId === botId && !row.roomWorker.delivered && isWakeNote(row) && row.text);
}

export function roomWorkerDelivery(store: RoomStore, threadId: string, rows: readonly Message[], botId: string, ask?: string, webhook = false) {
  const notes = roomWorkerNotes(rows, botId).filter(row => row.roomWorker?.ask === ask && webhookWork(row) === webhook);
  const panes = notes.flatMap(row => row.workerSessionId ?? []);
  const read = Date.now();
  const mark = (state: "delivered" | "skipped") => {
    for (const row of notes) store.patchRow(threadId, row.id, { roomWorker: { ...row.roomWorker!, [state]: true } });
  };
  return {
    text: notes.map(row => row.noteType === "held-spawn" ? row.text! : paneNoteText(row.text!)),
    guest: guestPanes(botId, panes),
    asOwner: ownerNotes(botId, notes),
    /** The owner's reports are a request of their own, keyed to the newest one this turn delivers. */
    start: notes.length > 0 && panes.length === notes.length && ownPanes(botId, panes) ? paneWakeStart(notes) : undefined,
    delivered() {
      mark("delivered");
      panesReported(botId, panes, read);
      return notes.length > 0 && roomWorkerNotes(store.activePath(threadId), botId).length > 0;
    },
    /** The model refused them: they wait for the next message or report, and no start or wake sends them by itself. */
    skipped: () => mark("skipped"),
  };
}

export function stopRoomWorkers(store: RoomStore, threadId: string): void {
  stopPaneWakes(threadId);
  for (const row of store.activePath(threadId)) {
    if (row.roomWorker && !row.roomWorker.delivered) store.patchRow(threadId, row.id, { roomWorker: { ...row.roomWorker, delivered: true } });
  }
}

export function roomWorkerWake(store: RoomStore, botId: string, threadId: string) {
  const group = store.groupByThread(threadId);
  if (!group || !group.memberIds.includes(botId)) return;
  const pending = () => roomWorkerNotes(store.activePath(threadId), botId).filter(row => !row.roomWorker!.skipped);
  const first = pending()[0];
  if (!first) return;
  return {
    ...(webhookWork(first) && { webhook: true }),
    groupId: group.id, hop: 0, chainAsk: first.roomWorker?.ask,
    ready: async () => pending().some(row => row.id === first.id),
  };
}
