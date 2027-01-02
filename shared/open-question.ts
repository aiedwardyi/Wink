// What still waits on the person, read from the transcript alone. The UI and
// the server's Quick answers gate share it so a closed card reads closed in both.
import { isVoiceLine, type CallTag } from "./live-call.ts";
import type { RoutineRequestCardData } from "./routine-request.ts";
import { parentPlaces } from "./parent-places.ts";
import { isLinked, pathPlaces, pathRows, rowKind } from "./path-rows.ts";
import { unwrapPastes } from "./room-routing.ts";

interface Row {
  id?: string;
  turnLineId?: string;
  parentId?: string | null;
  role: string;
  kind: string;
  text?: string;
  from?: { botId?: string };
  author?: { kind: string };
  call?: CallTag;
  answersCard?: string;
  joinedAsk?: string;
  guest?: boolean;
  stopped?: boolean;
  steered?: boolean;
  queueId?: string;
  card?: { subtitle?: string; options?: string[]; askUser?: true; staysOpen?: true; requestId?: string; answered?: string; answeredBy?: string; dismissed?: boolean };
}

export type AskState<T extends Row = Row> =
  | { state: "waiting" }
  | { state: "answered"; reply: string; by?: T }
  | { state: "dismissed" }
  | { state: "superseded" }
  | { state: "askedAgain" };

const QUOTE_CHARS = 120;
/** What a card the bot closed with ask_user close:true reads as answered with. */
export const ANSWERED_IN_CHAT = "Answered in chat";

/** A non-blocking ask_user card (never the first-run quiz, never a live ask). */
export function isAskUserCard(message: Row): boolean {
  return message.kind === "options" && Boolean(message.card?.askUser) && !message.card?.requestId;
}

rowKind(isAskUserCard);

/** A row a webhook or GitHub start saved: a user row with words from outside, never the owner's own typing. */
export function webhookWork(row: object): boolean {
  return "webhook" in row && row.webhook === true;
}

/** A line the person took back before it was read: it stands in the chat, but nothing may count it as said. A stopped line still counts. */
export function takenBack(row: object): boolean {
  return "takenBack" in row && row.takenBack === true;
}

/** The person's own words to a guest, with no bot tagged: they answer no question and ask for nothing. */
export function toVisitor(row: object): boolean {
  return "toVisitor" in row && row.toVisitor === true;
}

/** Only what the person sent closes a question: not pane notes, peers, bots, outside events or team room people. */
export function isSentByPerson(message: Row): boolean {
  return message.role === "user" && message.kind === "text" && !webhookWork(message) && !message.from && (!message.author || message.author.kind === "host");
}

export function stoppedBeforeRead(message: Row): boolean {
  return message.role === "user" && (takenBack(message) || Boolean(message.stopped && (message.queueId || message.steered)));
}

/** A call's transcript line is not an answer: only what went to the bot is. Nor is another member's order in a joined room's task. */
export function answersQuestion(message: Row): boolean {
  return isSentByPerson(message) && !message.guest && !isVoiceLine(message) && !stoppedBeforeRead(message) && !toVisitor(message);
}

export const passesAlarm = rowKind((message: Row) => answersQuestion(message) && !message.queueId);
export const asksOrAnswers = rowKind((message: Row) => isAskUserCard(message) || answersQuestion(message));

/** A live approval or engine-native question still waiting on the person. */
export function isOpenRequest(message: Row): boolean {
  return message.kind === "options" && Boolean(message.card?.requestId) && !message.card?.answered && !message.card?.dismissed;
}

type Proposal = { id: string; card?: { routineRequest?: RoutineRequestCardData } };
export function currentAlarm(row: Proposal, rows: readonly Proposal[], routines?: readonly { id: string; updatedAt: number }[]): boolean {
  const op = row.card?.routineRequest?.operation;
  if (!op || op.action === "create") return true;
  if (routines && !routines.some(r => r.id === op.routineId && r.updatedAt === op.expectedUpdatedAt)) return false;
  const newest = rows.findLast(candidate => {
    const next = candidate.card?.routineRequest?.operation;
    return next && next.action !== "create" && next.routineId === op.routineId;
  });
  return !newest || newest.id === row.id;
}

export function answerPrefix(card: Row): string {
  const question = (card.card?.subtitle ?? "").replace(/\s+/g, " ").trim();
  return `Re: “${question.length > QUOTE_CHARS ? `${question.slice(0, QUOTE_CHARS - 1).trimEnd()}…` : question}”\n`;
}

/** A newer question the answer to `card` could be taken for; one wording asked for two people is told apart by its job. */
export const newerQuestion = (row: Row, card: Row) => isAskUserCard(row) && (row.joinedAsk === card.joinedAsk || answerPrefix(row) !== answerPrefix(card));

