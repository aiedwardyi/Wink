// What still waits on the person, read from the transcript alone. The UI and
// the server's Quick answers gate share it so a closed card reads closed in both.
import { isVoiceLine, type CallTag } from "./live-call.ts";

interface Row {
  id?: string;
  role: string;
  kind: string;
  text?: string;
  from?: { botId?: string };
  author?: { kind: string };
  call?: CallTag;
  answersCard?: string;
  card?: { subtitle?: string; options?: string[]; askUser?: true; staysOpen?: true; requestId?: string; answered?: string; dismissed?: boolean; replaces?: string; withdrawn?: string };
}

export type AskState =
  | { state: "waiting" }
  | { state: "answered"; reply: string; by?: Row }
  | { state: "dismissed" }
  | { state: "superseded" }
  | { state: "askedAgain" }
  | { state: "replaced" }
  | { state: "withdrawn" };

/** Waiting, or retired by its asker: off the pin, yet a tap still answers it. */
export function takesAnswer(status: { state: AskState["state"] }): boolean {
  return status.state === "waiting" || status.state === "replaced" || status.state === "withdrawn";
}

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

const sameAsker = (left: Row, right: Row) => left.from?.botId === right.from?.botId;

/** Every ask_user card's state. A staysOpen card waits until answered, dismissed, withdrawn or asked again (word for word, or named by `replaces`);
 * an older card closes as the person types past it or a newer card arrives. */
/** `end` and `then` read `messages.slice(0, end)` followed by `then` without copying a long chat's path. */
export function askStates<T extends Row>(messages: readonly T[], end = messages.length, then?: T): Map<T, AskState> {
  const states = new Map<T, AskState>();
  const asked: T[] = [];
  let open: T[] = [];
  // a withdrawn card holds the lines sent while it waited, up to the row its `withdrawn` names, which may lie past `end`
  const held = new Map<T, number>();
  const holds = (card: T, from: number) => {
    for (let index = from + 1; index < messages.length; index++) {
      if (messages[index]!.id !== card.card!.withdrawn) continue;
      held.set(card, index);
      return true;
    }
    return false;
  };
  const live = (card: T) => {
    const status = states.get(card);
    return Boolean(status && takesAnswer(status));
  };
  const answer = (card: T, text: string, by: T) => {
    states.set(card, { state: "answered", reply: firstLine(text), by });
    open = open.filter((entry) => entry !== card);
  };
  for (let index = 0; index <= end; index++) {
    for (const [card, until] of held) {
      if (index <= until) continue;
      held.delete(card);
      if (states.get(card)?.state !== "waiting") continue;
      states.set(card, { state: "withdrawn" });
      open = open.filter((entry) => entry !== card);
    }
    const message = index < end ? messages[index]! : then;
    if (!message) break;
    if (isAskUserCard(message)) {
      const subtitle = message.card!.subtitle?.trim();
      const replaces = message.card!.replaces;
      for (const older of open) {
        if (!older.card!.staysOpen) states.set(older, { state: "superseded" });
        else if (!sameAsker(older, message)) continue;
        else if (older.card!.subtitle?.trim() === subtitle) states.set(older, { state: "askedAgain" });
        else if (replaces && older.card!.subtitle?.trim() === replaces) states.set(older, { state: "replaced" });
      }
      open = open.filter((older) => states.get(older)?.state === "waiting");
      asked.push(message);
      const card = message.card!;
      if (card.dismissed && !card.answered) states.set(message, { state: "dismissed" });
      else if (card.withdrawn && !holds(message, index)) states.set(message, { state: "withdrawn" });
      else {
        states.set(message, { state: "waiting" });
        open.push(message);
      }
      continue;
    }
    if (!answersQuestion(message)) continue;
    const text = message.text ?? "";
    const quoted = text.startsWith("Re: “") ? asked.findLast((card) => text.startsWith(answerPrefix(card))) : undefined;
    if (quoted) {
      if (live(quoted)) answer(quoted, text.slice(answerPrefix(quoted).length), message);
      continue;
    }
    // a tapped choice can arrive before its answered patch; a typed one answers only a waiting card
    const latest = asked.at(-1);
    if (latest?.card!.options?.includes(text.trim())) {
      const tapped = message.answersCard !== undefined && message.answersCard === latest.id;
      if (tapped ? live(latest) : states.get(latest)?.state === "waiting") answer(latest, text, message);
      continue;
    }
    const top = open.at(-1);
    if (top && (!top.card!.staysOpen || !top.card!.options?.length)) answer(top, text, message);
  }
  // replayed as if open, an answered card keeps the lines it held, so its patch settles no other question
  for (const card of asked) if (card.card!.answered) states.set(card, { state: "answered", reply: firstLine(card.card!.answered) });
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
