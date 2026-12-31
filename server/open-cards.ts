// A chat's question cards still open, as askStates reads its shown path: each is settled by the few rows its own keys find.
import type { StatementSync } from "node:sqlite";
import { answerPrefix, answersQuestion, isAskUserCard, questionOf } from "../shared/open-question.ts";
import { ASK_BATCH, ASK_KEYS, askLink, askQuestion, askState, askWords, messageDatabase, rowToMessage, stretchesUp, typedRow, unfilledRows } from "./message-db.ts";
import type { Message } from "./store.ts";

type Found = { place: number; message: Message };
/** One key's rows: the first between two places, or all their places. */
type Seek = { key: string; first: StatementSync; all: StatementSync };
const { card, older, open } = ASK_KEYS;
// REPLACE leaves a moved row's old entry behind: each reader checks the row it gets
const noted = (key: string, index = "sqlite_autoindex_ask_rows_1") => `SELECT m.rowid AS place, m.json FROM ask_rows a INDEXED BY ${index} CROSS JOIN messages m ON m.rowid = a.position AND m.thread_id = a.thread_id WHERE a.thread_id = ? AND ${key}`;
const waiting = (key: number) => noted(`a.key = ${key} AND ${key} = ${askState("m.")}`);
// typed lines not noted yet: a batch is noted once it is full
const unnoted = `SELECT m.rowid AS place, m.json FROM messages m NOT INDEXED WHERE m.rowid > (SELECT MAX(rowid) FROM messages) / ${ASK_BATCH} * ${ASK_BATCH} AND m.thread_id = ? AND ${typedRow("m.")}`;
const isCard = ({ message }: Found) => isAskUserCard(message);

/** Which of these chats hold a card nothing marks closed, or undefined while older rows are still being noted. */
export function maybeAsking(threadIds: Iterable<string>): string[] | undefined {
  const db = messageDatabase();
  if (unfilledRows(db, "ask_rows")) return undefined;
  return db.prepare(`SELECT value AS id FROM json_each(?) WHERE EXISTS (SELECT 1 FROM ask_rows WHERE thread_id = value AND key IN (${older}, ${open}))`)
    .all(JSON.stringify([...threadIds])).map((row) => String(row.id));
}

/** The lines on any branch that name this card as the one they answer. */
export function answerLines(threadId: string, cardId: string): Message[] {
  const db = messageDatabase();
  return [
    ...db.prepare(noted(`a.key = ${askLink("?")}`)).all(threadId, cardId),
    ...db.prepare(`${unnoted} AND json_extract(m.json, '$.answersCard') = ?`).all(threadId, cardId),
  ].map((row) => rowToMessage({ json: String(row.json) })).filter((row) => row.answersCard === cardId && answersQuestion(row));
}

/** Whether the rows of a chat not loaded show this card open. False also when only the whole chat can tell. */
export function plainlyOpen(threadId: string, leaf: string | null, cardId: string): boolean {
  return Boolean(leaf && maybeAsking([threadId])?.length && openAskCards(threadId, leaf, cardId)?.length) && !answerLines(threadId, cardId).length;
}

