import type { Bot, Group, Message } from "./store-types";
import { roomOrder } from "../../shared/room-order";

// Lines from another PC can be joined in above a row that is on screen while they themselves are still on an
// older page. Moved at once, that row would take every line above it out of the window. It keeps its place and
// notes the new one here until that page is loaded.
const laterParent = Symbol("laterParent");
const settled = new WeakSet<Message[]>();
type Row = Message & { [laterParent]?: string };

/** The rows on the way up from `leafId`, with those in `moved` in their new place, and the first one that is not loaded. */
function wayUp(rows: ReadonlyMap<string, Row>, leafId: string | null | undefined, moved?: ReadonlySet<Row>) {
  const ids = new Set<string>();
  let at = leafId;
  while (at && !ids.has(at)) {
    const row = rows.get(at);
    if (!row) return { ids, loop: false, missing: at };
    ids.add(at);
    at = moved?.has(row) ? row[laterParent] : row.parentId;
  }
  return { ids, loop: Boolean(at) };
}

/** A changed row still in its old place, with the new one noted: settledRows moves it. */
export function placedRow({ messages }: Pick<Bot, "messages">, message: Message): Message {
  const { parentId } = message;
  const row = parentId && messages.find((shown) => shown.id === message.id);
  if (!row || row.parentId === parentId) return message;
  const waiting: Row = { ...message, parentId: row.parentId, [laterParent]: parentId };
  return waiting;
}

/** The first shown line that is not loaded, with every line in its new place: the next older page brings it and those above. */
export function missingRow(messages: readonly Message[], leafId: string | null | undefined): string | undefined {
  return wayUp(new Map(messages.map((row) => [row.id, row])), leafId, new Set(messages.filter((row: Row) => row[laterParent]))).missing;
}

/** Rows take their new place once every line on screen stays there and no loop closes. When `complete`, not between
 * two patches of a join, a new way that reaches the first line is the truth, also with fewer lines. */
export function settledRows(messages: Message[], leafId: string | null | undefined, complete = false, appendedTo?: Message[]): Message[] {
  const check = appendedTo && settled.has(appendedTo) ? messages.slice(-1) : messages;
  let waiting = check.filter((row: Row) => row[laterParent]);
  if (!waiting.length) {
    settled.add(messages);
    return messages;
  }
  const rows = new Map<string, Row>(messages.map((row) => [row.id, row]));
  const now = wayUp(rows, leafId);
  const shown = now.ids;
  const place = ({ [laterParent]: parentId, ...row }: Row) => void rows.set(row.id, { ...row, parentId });
  // Rows can need each other's new place, so all are tried at once first.
  const next = wayUp(rows, leafId, new Set(waiting));
  const kept = next.ids.size >= shown.size && [...shown].every((id) => next.ids.has(id));
  if (!next.loop && (kept || now.loop || (complete && !next.missing))) waiting.forEach(place);
  else for (let before = Infinity; waiting.length < before;) {
    before = waiting.length;
    waiting = waiting.filter((row: Row) => {
      const between = new Set<string>();
      let at: string | null | undefined = row[laterParent];
      while (at && rows.has(at) && !shown.has(at) && !between.has(at)) {
        between.add(at);
        at = rows.get(at)!.parentId;
      }
      if (shown.has(row.id)) {
        // lines may come in above it, up to the line that is there now
        if (row.parentId && rows.has(row.parentId) ? at !== row.parentId : at && rows.has(at)) return true;
        for (const id of between) shown.add(id);
      }
      place(row);
      return false;
    });
  }
  return messages.map((row) => rows.get(row.id)!);
}

/** The rows of a chat with an older page before them. A shown line can come before the page it is saved in, which then
 * puts it in its place. The next page is asked for from the first row. */
export function withOlderRows({ messages, activeLeafId }: Pick<Bot, "messages" | "activeLeafId">, older: { messages: Message[]; lines?: Message[] }, patched = (message: Message) => message): Message[] {
  const held = new Map(messages.map((message) => [message.id, message]));
  const page = older.messages.map((message) => held.get(message.id) ?? patched(message));
  const saved = new Set(page);
  const lines = older.lines?.filter((message) => !held.has(message.id)).map(patched) ?? [];
  return settledRows([...page.slice(0, 1), ...lines, ...page.slice(1), ...messages.filter((message) => !saved.has(message))], activeLeafId, true);
}

type PlacedRows = { messages: Message[]; waiting: Record<string, Message> };
/** A group's rows where every PC has them, with the `waiting` ones that hang on them. The others wait for the page that brings their place. */
export function roomRows({ messages, hasMore }: Pick<Group, "messages" | "hasMore">, waiting: Record<string, Message> = {}, head = messages.at(-1)?.id): PlacedRows {
  const [line, ...more] = Object.values(waiting);
  // a long group's old lines come by the thousand, nearly all alone below their own
  if (line && !more.length && !hasMore && line.id !== head && !messages.some((row) => row.parentId === line.parentId || row.parentId === line.id)) {
    const at = messages.findIndex((row) => row.id === line.parentId);
    if (at >= 0) return { messages: messages.toSpliced(at + 1, 0, line), waiting: {} };
  }
  const ids = new Set(messages.map((row) => row.id));
  const lines = Object.values(waiting).filter((row) => !ids.has(row.id) && (!hasMore || row.id === head || ids.has(row.parentId ?? "")) && ids.add(row.id));
  // others can hang on these
  if (lines.length) return roomRows({ messages: [...messages, ...lines], hasMore }, waiting, head);
  return { messages: roomOrder(messages, head, hasMore), waiting: Object.fromEntries(Object.entries(waiting).filter(([id]) => !ids.has(id))) };
}
