import type { DatabaseSync } from "node:sqlite";

import { linkOldLines, roomOrder, type RoomLine } from "../shared/room-order.ts";
import type { Tail } from "./chat-tail.ts";
import { rowToMessage } from "./message-db.ts";
import type { Message } from "./store.ts";

export type RoomPlace = { before?: string | null; around?: string | null };

const PARENT = "json_extract(json, '$.parentId')";
const UP = "SELECT json FROM messages WHERE thread_id = ?1 AND rowid <= (SELECT rowid FROM messages WHERE thread_id = ?1 AND id = coalesce(?2, (SELECT active_leaf_id FROM thread_state WHERE thread_id = ?1))) ORDER BY rowid DESC";
const DOWN = `SELECT json FROM messages WHERE thread_id = ?1 AND rowid >= (SELECT MIN(rowid) FROM messages WHERE thread_id = ?1 AND ${PARENT} = ?2) ORDER BY rowid`;
const BELOW = `WITH RECURSIVE below(id) AS (SELECT ?2 UNION SELECT messages.id FROM below CROSS JOIN messages ON thread_id = ?1 AND ${PARENT} = +below.id) SELECT json FROM below CROSS JOIN messages ON thread_id = ?1 AND messages.id = below.id`;

/** A page of a group in shared/room-order.ts's order, the line above it first when `hasMore`. A fork further up, the top or a line without a parent takes the links of the whole group: never on the server's thread. */
export function roomPageOn(handle: DatabaseSync, threadId: string, limit: number, { before, around }: RoomPlace): Tail {
  // SAFETY: Each statement here selects the columns its caller names, of the stored message JSON or the thread's state.
  const all = <T>(sql: string, ...given: string[]) => handle.prepare(sql).all(threadId, ...given) as T[];
  const walk = (sql: string, key: "id" | "parentId", next: "id" | "parentId", from: string | null, most: number): Message[] => {
    const rows: Message[] = [];
    const run = handle.prepare(sql);
    let want: string | null | undefined = from;
    for (let had = -1; (want || !rows.length) && rows.length > had && rows.length < most; ) {
      had = rows.length;
      for (const { json } of run.iterate(threadId, want ?? null)) {
        const row = rowToMessage({ json: String(json) });
        if (rows.length && row[key] !== want) break;
        want = row[next];
        if (rows.push(row) === most) break;
      }
    }
    return rows;
  };
  const place = before || around || null;
  const answers = () => all<{ id: string; ask: string }>("SELECT id, json_extract(json, '$.turnLineId') AS ask FROM messages WHERE thread_id = ? AND instr(json, '\"vote\":') > 0");
  const page = (messages: Message[], hasMore: boolean): Tail => {
    const shown = new Set(messages.map((row) => row.id));
    const options = place ? [] : all<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? AND kind = 'options' ORDER BY rowid");
    return { messages, hasMore, options: options.map(rowToMessage).filter((row) => !shown.has(row.id)), activeLeafId: head };
  };

  const below = around ? Math.ceil((limit - 1) / 2) : 0;
  const newer = around ? walk(DOWN, "parentId", "id", around, below + 1) : [];
  const count = limit + (before ? 2 : 1) - Math.min(below, newer.length);
  const older = walk(UP, "id", "parentId", place, count);
  const rows = [...older.reverse(), ...newer];
  const ids = [...new Set(rows.map((row) => row.id))];
  // the line below the page, when there is one, says where the page ends
  const past = before || newer.length > below ? 1 : 0;
  const held = ids.slice(0, rows.length - past);
  const { head, under } = all<{ head: string | null; under: number }>(`SELECT (SELECT active_leaf_id FROM thread_state WHERE thread_id = ?1) AS head, COUNT(*) AS under FROM messages WHERE thread_id = ?1 AND ${PARENT} IN (SELECT value FROM json_each(?2))`,
    JSON.stringify(held))[0]!;
  const end = ids.indexOf(head ?? "");
  const known = ids.length === rows.length && !rows.some((row) => row.parentId === undefined);
  const straight = under === ids.length - 1;
  if (known && !place) {
    // with lines beside the newest ones, all that hangs below the first of them
    const near = straight ? rows : roomOrder(all<{ json: string }>(BELOW, ids[0] ?? "").map(rowToMessage), head);
    if (older.length === count || near.length === all<{ count: number }>("SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?")[0]!.count) return page(near.slice(-limit - 1), near.length > limit);
  } else if (known && straight && older.length === count && (end < 0 ? past : end === rows.length - 1)) {
    const shown = rows.slice(0, held.length);
    const asked = new Set(around ? shown.filter((row) => row.council).map((row) => row.id) : []);
    if (!asked.size || answers().every(({ id, ask }) => !asked.has(ask) || held.includes(id))) return page(shown, true);
  }

  const lines = all<RoomLine>(`SELECT id, at, ${PARENT} AS parentId FROM messages WHERE thread_id = ?`);
  const old = new Set(all<{ id: string }>(`SELECT id FROM messages WHERE thread_id = ? AND ${PARENT} IS NULL AND json_type(json, '$.parentId') IS NULL`).map((row) => row.id));
  for (const line of lines) if (old.has(line.id)) line.parentId = undefined;
  const order = roomOrder(linkOldLines(lines), head);
  const at = place ? order.findIndex((line) => line.id === place) : order.length;
  const start = Math.max(0, around ? Math.min(at - Math.floor((limit - 1) / 2), order.length - limit) : at - limit);
  let stop = around ? Math.min(order.length, start + limit) : at;
  const spots = new Map<string, number>(around ? order.map((line, index) => [line.id, index + 1]) : []);
  const last = new Map<string, number>();
  for (const { id, ask } of around ? answers() : []) last.set(ask, Math.max(last.get(ask) ?? 0, spots.get(id)!));
  const find = handle.prepare("SELECT json FROM messages WHERE thread_id = ? AND id = ?");
  const messages: Message[] = [];
  for (let i = Math.max(0, start - 1); i < stop; i++) {
    const row = { ...rowToMessage({ json: String(find.get(threadId, order[i]!.id)!.json) }), parentId: order[i]!.parentId };
    messages.push(row);
    if (i >= start && row.council) stop = Math.max(stop, last.get(row.id) ?? 0);
  }
  return page(messages, start > 0);
}