/** What an answer to `card` sends: a card some newer question follows names its question, so the bot knows which one it answers. */
export function answerText(messages: readonly Row[], card: Row, answer: string): string {
  const index = messages.indexOf(card);
  return index >= 0 && messages.slice(index + 1).some((row) => newerQuestion(row, card)) ? `${answerPrefix(card)}${answer}` : answer;
}

/** The answer to `card` without the question `answerText` put before it. */
export function plainAnswer(text: string, card: Row | undefined): string {
  return card && isAskUserCard(card) && text.startsWith(answerPrefix(card)) ? text.slice(answerPrefix(card).length) : text;
}

const QUOTED = /^Re: “[^\n]*”\n/;

/** What a card answer shows the person: the question it names stays in the text for the bot. */
export function shownAnswer(message: Omit<Row, "card">): string {
  const text = message.text ?? "";
  return message.answersCard ? text.replace(QUOTED, "") : text;
}

/** Every ask_user card's state. A staysOpen card waits until answered, dismissed or asked again word for word;
 * an older card closes as the person types past it or a newer card arrives. */
export const questionOf = (card: Row) => JSON.stringify([card.from?.botId ?? card.turnLineId, card.card?.subtitle?.trim(), card.joinedAsk]);

/** What the last replay of a chat's asks and answers found: its cards, and where a line answered each card no patch marks. */
type Replayed<T> = { rows: readonly T[]; cards: readonly number[]; answered: ReadonlyMap<T, number> };
export type ReplayedAsks<T extends Row> = WeakMap<T, Replayed<T>>;

const shut = (card: Row) => Boolean(card.card!.dismissed && !card.card!.answered);
// a patch that answers or dismisses a card reopens no other one
const samePlace = (was: Row, row: Row) => was === row || (isAskUserCard(was) && isAskUserCard(row) && was.id === row.id && (shut(row) || !shut(was)));

/** Every waiting card's state and `then`'s own, from `rows`, one chat's asks and answers. Rows above a card never settle it, so a replay starts at the oldest one nothing settled yet; `kept` is one map per caller. */
export function waitingAsks<T extends Row>(rows: readonly T[], kept: ReplayedAsks<T>, then?: T): Map<T, AskState<T>> {
  const first = rows[0];
  if (!first) return new Map();
  const last = kept.get(first);
  let same = 0;
  while (last && same < rows.length && same < last.rows.length && samePlace(last.rows[same]!, rows[same]!)) same++;
  const cards = last?.cards.filter((at) => at < same) ?? [];
  for (let at = same; at < rows.length; at++) if (isAskUserCard(rows[at]!)) cards.push(at);
  const answered = new Map([...last?.answered ?? []].filter(([, at]) => at < same));
  const unsettled = cards.filter((at) => !rows[at]!.card!.answered && !rows[at]!.card!.dismissed && !answered.has(rows[at]!) && (rows[at]!.card!.staysOpen || at === cards.at(-1)));
  const newer = new Set<string>();
  let from = -1;
  for (let i = cards.length - 1; i >= 0 && cards[i]! >= (unsettled[0] ?? Infinity); i--) {
    const question = questionOf(rows[cards[i]!]!);
    if (!newer.has(question) && unsettled.includes(cards[i]!)) from = cards[i]!;
    newer.add(question);
  }
  const named = from >= 0 && then?.answersCard ? cards.find((at) => rows[at]!.id === then.answersCard) : undefined;
  const states = from < 0 ? new Map<T, AskState<T>>() : askStates(rows, rows.length, then, false, undefined, Math.min(from, named ?? from));
  const by = new Map([...states].flatMap(([card, state]) => state.state === "answered" && state.by && state.by !== then ? [[state.by, card] as const] : []));
  for (let at = from; by.size && at < rows.length; at++) {
    const card = by.get(rows[at]!);
    if (card) answered.set(card, at);
  }
  kept.set(first, { rows, cards, answered });
  return states;
}

/** `end` and `then` read `messages.slice(0, end)` followed by `then` without copying a long chat's path.
 * `cut`: rows above `messages` were not loaded, so a quote naming none of these cards answers one of those.
 * `from`: only the cards from there on, each as a whole replay gives it; `saw` must hold for every row above it. */
