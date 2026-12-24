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

/** A row a webhook or GitHub start saved: a user row with words from outside, never the owner's own typing. */
export function webhookWork(row: object): boolean {
  return "webhook" in row && row.webhook === true;
}

/** Only what the person sent closes a question: not pane notes, peers, bots, outside events or team room people. */
export function isSentByPerson(message: Row): boolean {
  return message.role === "user" && message.kind === "text" && !webhookWork(message) && !message.from && (!message.author || message.author.kind === "host");
}

export function stoppedBeforeRead(message: Row): boolean {
  return message.role === "user" && Boolean(message.stopped && (message.queueId || message.steered));
}

/** A call's transcript line is not an answer: only what went to the bot is. */
export function answersQuestion(message: Row): boolean {
  return isSentByPerson(message) && !isVoiceLine(message) && !stoppedBeforeRead(message);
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

/** The answer to `card` without the question `answerText` put before it. */
export function plainAnswer(text: string, card: Row | undefined): string {
  return card && isAskUserCard(card) && text.startsWith(answerPrefix(card)) ? text.slice(answerPrefix(card).length) : text;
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
export function askStates<T extends Row>(messages: readonly T[], end = messages.length, then?: T, cut = false, saw?: (reply: T, card: T) => boolean): Map<T, AskState<T>> {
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
    // A merge saves an empty link when this line answered no question on its own branch.
    if (message.answersCard !== undefined) {
      const card = open.find((candidate) => candidate.id === message.answersCard);
      if (card) {
        const prefix = answerPrefix(card);
        answer(card, text.startsWith(prefix) ? text.slice(prefix.length) : text, message);
      }
      continue;
    }
    const seen = (card: T) => !saw || saw(message, card);
    const quoted = text.startsWith("Re: “") ? asked.findLast((card) => seen(card) && text.startsWith(answerPrefix(card))) : undefined;
    if (quoted) {
      if (open.includes(quoted)) answer(quoted, text.slice(answerPrefix(quoted).length), message);
      continue;
    }
    // an answer to a card above these rows answers nothing here
    if (cut && QUOTED.test(text)) continue;
    const latest = asked.findLast(seen);
    if (latest?.card!.options?.includes(text.trim())) {
      if (open.includes(latest)) answer(latest, text, message);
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

/** Replay each branch on its own. A linked answer can land anywhere in the thread. */
function threadAskStates<T extends Row>(messages: readonly T[], cut = false, links = messages): Map<T, AskState<T>> {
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
      const saw = (reply: T, card: T) => order.get(card)! < order.get(reply)!;
      for (const [card, state] of askStates([...path].reverse(), path.size, undefined, cut, saw)) {
        const prior = states.get(card);
        if (!prior || prior.state === "waiting" || state.state === "answered") states.set(card, state);
      }
    }
  }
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

export function selectedAskStates<T extends Row>(messages: readonly T[], path?: readonly T[], cut = false, targetId?: string) {
  const discarded = new Map<string, T[]>();
  if (!path?.length || path.length === messages.length || !messages.some(isAskUserCard)) {
    return { states: threadAskStates(messages, cut), discarded };
  }
  const active = new Set(path);
  const byId = new Map(messages.map(row => [row.id, row]));
  const siblings: T[] = [];
  for (const row of messages) {
    if (!row.answersCard || active.has(row) || !answersQuestion(row)) continue;
    const asked = byId.get(row.answersCard);
    if (!asked || !active.has(asked)) continue;
    // An explicit link from a sibling still answers a side question.
    const seen = new Set<T>();
    let parent = row.parentId && byId.get(row.parentId);
    while (parent && parent !== asked && !seen.has(parent)) {
      seen.add(parent);
      parent = parent.parentId && byId.get(parent.parentId);
    }
    if (parent !== asked) siblings.push(row);
    else {
      const replies = discarded.get(row.answersCard) ?? [];
      replies.push(row);
      discarded.set(row.answersCard, replies);
    }
  }
  // Keep arrival order so a parent inserted by sync cannot claim an earlier typed reply.
  const rows = messages.filter(row => active.has(row)).map(row => {
    const card = row.card;
    if (!card?.answered || !row.id) return row;
    const source = card.answeredBy && byId.get(card.answeredBy);
    const inactive = card.answeredBy ? source && !active.has(source)
      : discarded.get(row.id)?.some(reply => firstLine(shownAnswer(reply)) === firstLine(card.answered!));
    return inactive ? { ...row, card: { ...card, answered: undefined, answeredBy: undefined } } : row;
  });
  const states = threadAskStates(rows, cut, siblings.length ? [...rows, ...siblings] : rows);
  // A single active card already includes sibling answers and discarded edits.
  // Only off-path cards need the replay from every branch tip below.
  const target = targetId && byId.get(targetId);
  if (target && active.has(target)) return { states, discarded };
  if (messages.some(row => !active.has(row) && isAskUserCard(row))) {
    // Edit and Retry replace a user line with a sibling. Retire its free-text
    // prompt on the new version without treating the edit as an answer.
    const revisions = new Map(path.filter(answersQuestion).map(row => [row.parentId, row]));
    for (const [card, state] of threadAskStates(messages, cut)) {
      if (active.has(card)) continue;
      states.set(card, state);
      if (state.state !== "waiting" || card.card?.options?.length) continue;
      const seen = new Set<T>();
      let row: T | undefined = card;
      while (row && !active.has(row) && !seen.has(row)) {
        seen.add(row);
        const edit = revisions.get(row.parentId);
        if (edit && answersQuestion(row) && messages.indexOf(edit) > messages.indexOf(card)) {
          states.set(card, { state: "superseded" });
          break;
        }
        row = row.parentId ? byId.get(row.parentId) : undefined;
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

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0] ?? "";
}