/** A null leaf reads a hosted room in insertion order, including replies on other branches. `only` reads no other card, and gives undefined where that takes the path above it. */
export function openAskCards(threadId: string, leaf: string | null, only?: string): Message[] | undefined {
  const db = messageDatabase();
  if (leaf !== null && db.prepare("SELECT 1 FROM jumps_unread WHERE thread_id = ?1 UNION ALL SELECT 1 FROM worker_steps_unfilled WHERE thread_id = ?1").get(threadId)) return undefined;
  const found = (row: Record<string, unknown>): Found => ({ place: Number(row.place), message: rowToMessage({ json: String(row.json) }) });
  const maybe = only === undefined ? db.prepare(waiting(open)).all(threadId).map(found)
    : db.prepare("SELECT rowid AS place, json FROM messages WHERE thread_id = ? AND id = ?").all(threadId, only).map(found).filter((row) => isCard(row) && !row.message.card!.answered && !row.message.card!.dismissed);
  const olders = db.prepare(`${waiting(older)} AND a.position < ? ORDER BY a.position DESC LIMIT 1`);
  const olderBefore = (place: number) => {
    const row = olders.get(threadId, place);
    return row && found(row);
  };
  let passing = only === undefined ? olderBefore(Number.MAX_SAFE_INTEGER) : undefined;
  if (passing) maybe.push(passing);
  if (!maybe.length) return [];

  let from = Math.min(...maybe.map(({ place }) => place));
  let path: Array<{ top: number; bottom: number }>;
  // a synced row can be stored before its parent, so the path may come back up
  let rising: boolean;
  let lowest: number[];
  const places = new Map<string, number[]>();
  const readPath = () => {
    path = leaf === null ? [{ bottom: 0, top: Number.MAX_SAFE_INTEGER }] : [...stretchesUp(threadId, leaf, from)];
    rising = path.every(({ top }, i) => !i || top < path[i - 1]!.bottom);
    // the last piece may come back into another one
    lowest = path.slice(0, -1).map((_, i) => i).sort((a, b) => path[a]!.bottom - path[b]!.bottom);
    places.clear();
  };
  const stretchOf = (place: number) => {
    let low = 0;
    for (let end = lowest.length; low < end;) {
      const middle = (low + end) >> 1;
      if (path[lowest[middle]!]!.bottom <= place) low = middle + 1;
      else end = middle;
    }
    const holds = (i: number | undefined) => i !== undefined && path[i] !== undefined && path[i]!.bottom <= place && place <= path[i]!.top;
    return holds(lowest[low - 1]) ? lowest[low - 1]! : holds(path.length - 1) ? path.length - 1 : -1;
  };
  readPath();
  let unsure = false;
  const onPath = ({ place }: Found) => {
    if (from && stretchOf(place) < 0 && (place < from || db.prepare("SELECT 1 FROM worker_step_rows WHERE thread_id = ? AND position < ? AND parent_position >= ? LIMIT 1").get(threadId, from, from))) {
      if (only !== undefined) {
        unsure = true;
        return false;
      }
      from = 0;
      readPath();
    }
    return stretchOf(place) >= 0;
  };
  const before = (a: number, b: number) => a !== Infinity && (b === Infinity || stretchOf(a) > stretchOf(b) || (stretchOf(a) === stretchOf(b) && a < b));
  // a card that does not stay open closes at the next one, so only the path's last can wait
  while (passing && !(isCard(passing) && onPath(passing) && rising!)) if ((passing = olderBefore(passing.place))) maybe.push(passing);

  const tail = db.prepare(`${unnoted} ORDER BY m.rowid`).all(threadId).map(found);
  const seek = (key: string, index = "sqlite_autoindex_ask_rows_1"): Seek => ({
    key,
    first: db.prepare(`${noted(key, index)} AND a.position > ? AND a.position < ? ORDER BY a.position LIMIT 1`),
    all: db.prepare(`SELECT a.position AS place FROM ask_rows a INDEXED BY ${index} WHERE a.thread_id = ? AND ${key} AND a.position >= ?`),
  });
  const read = db.prepare("SELECT rowid AS place, json FROM messages WHERE rowid = ? AND thread_id = ?");
  const known = new Map(tail.map((line) => [line.place, line]));
  const rowAt = (place: number) => {
    if (!known.has(place)) {
      const row = read.get(place, threadId);
      if (row) known.set(place, found(row));
    }
    return known.get(place);
  };
  /** A key's places on the path, in its order, with the lines not noted yet: one read, where a question for each piece of a long path took seconds. */
  const placesOf = ({ key, all }: Seek, keys: readonly string[]) => {
    const name = JSON.stringify([key, ...keys]);
    let list = places.get(name);
    if (!list) {
      const stored = all.all(threadId, ...keys, from).map((row) => Number(row.place));
      list = [...new Set([...stored, ...tail.map(({ place }) => place)])].filter((place) => stretchOf(place) >= 0).sort((a, b) => (before(a, b) ? -1 : 1));
      places.set(name, list);
    }
    return list;
  };
  const cards = seek(`a.key = ${card}`);
  const asked = seek(`a.key = ${askQuestion("?")}`);
  const linked = seek(`a.key = ${askLink("?")}`);
  const quotes = seek(`a.key >= ${askWords("?")} AND a.key < ${askWords("?")} || char(1114111)`);
  const worded = seek(`a.key = ${askWords("?")}`);
  const typed = seek("typeof(a.key) = 'text' AND substr(a.key, 1, 1) <> ' '", "ask_rows_place");
  /** The first row after `after` and before `until` on the path that `fits`. */
  const next = (after: number, until: number, rows: Seek, keys: readonly string[], fits: (row: Found) => boolean): Found | undefined => {
    if (!rising) {
      const list = placesOf(rows, keys);
      let at = 0;
      for (let end = list.length; at < end;) {
        const middle = (at + end) >> 1;
        if (before(after, list[middle]!)) end = middle;
        else at = middle + 1;
      }
      for (; at < list.length && before(list[at]!, until); at++) {
        const row = rowAt(list[at]!);
        if (row && fits(row)) return row;
      }
      return undefined;
    }
    let low = after;
    for (let i = stretchOf(after); i >= 0;) {
      const high = Math.min(until, Number.MAX_SAFE_INTEGER);
      const row = rows.first.get(threadId, ...keys, low, high);
      const late = row && !(tail[0] && tail[0].place < Number(row.place)) ? undefined : tail.find((line) => line.place > low && line.place < high && fits(line));
      const hit = row && (!late || Number(row.place) < late.place) ? found(row) : late;
      if (!hit) return undefined;
      if (hit.place <= path[i]!.top) {
        if (hit === late || fits(hit)) return before(hit.place, until) ? hit : undefined;
        low = hit.place;
        continue;
      }
      do i--; while (i >= 0 && path[i]!.top < hit.place);
      if (i >= 0) low = Math.max(path[i]!.bottom, hit.place) - 1;
    }
    return undefined;
  };

  const following = new Map<number, Found | undefined>();
  const nextCard = ({ place }: Found) => {
    if (!following.has(place)) following.set(place, next(place, Infinity, cards, [], isCard));
    return following.get(place);
  };
  const titled = db.prepare(`${noted(`a.key = ${askQuestion("?")}`)} ORDER BY a.position DESC`);
  /** A line that names no question: neither by its link nor by quoting a card above it. */
  const plain = (line: Found) => {
    const text = line.message.text ?? "";
    if (line.message.answersCard !== undefined || !answersQuestion(line.message)) return false;
    const quote = text.startsWith("Re: “") ? text.slice(0, text.indexOf("\n") + 1) : "";
    if (!quote) return true;
    for (const row of titled.iterate(threadId, quote.slice(5, -2))) {
      const above = found(row);
      if (isCard(above) && answerPrefix(above.message) === quote && onPath(above) && before(above.place, line.place)) return false;
    }
    return true;
  };

  const held: number[] = [];
  const closed = new Map<number, number>();
  /** Where the path closes a card, as askStates replays it: Infinity when nothing does. */
  const closedAt = (asking: Found): number => {
    let end = closed.get(asking.place);
    if (end === undefined) closed.set(asking.place, end = closing(asking));
    return end;
  };
  /** `soon`: any place that closes it will do. */
  const closing = (asking: Found, soon = false): number => {
    const { place, message } = asking;
    const { subtitle = "", options = [], staysOpen, dismissed, answered } = message.card!;
    if (dismissed && !answered) return place;
    let end = next(place, Infinity, linked, [message.id], (row) => row.message.answersCard === message.id && answersQuestion(row.message))?.place ?? Infinity;
    if (soon && end !== Infinity) return end;
    const newer = staysOpen ? next(place, end, asked, [subtitle], (row) => isCard(row) && questionOf(row.message) === questionOf(message)) : nextCard(asking);
    if (newer && before(newer.place, end)) end = newer.place;
    if (soon && end !== Infinity) return end;
    const prefix = answerPrefix(message);
    const quote = next(place, end, quotes, [prefix, prefix], (row) => row.message.answersCard === undefined && answersQuestion(row.message) && row.message.text!.startsWith(prefix));
    if (quote && !next(place, quote.place, asked, [subtitle], (row) => isCard(row) && answerPrefix(row.message) === prefix)) end = quote.place;
    if (staysOpen && options.length) {
      const below = nextCard(asking)?.place ?? Infinity;
      let until = before(below, end) ? below : end;
      for (const choice of options) {
        const line = next(place, until, worded, [choice], (row) => row.message.text!.trim() === choice && plain(row));
        if (line) end = until = line.place;
      }
      return end;
    }
    // nothing typed gets past a card that is still open
    const until = held.reduce((first, card) => (before(place, card) && before(card, first) ? card : first), end);
    let latest = asking;
    let after = nextCard(asking);
    for (let line = next(place, until, typed, [], plain); line;) {
      let taken: number | undefined;
      while (after && before(after.place, line.place)) {
        const at = closedAt(after);
        if (!before(at, line.place)) {
          taken = at;
          break;
        }
        latest = after;
        after = nextCard(after);
      }
      // a choice of the newest card answers no other one, even once that card is closed
      if (taken === undefined && (latest === asking || !latest.message.card!.options?.includes(line.message.text!.trim()))) return line.place;
      line = next(taken ?? line.place, until, typed, [], plain);
    }
    return end;
  };
  const waits = maybe.filter((row) => isCard(row) && onPath(row)).sort((a, b) => (before(a.place, b.place) ? 1 : -1)).filter((asking) => {
    if ((closed.get(asking.place) ?? closing(asking, true)) !== Infinity) return false;
    held.push(asking.place);
    return true;
  }).reverse().map(({ message }) => message);
  return unsure ? undefined : waits;
}