export function askStates<T extends Row>(messages: readonly T[], end = messages.length, then?: T, cut = false, saw?: (reply: T, card: T) => boolean, from = 0): Map<T, AskState<T>> {
  const states = new Map<T, AskState<T>>();
  const asked: T[] = [];
  // a prefix ends at its first line break, so a line's own first line finds the cards it can quote
  const quotable = new Map<string, T[]>();
  const byId = new Map<string | undefined, T>();
  const open: T[] = [];
  // a new card closes at most two: the one that does not stay open, and the one that asked the same
  let passing: T | undefined;
  const staying = new Map<string, T>();
  const waits = (card: T) => states.get(card)?.state === "waiting";
  const close = (card: T, state: AskState<T>) => {
    states.set(card, state);
    open.splice(open.lastIndexOf(card), 1);
  };
  const answer = (card: T, text: string, by: T) => close(card, { state: "answered", reply: firstLine(text), by });
  let above: Set<string> | undefined;
  for (let index = from; index <= end; index++) {
    const message = index < end ? messages[index]! : then;
    if (!message) break;
    if (isAskUserCard(message)) {
      const question = questionOf(message);
      const again = staying.get(question);
      if (passing && waits(passing)) close(passing, { state: "superseded" });
      if (again && waits(again)) close(again, { state: "askedAgain" });
      asked.push(message);
      byId.set(message.id, message);
      const prefix = answerPrefix(message);
      const same = quotable.get(prefix);
      if (same) same.push(message);
      else quotable.set(prefix, [message]);
      const card = message.card!;
      if (card.dismissed && !card.answered) states.set(message, { state: "dismissed" });
      else {
        states.set(message, { state: "waiting" });
        open.push(message);
        if (card.staysOpen) staying.set(question, message);
        else passing = message;
      }
      continue;
    }
    if (!answersQuestion(message)) continue;
    const text = message.text ?? "";
    // A merge saves an empty link when this line answered no question on its own branch.
    if (message.answersCard !== undefined) {
      const card = byId.get(message.answersCard);
      if (card && waits(card)) {
        const prefix = answerPrefix(card);
        answer(card, text.startsWith(prefix) ? text.slice(prefix.length) : text, message);
      }
      continue;
    }
    const seen = (card: T) => !saw || saw(message, card);
    const quote = text.startsWith("Re: “") ? text.slice(0, text.indexOf("\n") + 1) : "";
    const quoted = quotable.get(quote)?.findLast(seen);
    if (quoted) {
      if (waits(quoted)) answer(quoted, text.slice(answerPrefix(quoted).length), message);
      continue;
    }
    if (quote && from && (above ??= new Set(messages.slice(0, from).filter(isAskUserCard).map(answerPrefix))).has(quote)) continue;
    // an answer to a card above these rows answers nothing here
    if (cut && QUOTED.test(text)) continue;
    const latest = asked.findLast(seen);
    if (latest?.card!.options?.includes(text.trim())) {
      if (waits(latest)) answer(latest, text, message);
      continue;
    }
    const top = open.findLast(seen);
    if (top && (!top.card!.staysOpen || !top.card!.options?.length)) answer(top, text, message);
  }
  // replayed as if open, an answered card keeps the lines it held, so its patch settles no other question
  for (const card of asked) {
    if (!card.card!.answered) continue;
    const reply = firstLine(card.card!.answered);
    const state = states.get(card);
    // Keep the exact linked row for clients reconciling a stale choice.
    if (state?.state === "answered" && state.by?.answersCard && state.reply === reply) continue;
    states.set(card, { state: "answered", reply });
  }
  return states;
}

/** The rows that can ask or answer on the way up from each tip, oldest first. */
function* branches<T extends Row>(messages: readonly T[]) {
  // here a row without a parent follows the one before it
  const above = parentPlaces(messages).map((parent, at) => messages[at]!.parentId === undefined ? at - 1 : parent);
  const parents = new Uint8Array(messages.length);
  for (const at of above) if (at >= 0) parents[at] = 1;
  // the nearest row at or above each one that can ask or answer: -1 none, -2 not looked up, -3 being looked up
  const nearest = new Int32Array(messages.length).fill(-2);
  const find = (from: number) => {
    const passed: number[] = [];
    let at = from;
    for (; at >= 0 && nearest[at] === -2; at = above[at]!) {
      nearest[at] = asksOrAnswers(messages[at]!) ? at : -3;
      if (nearest[at] === at) break;
      passed.push(at);
    }
    const found = at < 0 ? -1 : Math.max(-1, nearest[at]!);
    for (const row of passed) nearest[row] = found;
    return found;
  };
  for (let tip = 0; tip < messages.length; tip++) {
    if (parents[tip]) continue;
    const path = new Set<number>();
    for (let at = find(tip); at >= 0 && !path.has(at); at = above[at]! < 0 ? -1 : find(above[at]!)) path.add(at);
    yield [...path].reverse();
  }
}

