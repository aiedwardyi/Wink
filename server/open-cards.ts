// A chat's question cards still open, as askStates reads its shown path: each is settled by the few rows its own keys find.
import type { StatementSync } from "node:sqlite";
import { answerPrefix, answersQuestion, isAskUserCard, questionOf } from "../shared/open-question.ts";
import { ASK_BATCH, ASK_KEYS, askLink, askQuestion, askState, askWords, messageDatabase, rowToMessage, stretchesUp, typedRow, unfilledRows } from "./message-db.ts";
import type { Message } from "./store.ts";

type Found = { place: number; message: Message };
const { card, older, open } = ASK_KEYS;
// REPLACE leaves a moved row's old entry behind: each reader checks the row it gets
const noted = (key: string, index = "sqlite_autoindex_ask_rows_1") => `SELECT m.rowid AS place, m.json FROM ask_rows a INDEXED BY ${index} CROSS JOIN messages m ON m.rowid = a.position AND m.thread_id = a.thread_id WHERE a.thread_id = ? AND ${key}`;
const waiting = (key: number) => noted(`a.key = ${key} AND ${key} = ${askState("m.")}`);
const isCard = ({ message }: Found) => isAskUserCard(message);

/** Which of these chats hold a card nothing marks closed, or undefined while older rows are still being noted. */
export function maybeAsking(threadIds: Iterable<string>): string[] | undefined {
  const db = messageDatabase();
  if (unfilledRows(db, "ask_rows")) return undefined;
  return db.prepare(`SELECT value AS id FROM json_each(?) WHERE EXISTS (SELECT 1 FROM ask_rows WHERE thread_id = value AND key IN (${older}, ${open}))`)
    .all(JSON.stringify([...threadIds])).map((row) => String(row.id));
}

/** A null leaf reads a hosted room in insertion order, including replies on other branches. */
export function openAskCards(threadId: string, leaf: string | null): Message[] | undefined {
  const db = messageDatabase();
  if (leaf !== null && db.prepare("SELECT 1 FROM jumps_unread WHERE thread_id = ?1 UNION ALL SELECT 1 FROM worker_steps_unfilled WHERE thread_id = ?1").get(threadId)) return undefined;
  const found = (row: Record<string, unknown>): Found => ({ place: Number(row.place), message: rowToMessage({ json: String(row.json) }) });
  const maybe = db.prepare(waiting(open)).all(threadId).map(found);
  const olders = db.prepare(`${waiting(older)} AND a.position < ? ORDER BY a.position DESC LIMIT 1`);
  const olderBefore = (place: number) => {
    const row = olders.get(threadId, place);
    return row && found(row);
  };
  let passing = olderBefore(Number.MAX_SAFE_INTEGER);
  if (passing) maybe.push(passing);
  if (!maybe.length) return [];

  let from = Math.min(...maybe.map(({ place }) => place));
  let path: Array<{ top: number; bottom: number }>;
  // a synced row can be stored before its parent, so the path may come back up
  let rising: boolean;
  const readPath = () => {
    path = leaf === null ? [{ bottom: 0, top: Number.MAX_SAFE_INTEGER }] : [...stretchesUp(threadId, leaf, from)];
    rising = path.every(({ top }, i) => !i || top < path[i - 1]!.bottom);
  };
  readPath();
  const stretchOf = (place: number) => path.findIndex(({ top, bottom }) => bottom <= place && place <= top);
  const onPath = ({ place }: Found) => {
    if (from && stretchOf(place) < 0 && (place < from || db.prepare("SELECT 1 FROM worker_step_rows WHERE thread_id = ? AND position < ? AND parent_position >= ? LIMIT 1").get(threadId, from, from))) {
      from = 0;
      readPath();
    }
    return stretchOf(place) >= 0;
  };
  const before = (a: number, b: number) => a !== Infinity && (b === Infinity || stretchOf(a) > stretchOf(b) || (stretchOf(a) === stretchOf(b) && a < b));
  // a card that does not stay open closes at the next one, so only the path's last can wait
  while (passing && !(isCard(passing) && onPath(passing) && rising!)) if ((passing = olderBefore(passing.place))) maybe.push(passing);

  // typed lines not noted yet: a batch is noted once it is full
  const tail = db.prepare(`SELECT m.rowid AS place, m.json FROM messages m NOT INDEXED WHERE m.rowid > (SELECT MAX(rowid) FROM messages) / ${ASK_BATCH} * ${ASK_BATCH} AND m.thread_id = ? AND ${typedRow("m.")} ORDER BY m.rowid`).all(threadId).map(found);
  const seek = (key: string, index?: string) => db.prepare(`${noted(key, index)} AND a.position > ? AND a.position < ? ORDER BY a.position LIMIT 1`);
  const cards = seek(`a.key = ${card}`);
  const asked = seek(`a.key = ${askQuestion("?")}`);
  const linked = seek(`a.key = ${askLink("?")}`);
  const quotes = seek(`a.key >= ${askWords("?")} AND a.key < ${askWords("?")} || char(1114111)`);
  const worded = seek(`a.key = ${askWords("?")}`);
  const typed = seek("typeof(a.key) = 'text' AND substr(a.key, 1, 1) <> ' '", "ask_rows_place");
  /** The first row after `after` and before `until` on the path that `fits`. */
  const next = (after: number, until: number, rows: StatementSync, keys: readonly string[], fits: (row: Found) => boolean): Found | undefined => {
    let low = after;
    for (let i = stretchOf(after); i >= 0;) {
      const high = rising ? Math.min(until, Number.MAX_SAFE_INTEGER) : path[i]!.top + 1;
      const row = rows.get(threadId, ...keys, low, high);
      const late = row && !(tail[0] && tail[0].place < Number(row.place)) ? undefined : tail.find((line) => line.place > low && line.place < high && fits(line));
      const hit = row && (!late || Number(row.place) < late.place) ? found(row) : late;
      if (hit && hit.place <= path[i]!.top) {
        if (hit === late || fits(hit)) return before(hit.place, until) ? hit : undefined;
        low = hit.place;
        continue;
      }
      if (!hit && rising) return undefined;
      do i--; while (hit && i >= 0 && path[i]!.top < hit.place);
      if (i >= 0) low = Math.max(path[i]!.bottom, rising ? hit!.place : 0) - 1;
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
  return maybe.filter((row) => isCard(row) && onPath(row)).sort((a, b) => (before(a.place, b.place) ? 1 : -1)).filter((asking) => {
    if ((closed.get(asking.place) ?? closing(asking, true)) !== Infinity) return false;
    held.push(asking.place);
    return true;
  }).reverse().map(({ message }) => message);
}
