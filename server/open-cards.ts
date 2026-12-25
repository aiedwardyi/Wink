// A chat's question cards still open, as askStates reads its shown path, from the few rows that can change the answer.
import { answerPrefix, answersQuestion, askStates, isAskUserCard } from "../shared/open-question.ts";
import { ASK_KEYS, askKey, askRow, askWords, messageDatabase, missingIndexes, rowToMessage, stretchesUp, typedRow } from "./message-db.ts";
import type { Message } from "./store.ts";

type Found = { place: number; message: Message };
const { marked, older, open, linked } = ASK_KEYS;

/** Whether openAskCards can answer at all: its indexes are built after the first paint. */
export function askCardsIndexed(): boolean {
  return !missingIndexes(messageDatabase()).some(({ name }) => name === "messages_ask" || name === "messages_typed");
}

/** The chat's open cards on the path up from `leaf`, oldest first, or undefined while its jumps are still being read. `whole` starts at its first card. */
export function openAskCards(threadId: string, leaf: string, whole = false): Message[] | undefined {
  const db = messageDatabase();
  const asks = `FROM messages INDEXED BY messages_ask WHERE thread_id = ? AND ${askRow} AND ${askKey}`;
  const places = (keys: readonly number[], after = 0) =>
    db.prepare(`SELECT rowid AS place ${asks} IN (${keys.join()}) AND rowid > ?`).all(threadId, after).map((row) => Number(row.place));
  if (!db.prepare(`SELECT 1 ${asks} IN (${older}, ${open}) LIMIT 1`).get(threadId)) return [];
  if (db.prepare("SELECT 1 FROM jumps_unread WHERE thread_id = ?1 UNION ALL SELECT 1 FROM worker_steps_unfilled WHERE thread_id = ?1").get(threadId)) return undefined;

  // a card that does not stay open closes at the next one, so only one past the newest other card can wait
  const newest = Number(db.prepare(`SELECT MAX(rowid) AS place ${asks} IN (${marked}, ${open})`).get(threadId)!.place);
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

  const found = (rows: Array<Record<string, unknown>>): Found[] => rows.map((row) => ({ place: Number(row.place), message: rowToMessage({ json: String(row.json) }) }));
  const events = found(db.prepare(`SELECT rowid AS place, json ${asks} IN (${marked}, ${older}, ${open}, ${linked}) AND rowid >= ?`).all(threadId, Math.min(...path.map(({ bottom }) => bottom))))
    .filter(({ place }) => stretchOf(place) >= 0).sort((a, b) => inOrder(a.place, b.place));
  // a quote of none of these cards may answer an earlier one
  if (!whole && events.some(({ message }, i) => message.answersCard === undefined && answersQuestion(message) && !events.slice(0, i).some((card) => isAskUserCard(card.message) && message.text!.startsWith(answerPrefix(card.message))))) {
    return openAskCards(threadId, leaf, true);
  }

  const typed = db.prepare(`SELECT rowid AS place, json FROM messages INDEXED BY messages_typed WHERE thread_id = ? AND ${typedRow} AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 1`);
  const chosen = db.prepare(`SELECT rowid AS place, json ${asks} IN (SELECT ${askWords("value")} FROM json_each(?)) AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 1`);
  const nextLine = (after: number, until: number | undefined, choices?: readonly string[]): Found | undefined => {
    const last = until === undefined ? 0 : stretchOf(until);
    for (let i = stretchOf(after); i >= last; i--) {
      const low = i === stretchOf(after) ? after : path[i]!.bottom - 1;
      const high = until !== undefined && i === last ? until - 1 : path[i]!.top;
      const row = choices ? chosen.get(threadId, JSON.stringify(choices), low, high) : typed.get(threadId, low, high);
      if (row) return found([row])[0];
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