/** Replay each branch on its own. A linked answer can land anywhere in the thread. */
function threadAskStates<T extends Row>(messages: readonly T[], cut = false, links = messages): Map<T, AskState<T>> {
  if (!messages.some(isAskUserCard)) return new Map();
  const branched = messages.some((row, i) => i > 0 && row.parentId !== undefined && row.parentId !== messages[i - 1]!.id);
  const states = branched ? new Map<T, AskState<T>>() : askStates(messages, messages.length, undefined, cut);
  if (branched) {
    const order = new Map<T, number>();
    for (const path of branches(messages)) {
      const rows = path.map((at) => {
        order.set(messages[at]!, at);
        return messages[at]!;
      });
      const saw = (reply: T, card: T) => order.get(card)! < order.get(reply)!;
      for (const [card, state] of askStates(rows, rows.length, undefined, cut, saw)) {
        const prior = states.get(card);
        if (!prior || prior.state === "waiting" || state.state === "answered") states.set(card, state);
      }
    }
  }
  return linkAnswers(states, links);
}

function linkAnswers<T extends Row>(states: Map<T, AskState<T>>, links: readonly T[]) {
  const linked = new Map<string, T>();
  for (const row of links) {
    if (row.answersCard && answersQuestion(row) && !linked.has(row.answersCard)) linked.set(row.answersCard, row);
  }
  if (linked.size) for (const card of states.keys()) {
    const by = card.id && linked.get(card.id);
    if (!by || card.card?.dismissed) continue;
    const reply = firstLine(shownAnswer(by));
    if (!card.card?.answered || firstLine(card.card.answered) === reply) states.set(card, { state: "answered", reply, by });
  }
  return states;
}

const namesRow = rowKind((row: Row) => Boolean(row.answersCard || row.card?.answeredBy));
const replay = <T extends Row>(rows: readonly T[], cut: boolean) => linkAnswers(askStates(rows, rows.length, undefined, cut), rows);

/** The states from one card of the path on, as a whole replay gives them; undefined when a branch or another arrival order takes one. */
function statesFrom<T extends Row>(messages: readonly T[], path: readonly T[], targetId: string) {
  const named = pathRows(path, namesRow);
  if (!isLinked(path) || path[0]!.parentId === undefined && path[0] !== messages[0] || pathPlaces(messages, namesRow).length !== named.length) return undefined;
  const rows = pathRows(path, asksOrAnswers);
  const from = rows.findLastIndex((row) => row.id === targetId);
  if (from < 0) return undefined;
  const places = pathPlaces(messages, asksOrAnswers);
  let onPath: Set<T> | undefined;
  for (let at = rows.length - 1, place = places.length - 1; at >= from; place--) {
    const row = messages[places[place]!];
    if (row === rows[at]) at--;
    else if (!row || (onPath ??= new Set(rows)).has(row)) return undefined;
  }
  for (let at = from; at < rows.length; at++) {
    const card = rows[at]!.card;
    if (card?.answered && card.answeredBy && !rows.findLast((row) => row.id === card.answeredBy)) return undefined;
  }
  return linkAnswers(askStates(rows, rows.length, undefined, false, undefined, from), named);
}

