// What still waits on the person, read from the transcript alone. The UI and
// the server's Quick answers gate share it so a closed card reads closed in both.
import { isVoiceLine, type CallTag } from "./live-call.ts";

interface Row {
  id?: string;
  parentId?: string | null;
  role: string;
  kind: string;
  text?: string;
  from?: { botId?: string };
  author?: { kind: string };
  call?: CallTag;
  answersCard?: string;
  card?: { subtitle?: string; options?: string[]; askUser?: true; staysOpen?: true; requestId?: string; answered?: string; dismissed?: boolean };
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

/** Only what the person sent closes a question: not pane notes, peers, bots or team room people. */
export function isSentByPerson(message: Row): boolean {
  return message.role === "user" && message.kind === "text" && !message.from && (!message.author || message.author.kind === "host");
}

/** A call's transcript line is not an answer: only what went to the bot is. */
export function answersQuestion(message: Row): boolean {
  return isSentByPerson(message) && !isVoiceLine(message);
}

/** A live approval or engine-native question still waiting on the person. */
export function isOpenRequest(message: Row): boolean {
  return message.kind === "options" && Boolean(message.card?.requestId) && !message.card?.answered && !message.card?.dismissed;
}

export function answerPrefix(card: Row): string {
  const question = (card.card?.subtitle ?? "").replace(/\s+/g, " ").trim();
  return `Re: “${question.length > QUOTE_CHARS ? `${question.slice(0, QUOTE_CHARS - 1).trimEnd()}…` : question}”\n`;
}

/** What an answer to `card` sends: a card some newer question follows names its question, so the bot knows which one it answers. */
export function answerText(messages: readonly Row[], card: Row, answer: string): string {
  const index = messages.indexOf(card);
  return index >= 0 && messages.slice(index + 1).some(isAskUserCard) ? `${answerPrefix(card)}${answer}` : answer;
}

const QUOTED = /^Re: “[^\n]*”\n/;

/** What a card answer shows the person: the question it names stays in the text for the bot. */
export function shownAnswer(message: Row): string {
  const text = message.text ?? "";
  return message.answersCard ? text.replace(QUOTED, "") : text;
}

const sameAsker = (left: Row, right: Row) => left.from?.botId === right.from?.botId;

/** Every ask_user card's state. A staysOpen card waits until answered, dismissed or asked again word for word;
 * an older card closes as the person types past it or a newer card arrives. */
/** `end` and `then` read `messages.slice(0, end)` followed by `then` without copying a long chat's path.
 * `cut`: rows above `messages` were not loaded, so a quote naming none of these cards answers one of those. */
export function askStates<T extends Row>(messages: readonly T[], end = messages.length, then?: T, cut = false, order?: Map<T, number>): Map<T, AskState<T>> {
  const states = new Map<T, AskState<T>>();
  const asked: T[] = [];
  let open: T[] = [];
  const answer = (card: T, text: string, by: T) => {
    states.set(card, { state: "answered", reply: firstLine(text), by });
    open = open.filter((entry) => entry !== card);
  };
  for (let index = 0; index <= end; index++) {
    const message = index < end ? messages[index]! : then;
    if (!message) break;
    if (isAskUserCard(message)) {
      const subtitle = message.card!.subtitle?.trim();
      for (const older of open) {
        if (!older.card!.staysOpen) states.set(older, { state: "superseded" });
        else if (older.card!.subtitle?.trim() === subtitle && sameAsker(older, message)) states.set(older, { state: "askedAgain" });
      }
      open = open.filter((older) => states.get(older)?.state === "waiting");
      asked.push(message);
      const card = message.card!;
      if (card.dismissed && !card.answered) states.set(message, { state: "dismissed" });
      else {
        states.set(message, { state: "waiting" });
        open.push(message);
      }
      continue;
    }
    if (!answersQuestion(message)) continue;
    const text = message.text ?? "";
    if (message.answersCard) {
      const card = open.find((candidate) => candidate.id === message.answersCard);
      if (card) {
        const prefix = answerPrefix(card);
        answer(card, text.startsWith(prefix) ? text.slice(prefix.length) : text, message);
      }
      continue;
    }
    // A parent inserted by sync after this reply wasn't there when the person typed it.
    const seen = (card: T) => !order || order.get(card)! < order.get(message)!;
    const quoted = text.startsWith("Re: “") ? asked.findLast((card) => seen(card) && text.startsWith(answerPrefix(card))) : undefined;
    if (quoted) {
      if (open.includes(quoted)) answer(quoted, text.slice(answerPrefix(quoted).length), message);
      continue;
    }
    // an answer to a card above these rows answers nothing here
    if (cut && QUOTED.test(text)) continue;
    const latest = order ? asked.findLast(seen) : asked.at(-1);
    if (latest?.card!.options?.includes(text.trim())) {
      if (open.includes(latest)) answer(latest, text, message);
      continue;
    }
    const top = order ? open.findLast(seen) : open.at(-1);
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

/** Replay each branch on its own. A linked answer can land anywhere in the thread. */
export function threadAskStates<T extends Row>(messages: readonly T[], cut = false): Map<T, AskState<T>> {
  if (!messages.some(isAskUserCard)) return new Map();
  const branched = messages.some((row, i) => i > 0 && row.parentId !== undefined && row.parentId !== messages[i - 1]!.id);
  const states = branched ? new Map<T, AskState<T>>() : askStates(messages, messages.length, undefined, cut);
  if (branched) {
    const order = new Map(messages.map((row, i) => [row, i]));
    const byId = new Map(messages.map((row) => [row.id, row]));
    const parent = new Map<T, T>();
    const tips = new Set(messages);
    for (const [row, i] of order) {
      const previous = row.parentId === undefined ? messages[i - 1] : row.parentId && byId.get(row.parentId);
      if (previous) {
        parent.set(row, previous);
        tips.delete(previous);
      }
    }
    for (const tip of tips) {
      const path = new Set<T>();
      for (let row: T | undefined = tip; row && !path.has(row); row = parent.get(row)) path.add(row);
      for (const [card, state] of askStates([...path].reverse(), path.size, undefined, cut, order)) {
        const prior = states.get(card);
        if (!prior || prior.state === "waiting" || state.state === "answered") states.set(card, state);
      }
    }
  }
  const linked = new Map<string, T>();
  for (const row of messages) {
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

/** The chat's newest waiting ask_user card, if any. */
export function scanQuestion<T extends Row>(messages: readonly T[]): T | null {
  let newest: T | null = null;
  for (const [card, status] of askStates(messages)) if (status.state === "waiting") newest = card;
  return newest;
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0] ?? "";
}
