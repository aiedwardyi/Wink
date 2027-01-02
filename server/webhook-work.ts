import { webhookWork } from "../shared/open-question.ts";
import { backwards, isForeignReport, isWakeNote, paneNoteWindow } from "./pane-wake.ts";
import type { Message, TaskRecord } from "./store.ts";

export { webhookWork };

type Notes = Pick<TaskRecord, "paneNotesDeliveredId" | "paneNotesPendingIds" | "paneNotesSkippedId">;

export function webhookWake(newestFirst: Iterable<Message>, task?: Notes) {
  for (const row of paneNoteWindow(newestFirst, task?.paneNotesDeliveredId ?? undefined, task?.paneNotesPendingIds, undefined, task?.paneNotesSkippedId)) {
    if (isWakeNote(row) && !isForeignReport(row)) return webhookWork(row);
  }
  return false;
}

/** `report`: true for a foreign report's own turn, false for any other turn nobody typed. The user's own turn takes both. */
export function holdOtherNotes(rows: Message[], task: Notes, skip: Set<string>, webhook: boolean, report?: boolean, other?: (row: Message) => boolean) {
  const held: string[] = [];
  for (const row of paneNoteWindow(backwards(rows), task.paneNotesDeliveredId ?? undefined, task.paneNotesPendingIds, skip)) {
    if (isWakeNote(row) && (webhookWork(row) !== webhook || (report !== undefined && isForeignReport(row) !== report) || other?.(row))) {
      skip.add(row.id);
      held.push(row.id);
    }
  }
  return held;
}
