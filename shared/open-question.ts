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
  card?: { subtitle?: string; options?: string[]; askUser?: true; staysOpen?: true; requestId?: string; answered?: string; dismissed?: boolean };
}

export type AskState =
  | { state: "waiting" }
  | { state: "answered"; reply: string; by?: Row }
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
export function askStates<T extends Row>(messages: readonly T[], end = messages.length, then?: T, cut = false): Map<T, AskState> {
  const scan = new AskScan<T>(cut);
  for (let index = 0; index <= end; index++) {
    const message = index < end ? messages[index] : then;
    if (!message) break;
    scan.append(message);
  }
  return scan.states();
}

/** The same replay kept between writes to the active transcript. */
export class AskScan<T extends Row> {
  private status = new Map<T, AskState>();
  private known = new Set<string | undefined>();
  private quoted = new Map<string, T>();
  private latest?: T;
  private open: T[] = [];
  private cut: boolean;

  constructor(cut = false) { this.cut = cut; }

  private answer(card: T, text: string, by: T) {
    this.status.set(card, { state: "answered", reply: firstLine(text), by });
    this.open = this.open.filter((entry) => entry !== card);
  }

  append(message: T): void {
    if (isAskUserCard(message)) {
      const subtitle = message.card!.subtitle?.trim();
      for (const older of this.open) {
        if (!older.card!.staysOpen) this.status.set(older, { state: "superseded" });
        else if (older.card!.subtitle?.trim() === subtitle && sameAsker(older, message)) this.status.set(older, { state: "askedAgain" });
      }
      this.open = this.open.filter((older) => this.status.get(older)?.state === "waiting");
      this.latest = message;
      this.known.add(message.id);
      this.quoted.set(answerPrefix(message), message);
      const card = message.card!;
      if (card.dismissed && !card.answered) this.status.set(message, { state: "dismissed" });
      else {
        this.status.set(message, { state: "waiting" });
        this.open.push(message);
      }
      return;
    }
    if (!this.latest || !answersQuestion(message)) return;
    const text = message.text ?? "";
    const prefix = text.startsWith("Re: “") ? QUOTED.exec(text)?.[0] : undefined;
    const quoted = prefix ? this.quoted.get(prefix) : undefined;
    if (quoted) {
      if (this.open.includes(quoted)) this.answer(quoted, text.slice(prefix!.length), message);
      return;
    }
    // an answer to a card above these rows answers nothing here
    if (message.answersCard ? !this.known.has(message.answersCard) : this.cut && prefix) return;
    // a tapped choice can arrive before its answered patch
    if (this.latest.card!.options?.includes(text.trim())) {
      if (this.open.includes(this.latest)) this.answer(this.latest, text, message);
      return;
    }
    const top = this.open.at(-1);
    if (top && (!top.card!.staysOpen || !top.card!.options?.length)) this.answer(top, text, message);
  }

  waiting(): T[] {
    return this.open.filter((card) => !card.card!.answered);
  }

  latestId(): string | undefined {
    return this.latest?.id;
  }

  fork(): AskScan<T> {
    const branch = new AskScan<T>(this.cut);
    branch.status = new Map(this.status);
    branch.known = new Set(this.known);
    branch.quoted = new Map(this.quoted);
    branch.latest = this.latest;
    branch.open = [...this.open];
    return branch;
  }

  states(): Map<T, AskState> {
    const result = new Map(this.status);
    // Replayed as if open, an answered card keeps the lines it held.
    for (const card of result.keys()) if (card.card!.answered) result.set(card, { state: "answered", reply: firstLine(card.card!.answered) });
    return result;
  }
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
