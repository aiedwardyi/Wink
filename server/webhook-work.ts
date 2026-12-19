import { backwards, isWakeNote, paneNoteWindow } from "./pane-wake.ts";
import type { Message, TaskRecord } from "./store.ts";

export function webhookWork(row: Message): boolean {
  return "webhook" in row && row.webhook === true;
}

type Notes = Pick<TaskRecord, "paneNotesDeliveredId" | "paneNotesPendingIds" | "paneNotesSkippedId">;

export function webhookWake(rows: Message[], task?: Notes) {
  for (const row of paneNoteWindow(backwards(rows), task?.paneNotesDeliveredId ?? undefined, task?.paneNotesPendingIds, undefined, task?.paneNotesSkippedId)) {
    if (isWakeNote(row)) return webhookWork(row);
  }
  return false;
}

export function holdOtherNotes(rows: Message[], task: Notes, skip: Set<string>, webhook: boolean) {
  const held: string[] = [];
  for (const row of paneNoteWindow(backwards(rows), task.paneNotesDeliveredId ?? undefined, task.paneNotesPendingIds, skip)) {
    if (isWakeNote(row) && webhookWork(row) !== webhook) {
      skip.add(row.id);
      held.push(row.id);
    }
  }
  return held;
}
