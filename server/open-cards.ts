// A chat's question cards still open, as askStates reads its shown path, from the few rows that can change the answer.
import { answerPrefix, answersQuestion, askStates, isAskUserCard } from "../shared/open-question.ts";
import { ASK_BATCH, ASK_KEYS, askKey, askRow, askWords, messageDatabase, rowToMessage, stretchesUp, typedRow, unfilledRows } from "./message-db.ts";
import type { Message } from "./store.ts";

type Found = { place: number; key: string | number; message: Message };
const { marked, older, open, linked } = ASK_KEYS;
const FOUND = `SELECT m.rowid AS place, ${askKey("m.")} AS key, m.json`;
const NOTED = `CROSS JOIN messages m ON m.rowid = a.position AND m.thread_id = a.thread_id WHERE a.thread_id = ? AND ${askRow("m.")} AND a.key = ${askKey("m.")}`;

/** Which of these chats hold a card nothing marks closed, or undefined while older rows are still being noted. */
export function maybeAsking(threadIds: Iterable<string>): string[] | undefined {
  const db = messageDatabase();
  if (unfilledRows(db, "ask_rows")) return undefined;
  return db.prepare(`SELECT value AS id FROM json_each(?) WHERE EXISTS (SELECT 1 FROM ask_rows WHERE thread_id = value AND key IN (${older}, ${open}))`)
    .all(JSON.stringify([...threadIds])).map((row) => String(row.id));
}

/** The chat's open cards on the path up from `leaf`, oldest first, or undefined while its jumps are still being read. `whole` starts at its first card. */
export function openAskCards(threadId: string, leaf: string, whole = false): Message[] | undefined {
  const db = messageDatabase();
  const asks = `FROM ask_rows a ${NOTED} AND a.key`;
  const places = (keys: readonly number[], after = 0) =>
    db.prepare(`SELECT a.position AS place ${asks} IN (${keys.join()}) AND a.position > ?`).all(threadId, after).map((row) => Number(row.place));
  if (db.prepare("SELECT 1 FROM jumps_unread WHERE thread_id = ?1 UNION ALL SELECT 1 FROM worker_steps_unfilled WHERE thread_id = ?1").get(threadId)) return undefined;

  // a card that does not stay open closes at the next one, so only one past the newest other card can wait
  const newest = Math.max(...[marked, open].map((key) => Number(db.prepare(`SELECT a.position AS place ${asks} = ${key} ORDER BY a.position DESC LIMIT 1`).get(threadId)?.place ?? 0)));
  const above = [...stretchesUp(threadId, leaf, newest)];
  const at = above.findIndex(({ top, bottom }) => bottom <= newest && newest <= top);
  const cards = whole ? places([marked, older, open]) : [...places([open]), ...places([older], at < 0 ? 0 : Math.min(newest, ...above.slice(0, at).map(({ bottom }) => bottom)))];
  if (!cards.length) return [];

  const from = Math.min(...cards);
  let path = [...stretchesUp(threadId, leaf, from)];
  const stretchOf = (place: number) => path.findIndex(({ top, bottom }) => bottom <= place && place <= top);
  // a synced row can be stored before its parent, so the path may come back up from below the first card
  if (cards.some((place) => stretchOf(place) < 0) && db.prepare("SELECT 1 FROM worker_step_rows WHERE thread_id = ? AND position < ? AND parent_position >= ? LIMIT 1").get(threadId, from, from)) {
    path = [...stretchesUp(threadId, leaf, 0)];
  }
  const inOrder = (a: number, b: number) => stretchOf(b) - stretchOf(a) || a - b;
  const first = cards.filter((place) => stretchOf(place) >= 0).sort(inOrder)[0];
  if (first === undefined) return [];
  path = path.slice(0, stretchOf(first) + 1);
  path[path.length - 1]!.bottom = first;

  const found = (rows: Array<Record<string, unknown>>): Found[] => rows.map((row) => ({ place: Number(row.place), key: row.key as Found["key"], message: rowToMessage({ json: String(row.json) }) }));
  // typed lines not noted yet: a batch is noted once it is full
  const tail = found(db.prepare(`${FOUND} FROM messages m NOT INDEXED WHERE m.rowid > (SELECT MAX(rowid) FROM messages) / ${ASK_BATCH} * ${ASK_BATCH} AND m.thread_id = ? AND ${typedRow("m.")} ORDER BY m.rowid`).all(threadId));
  const low = Math.min(...path.map(({ bottom }) => bottom));
  const noted = found(db.prepare(`${FOUND} ${asks} IN (${marked}, ${older}, ${open}, ${linked}) AND a.position >= ?`).all(threadId, low));
  const events = [...noted, ...tail.filter((row) => row.key === linked && !noted.some(({ place }) => place === row.place))]
    .filter(({ place }) => stretchOf(place) >= 0).sort((a, b) => inOrder(a.place, b.place));
  // a quote of none of these cards may answer an earlier one
  if (!whole && events.some(({ message }, i) => message.answersCard === undefined && answersQuestion(message) && !events.slice(0, i).some((card) => isAskUserCard(card.message) && message.text!.startsWith(answerPrefix(card.message))))) {
    return openAskCards(threadId, leaf, true);
  }

  const typed = db.prepare(`${FOUND} FROM ask_rows a INDEXED BY ask_rows_place ${NOTED} AND ${typedRow("m.")} AND a.position > ? AND a.position <= ? ORDER BY a.position LIMIT 1`);
  const chosen = db.prepare(`${FOUND} ${asks} = ${askWords("?")} AND a.position > ? AND a.position <= ? ORDER BY a.position LIMIT 1`);
  const nextLine = (after: number, until: number | undefined, choices?: readonly string[]): Found | undefined => {
    const last = until === undefined ? 0 : stretchOf(until);
    for (let i = stretchOf(after); i >= last; i--) {
      const low = i === stretchOf(after) ? after : path[i]!.bottom - 1;
      const high = until !== undefined && i === last ? until - 1 : path[i]!.top;
      // one seek a choice: a list of them would walk every line in between
      const rows = choices ? choices.map((choice) => chosen.get(threadId, choice, low, high)) : [typed.get(threadId, low, high)];
      const late = tail.find(({ place, message }) => place > low && place <= high && (!choices || choices.includes(message.text!.trim())));
      const next = [...found(rows.filter((row) => row !== undefined)), ...(late ? [late] : [])].sort((a, b) => a.place - b.place)[0];
      if (next) return next;
    }
    return undefined;
  };

  // askStates replays a marked card as if open: it takes the lines it held
  const replayed = new Map<Message, Message>();
  const rows: Message[] = [];
  const waiting = () => [...askStates(rows)].flatMap(([card, { state }]) => (state === "waiting" ? [card] : []));
  events.forEach(({ place, message }, i) => {
    const row = message.card?.answered ? { ...message, card: { ...message.card, answered: undefined, dismissed: undefined } } : message;
    replayed.set(row, message);
    rows.push(row);
    // every line left out here changes no card
    for (let last: number | undefined = place; last !== undefined;) {
      const top = waiting().at(-1);
      if (!top) return;
      const choices = top.card!.staysOpen && top.card!.options?.length ? top.card!.options : undefined;
      if (choices && top !== rows.findLast(isAskUserCard)) return;
      const line = nextLine(last, events[i + 1]?.place, choices);
      if (line) rows.push(line.message);
      last = line?.place;
    }
  });
  return waiting().map((card) => replayed.get(card)!).filter((card) => !card.card!.answered);
}
