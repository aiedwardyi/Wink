import type { DatabaseSync } from "node:sqlite";

import { linkOldLines, roomOrder, type RoomLine } from "../shared/room-order.ts";
import { isConflictNotice } from "../shared/sync-notice.ts";
import { isReply, newReplies, readBoundary } from "../src/lib/shown-message.ts";
import { canWait, listPage, type Tail } from "./chat-tail.ts";
import type { TailRead } from "./cold-thread-worker.ts";
import { activePathBackOn, linesUpOn, rowToMessage, startsRoomOn, threadPageBeforeOn, threadTailOn, unreadPathBackOn } from "./message-db.ts";
import type { Message } from "./store.ts";

export type RoomPlace = { before?: string | null; around?: string | null; leaf?: string | null };
export type EarlierReplies = { before: string; readAt?: number; seen: number; turns: (string | undefined)[]; pageSize: number; leaf?: string | null; page?: { ids: string[]; readThrough?: string | null; unreadFromId?: string } };

export function earlierRepliesOn(db: DatabaseSync, threadId: string, { before, readAt, seen, turns, pageSize, leaf, page: direct }: EarlierReplies) {
  const result = { before, readAt, count: 0 };
  // Rows come newest first.
  const counted = (rows: Message[]) => newReplies(rows.reverse(), [...rows.keys()], turns);
  const unread: Message[] = [];
  // Stop once every candidate is accounted for, even in a room with no line of our own.
  let left = readAt === undefined ? Infinity : Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND at > ? AND kind = 'text'").get(threadId, readAt)!.n) - seen;
  if (direct) {
    if (left <= 0) return result;
    const shown = new Set(direct.ids);
    if (direct.unreadFromId && shown.has(direct.unreadFromId)) return result;
    const sinceMark: Message[] = [];
    result.before = direct.ids.at(-1) ?? before;
    let above = false;
    // a marked reply needs every line above the page, also those read before it
    const path = readAt === undefined || direct.unreadFromId ? activePathBackOn(db, threadId) ?? [] : unreadPathBackOn(db, threadId, shown, readAt, direct.readThrough);
    for (const row of path) {
      if (row.id === direct.readThrough || (readAt === undefined && readBoundary(row))) break;
      if (!above && shown.has(row.id)) {
        if (!isConflictNotice(row)) result.before = row.id;
        continue;
      }
      above = true;
      if (direct.unreadFromId && row.kind === "text") {
        sinceMark.push(row);
        if (row.id === direct.unreadFromId && isReply(row)) return { ...result, count: counted(sinceMark), unreadFromId: row.id };
      }
      if (row.kind === "text" && !readBoundary(row, readAt)) {
        unread.push(row);
        if (--left === 0) break;
      }
    }
    return { ...result, count: counted(unread) };
  }
  while (left > 0) {
    const page = roomPageOn(db, threadId, pageSize, { before, leaf });
    for (let i = page.messages.length - 1; i >= 0; i--) {
      const row = page.messages[i]!;
      if (readBoundary(row, readAt)) {
        if (readBoundary(row)) return { ...result, count: counted(unread) };
      } else if (row.kind === "text") {
        left--;
        unread.push(row);
      }
    }
    if (!page.hasMore || !page.messages.length) break;
    before = page.messages[0]!.id;
  }
  return { ...result, count: counted(unread) };
}

export function pageOn(db: DatabaseSync, { threadId, count, room, before, lines, list }: Extract<TailRead, { count: number }>): Tail {
  const offscreen = Boolean(list?.offscreen);
  const page = room ? roomPageOn(db, threadId, count - 1, room, offscreen)
    : before !== undefined ? threadPageBeforeOn(db, threadId, before, count) : threadTailOn(db, threadId, count, offscreen);
  const from = lines === true && before === undefined ? page.activeLeafId || page.messages.at(-1)?.id : lines;
  const found = from ? { ...page, lines: linesUpOn(db, threadId, from, count - 1, page.messages.slice(1 - count)) } : page;
  return list ? listPage(found, count - 1, list.offscreen) : found;
}

const PARENT = "json_extract(json, '$.parentId')";
const UP = "SELECT json FROM messages WHERE thread_id = ?1 AND rowid <= (SELECT rowid FROM messages WHERE thread_id = ?1 AND id = coalesce(?2, (SELECT active_leaf_id FROM thread_state WHERE thread_id = ?1))) ORDER BY rowid DESC";
const DOWN = `SELECT json FROM messages WHERE thread_id = ?1 AND rowid >= (SELECT MIN(rowid) FROM messages WHERE thread_id = ?1 AND ${PARENT} = ?2) ORDER BY rowid`;
const BELOW = `WITH RECURSIVE below(id) AS (SELECT ?2 UNION SELECT messages.id FROM below CROSS JOIN messages ON thread_id = ?1 AND ${PARENT} = +below.id) SELECT json FROM below CROSS JOIN messages ON thread_id = ?1 AND messages.id = below.id`;

/** A group page in shared/room-order.ts's order, with the line above it first when `hasMore`. */
export function roomPageOn(handle: DatabaseSync, threadId: string, limit: number, place: RoomPlace, offscreen = false): Tail {
  if (handle.isTransaction) return roomPage(handle, threadId, limit, place, offscreen);
  // The upward walk and the branch it describes must see the same commit.
  handle.exec("BEGIN");
  try {
    return roomPage(handle, threadId, limit, place, offscreen);
  } finally {
    handle.exec("ROLLBACK");
  }
}

function roomPage(handle: DatabaseSync, threadId: string, limit: number, { before, around, leaf }: RoomPlace, offscreen: boolean): Tail {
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
    const options = !place && offscreen && messages.some(canWait) ? all<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? AND kind = 'options' ORDER BY rowid") : [];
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
  const { head: stored, under } = all<{ head: string | null; under: number }>(`SELECT (SELECT active_leaf_id FROM thread_state WHERE thread_id = ?1) AS head, COUNT(*) AS under FROM messages WHERE thread_id = ?1 AND ${PARENT} IN (SELECT value FROM json_each(?2))`,
    JSON.stringify(held))[0]!;
  const head = leaf === undefined ? stored : leaf;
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

  if (before && known && straight && rows[0]?.parentId === null && startsRoomOn(handle, threadId, rows[0].id)) {
    return page(rows.slice(0, -1), rows.length > limit + 1);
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