export function selectedAskStates<T extends Row>(messages: readonly T[], path?: readonly T[], cut = false, targetId?: string) {
  const discarded = new Map<string, T[]>();
  const near = path?.length && targetId && !cut ? statesFrom(messages, path, targetId) : undefined;
  if (near) return { states: near, discarded };
  if (!path?.length || !pathPlaces(messages, isAskUserCard).length) return { states: threadAskStates(messages, cut), discarded };
  const linked = isLinked(path);
  if (path.length === messages.length) {
    // one unbranched line: the rows that ask or answer are all a replay reads
    const straight = linked && path.every((row, at) => row === messages[at]);
    return { states: straight ? replay(pathRows(path, asksOrAnswers), cut) : threadAskStates(messages, cut), discarded };
  }
  // A long chat holds hundreds of thousands of rows that neither ask, answer nor are named by one that does.
  const order = new Map(pathPlaces(messages, asksOrAnswers).map(at => [messages[at]!, at]));
  let active = new Set(pathRows(path, asksOrAnswers));
  const named = new Set<string | undefined>([targetId]);
  for (const row of pathRows(messages, namesRow)) {
    if (row.answersCard) named.add(row.answersCard);
    if (row.card?.answeredBy) named.add(row.card.answeredBy);
  }
  for (const row of order.keys()) named.delete(row.id);
  named.delete(undefined);
  if (named.size) {
    order.clear();
    messages.forEach((row, at) => {
      if (asksOrAnswers(row) || (row.id && named.has(row.id))) order.set(row, at);
    });
    active = new Set(path.filter(row => order.has(row)));
  }
  const kept = [...order.keys()];
  const byId = new Map(kept.map(row => [row.id, row]));
  let places: Int32Array | undefined;
  const above = (at: number) => {
    const { parentId } = messages[at]!;
    if (!parentId) return -1;
    return messages[at - 1]?.id === parentId ? at - 1 : (places ??= parentPlaces(messages))[at]!;
  };
  const siblings: T[] = [];
  for (const row of kept) {
    if (!row.answersCard || active.has(row) || !answersQuestion(row)) continue;
    const asked = byId.get(row.answersCard);
    if (!asked || !active.has(asked)) continue;
    // An explicit link from a sibling still answers a side question.
    const seen = new Set<number>();
    let at = above(order.get(row)!);
    while (at >= 0 && messages[at] !== asked && !seen.has(at)) {
      seen.add(at);
      at = above(at);
    }
    if (messages[at] !== asked) siblings.push(row);
    else {
      const replies = discarded.get(row.answersCard) ?? [];
      replies.push(row);
      discarded.set(row.answersCard, replies);
    }
  }
  // Keep arrival order so a parent inserted by sync cannot claim an earlier typed reply.
  const onPath = linked ? undefined : new Set(path);
  const rows = (onPath ? messages.filter(row => onPath.has(row)) : [...active]).map(row => {
    const card = row.card;
    if (!card?.answered || !row.id) return row;
    const source = card.answeredBy && byId.get(card.answeredBy);
    const inactive = card.answeredBy ? source && !active.has(source)
      : discarded.get(row.id)?.some(reply => firstLine(shownAnswer(reply)) === firstLine(card.answered!));
    if (!inactive) return row;
    const open = { ...row, card: { ...card, answered: undefined, answeredBy: undefined } };
    order.set(open, order.get(row)!);
    return open;
  });
  const arrived = linked ? rows.toSorted((a, b) => order.get(a)! - order.get(b)!) : rows;
  const links = siblings.length ? [...arrived, ...siblings] : arrived;
  const states = linked
    ? linkAnswers(askStates(rows, rows.length, undefined, cut, (reply, card) => order.get(card)! < order.get(reply)!), links)
    : threadAskStates(rows, cut, links);
  // A single active card already includes sibling answers and discarded edits.
  // Only off-path cards need the replay from every branch tip below.
  const target = targetId && byId.get(targetId);
  if (target && active.has(target)) return { states, discarded };
  if (kept.some(row => !active.has(row) && isAskUserCard(row))) {
    const shown = onPath ?? new Set(path);
    // Edit and Retry replace a user line with a sibling. Retire its free-text
    // prompt on the new version without treating the edit as an answer.
    const revisions = new Map(path.filter(answersQuestion).map(row => [row.parentId, row]));
    for (const [card, state] of threadAskStates(messages, cut)) {
      if (active.has(card)) continue;
      states.set(card, state);
      if (state.state !== "waiting" || card.card?.options?.length) continue;
      const seen = new Set<number>();
      for (let at = order.get(card)!; at >= 0 && !shown.has(messages[at]!) && !seen.has(at); at = above(at)) {
        seen.add(at);
        const row = messages[at]!;
        const edit = revisions.get(row.parentId);
        if (edit && answersQuestion(row) && messages.indexOf(edit) > messages.indexOf(card)) {
          states.set(card, { state: "superseded" });
          break;
        }
      }
    }
  }
  return { states, discarded };
}

/** The card a new line from the person answers without naming one, if any. */
export function questionAnsweredBy<T extends Row>(messages: readonly T[], text: string): T | undefined {
  // SAFETY: askStates reads only Row's fields, and hands `then` back untouched.
  const line = { role: "user", kind: "text", text } as T;
  for (const [card, status] of askStates(messages, messages.length, line)) if (status.state === "answered" && status.by === line) return card;
}

/** The chat's newest waiting ask_user card, if any. */
export function scanQuestion<T extends Row>(messages: readonly T[]): T | null {
  let newest: T | null = null;
  for (const [card, status] of askStates(messages)) if (status.state === "waiting") newest = card;
  return newest;
}

function firstLine(answer: string): string {
  const text = unwrapPastes(answer);
  // an older PC cut its answer after the paste's opening tag
  return /^\s*<attached-(?:image|file)\s/.test(text) || /^\s*<pasted-text\s[^>]*>\s*$/.test(answer) ? ANSWERED_IN_CHAT : text.trim().split(/\r?\n/, 1)[0] ?? "";
}
