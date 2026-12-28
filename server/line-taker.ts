// Who took a line is a local bot id: it stays on this server, and no copy a client or another device gets carries it.
import type { Message } from "./store.ts";

/** The row a client or another device gets. */
export function withoutTaker(row: Message): Message {
  if (row.takenBy === undefined && row.steerRead === undefined) return row;
  const { takenBy: _takenBy, steerRead: _steerRead, ...shown } = row;
  return shown;
}

/** Another device's copy of a row, as this server saves it: the taker saved here stays, or a fast reply answers a line the bot already took. */
export function syncedRow(copy: Message, stored: Message | undefined): Message {
  const takenBy = stored?.takenBy;
  const steerRead = stored?.steerRead;
  if (copy.takenBy === takenBy && copy.steerRead === steerRead) return copy;
  return { ...withoutTaker(copy), ...(takenBy !== undefined && { takenBy }), ...(steerRead && { steerRead }) };
}

/** syncedRow over a whole transcript another device sent. */
export function syncedRows(copies: readonly Message[], stored: readonly Message[]): Message[] {
  const taken = new Map(stored.filter((row) => row.takenBy !== undefined || row.steerRead).map((row) => [row.id, row]));
  return copies.map((copy) => syncedRow(copy, taken.get(copy.id)));
}
