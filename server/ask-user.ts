// The agents proxy's ask_user: a question pinned for the user that never
// pauses the bot. It lands as a bot options card marked `askUser` (so the
// client can tell it from the first-run quiz, which has no requestId either)
// and buzzes the same "has a question" alert as a provider's own ask. The
// answer arrives as a user message, so nothing here waits and the bot's
// activity is never set to waiting-on-you.
import { z } from "zod";

import { ANSWERED_IN_CHAT, answerPrefix, answersQuestion, asksOrAnswers, askStates, isAskUserCard, isOpenRequest, isSentByPerson, scanQuestion, selectedAskStates, shownAnswer, takenBack, waitingAsks, type AskState, type ReplayedAsks } from "../shared/open-question.ts";
import { wasTyped } from "../shared/live-call.ts";
import { pathPlaces, pathRows, pathRuns, placesBack, placesBefore, rowKind } from "../shared/path-rows.ts";
import { rowCursor } from "./message-db.ts";
import { optionLabel, tellsResult, validExpectation } from "./pick-results.ts";
import { cardAnswer, QUOTED, spoken, typedWords } from "./pick-sources.ts";
import { linkedAnswerText, replyExcerpt } from "./replies.ts";
import type { BotRecord, Message, OpenCard, Store } from "./store.ts";
import { addQuestionAsk, answerQuestionAsk, dropLeftovers, isOpenAsk, lastAskIdOf, reopenQuestionAsk, type AskBook, type SavedAsks, type TaskAsk } from "./task-asks.ts";
import { turnLeftovers } from "./turn-leftovers.ts";

const ASK_USER_TITLE = "Your bot has a question";
const linkedReply = rowKind((row: Message) => Boolean(row.answersCard));
export const ASK_USER_QUESTION_MAX = 2_000;
const CHOICE_MAX = 200;
const CLOSED_QUESTION_CHARS = 200;

/** Anything malformed reads as empty, so the handler answers with a 4xx. */
export const askUserRequestSchema = z
  .object({
    fromBotId: z.string().catch(""),
    fromThreadId: z.string().catch(""),
    question: z.string().catch(""),
    // a choice may carry a one-line detail the card shows under it on a phone
    choices: z.array(z.union([z.string(), z.object({ label: z.string(), detail: z.string().optional().catch(undefined) })]).catch("")).catch([]),
    expect: z.string().trim().refine(validExpectation).optional().catch(undefined),
    came: z.string().trim().min(1).optional().catch(undefined),
    asExpected: z.boolean().optional().catch(undefined),
    close: z.boolean().optional().catch(undefined),
    // with close: the person's words that answered it, as they typed them
    answer: z.string().optional().catch(undefined),
    // models also send the mark as "true" or 1
    fact: z.preprocess((value) => (value === "true" || value === 1 ? true : value), z.boolean()).optional().catch(undefined),
  })
  .catch({ fromBotId: "", fromThreadId: "", question: "", choices: [] });
export type AskUserRequest = z.infer<typeof askUserRequestSchema>;

/** What a room may persist on a member's ask_user card. */
export const askUserCardPatchSchema = z
  .object({
    answered: z.string().optional().catch(undefined),
    dismissed: z.literal(true).optional().catch(undefined),
  })
  .catch({});

export const cardIdSchema = z.string().min(1);

type AskChoice = AskUserRequest["choices"][number];

/** Earlier cards can end at whitespace exposed by the cut. Keep all other labels exact. */
export function choiceLabel(label: string): string {
  return label.length === CHOICE_MAX ? label.trimEnd() : label;
}

/** Trimmed, deduped, non-empty choices. */
export function askUserChoices(raw: readonly AskChoice[]): string[] {
  return askUserOptions(raw).options;
}

/** The choices' labels, and each one's one-line detail ("" for none) when any has one. */
function askUserOptions(raw: readonly AskChoice[]): { options: string[]; details?: string[] } {
  const options: string[] = [];
  const details: string[] = [];
  for (const value of raw) {
    const choice = choiceLabel((typeof value === "string" ? value : value.label).trim().slice(0, CHOICE_MAX));
    if (!choice || options.includes(choice)) continue;
    options.push(choice);
    details.push(typeof value === "string" ? "" : (value.detail ?? "").replace(/\s+/g, " ").trim().slice(0, CHOICE_MAX));
  }
  return details.some(Boolean) ? { options, details } : { options };
}

type Sender = Pick<BotRecord, "id" | "name" | "color">;

export interface AskUserDeps<B extends Sender> {
  bot(id: string): B | null | undefined;
  /** The sender's own 1:1 task or a room it belongs to; null otherwise. */
  conversation(botId: string, threadId: string): { group?: object } | null;
  appendMessage(threadId: string, message: Omit<Message, "id" | "at">): Message;
  activePath: Store["activePath"];
  patchMessage: Store["patchMessage"];
  /** The line of a joined group the bot's turn answers. */
  joinedAsk?(threadId: string): string | undefined;
  /** The bot's open cards in its other chats; none on a turn its owner did not start, undefined when that is not known yet. */
  otherChatCards?(botId: string, threadId: string): OpenCard[] | undefined;
  directThrough?(bot: B, threadId: string): string | null;
  otherWriter?(threadId: string, messageId: string): string | null;
  /** An answer to that card is on its way to a bot. */
  answering?(threadId: string, cardId: string): boolean;
  cancelHeld(botId: string, threadId: string, question: string, forumOnly?: boolean): boolean;
  /** The thread the alert opens, read when the bot asks: a routine run is over by release. */
  alertThread(bot: B, threadId: string): string;
  notifyQuestion(bot: B, target: string, question: string, cardId?: string): void;
  /** Runs `post` now, or once the asking turn has replied. */
  whenSettled(botId: string, threadId: string, post: (askedAt?: number) => void, question: string, forum?: boolean): void;
  /** Forum posts that may answer a question the bot marked as a fact, sent to the bot while its card waits for the turn to settle; "" for none. */
  forum?(botId: string, threadId: string, question: string, choices: readonly string[]): string;
  /** The last text the bot's current turn in that thread wrote. */
  turnText?(botId: string, threadId: string): string | undefined;
}

export interface AskUserResult {
  status: number;
  body: { error: string } | { messageId: string } | { held: true } | { closed: boolean; settled?: Exclude<AskState["state"], "waiting"> } | { notice: string };
}

// Between immediately answered cards no ordinary line can settle a question.
function questionRows(path: readonly Message[]): Message[] {
  const rows: Message[] = [];
  for (const i of pathPlaces(path, isAskUserCard)) {
    const next = path[i + 1];
    if (!next || next.answersCard !== path[i]!.id || !answersQuestion(next)) {
      const places = pathPlaces(path, asksOrAnswers);
      for (let j = placesBefore(places, i); j < places.length; j++) rows.push(path[places[j]!]!);
      break;
    }
    rows.push(path[i]!, next);
  }
  return rows;
}

export function postAskUser<B extends Sender>(deps: AskUserDeps<B>, request: AskUserRequest): AskUserResult {
  const from = deps.bot(request.fromBotId);
  if (!from) return { status: 403, body: { error: "unknown sender" } };
  if (!request.fromThreadId) return { status: 400, body: { error: "no active thread" } };
  const owner = deps.conversation(from.id, request.fromThreadId);
  if (!owner) return { status: 403, body: { error: "source thread does not belong to sender" } };
  const question = request.question.trim().slice(0, ASK_USER_QUESTION_MAX);
  if (!question) return { status: 400, body: { error: "question required" } };
  if (request.close) {
    let settled: Exclude<AskState["state"], "waiting"> | undefined;
    const path = deps.activePath(request.fromThreadId);
    const closing: [Message, Message, string][] = [];
    const asked = loose(question);
    const rows = questionRows(path);
    const byBot = (row: Message) => owner.group ? row.from?.botId === from.id : !row.from;
    const matchesTitle = (row: Message) => byBot(row) && loose(row.card!.subtitle) === asked;
    const first = rows.findIndex(row => isAskUserCard(row) && matchesTitle(row));
    const mine = first < 0 ? [] : [...askStates(rows, rows.length, undefined, false, undefined, first)]
      .filter(([row]) => matchesTitle(row)).map(([row, state]) => [row, state, request.fromThreadId] as const);
    const reported = (message: Message, by?: Message) => {
      const text = request.came;
      if (!text || !by || message.card!.subtitle.trim() !== question) return;
      // A repeated tap renews the time but keeps the original answer id in decisions.md.
      let answered = path.indexOf(by);
      let answer = by;
      for (const i of pathPlaces(path, linkedReply)) {
        if (i <= answered) continue;
        const row = path[i]!;
        if (row.answersCard !== message.id || !answersQuestion(row)) continue;
        if (shownAnswer(row) !== shownAnswer(answer)) answer = row;
        answered = i;
      }
      // The words belong to the choice the bot names, and the person may have changed it since.
      const named = message.card!.options.find((option) => optionLabel(option) === optionLabel(request.answer ?? ""));
      const now = cardAnswer(message, answer).choice;
      if (named && now && named !== now) return;
      const last = path[answered]!;
      const supports = (row: Message, index: number, words: string) => index > answered && row.kind === "text" && !row.comm && !row.queued && !row.takenBack
        && (row.role === "bot" ? row.from?.botId === message.from?.botId : answersQuestion(row))
        && (row.actedAt ?? row.at) > (last.actedAt ?? last.at) && tellsResult(row, words);
      const typed = pathPlaces(path, asksOrAnswers).findLast(i => i > answered && path[i]!.role === "user" && path[i]!.text?.includes(text) && supports(path[i]!, i, text));
      const source = typed === undefined ? path.findLast((row, i) => row.role === "bot" && supports(row, i, text)) : path[typed];
      const came = message.card!.came;
      const prior = came?.answerId === answer.id && path.findLast((row, index) => row.id === came.messageId && supports(row, index, came.text));
      // the first report stands, but the person's own words beat a bot's
      if (source && (!prior || (prior.role === "bot" && source.role === "user"))) return {
        text, messageId: source.id, answerId: answer.id, at: Math.max(Date.now(), (came?.at ?? 0) + 1),
        gone: prior || !came?.at ? came?.gone : [...(came.gone ?? []), came.at],
        ...(request.asExpected !== undefined && { asExpected: request.asExpected }),
      };
    };
    if (request.came) {
      const matching = mine.filter(([message, state]) => (state.state === "answered" || state.state === "waiting") && message.card!.subtitle.trim() === question);
      const [match] = matching;
      if (matching.length === 1 && match?.[1].state === "answered") {
        const [message, state] = match;
        const by = state.by ?? (message.card!.answeredBy ? path.findLast(row => row.id === message.card!.answeredBy) : undefined)
          ?? pathRows(path, linkedReply).find(row => row.answersCard === message.id && answersQuestion(row) && row.text === state.reply);
        const came = reported(message, by);
        if (came) deps.patchMessage(request.fromThreadId, message.id, { card: { ...message.card!, came } });
        if (deps.cancelHeld(from.id, request.fromThreadId, question)) return { status: 200, body: { closed: true } };
        return { status: 200, body: { closed: false, settled: "answered" } };
      }
    }
    const others = deps.otherChatCards ? deps.otherChatCards(from.id, request.fromThreadId) : [];
    const elsewhere = (others ?? []).map(({ card, threadId }) => [card, { state: "waiting" }, threadId] as const);
    const theirs = elsewhere.filter(([message]) => loose(message.card!.subtitle) === asked);
    // one close answers one question: this chat's own comes first
    const away = !mine.some(([, state]) => state.state === "waiting") && (!others || theirs.length > 0);
    if (away && deps.cancelHeld(from.id, request.fromThreadId, question)) return { status: 200, body: { closed: true } };
    if (!others && away) return { status: 409, body: { error: "your other chats are still being read after the update, so that question may be open in one of them: try again in a few minutes" } };
    const words = request.answer ?? "";
    type Allowed = (row: Message) => boolean;
    const answer = (card: Message, threadId: string, allow?: Allowed) => chatAnswer(path, card, words, threadId, request.fromThreadId, deps.otherWriter, allow);
    const answers = (cards: typeof mine, allow: Allowed) => cards.some(([message, , threadId]) => "by" in answer(message, threadId, allow));
    let allowed: Allowed | undefined;
    if (away) {
      const typed = ([, state]: readonly [Message, AskState<Message>, ...unknown[]]) => (state.state === "answered" && state.by ? [state.by.id] : []);
      const used = (entry: Parameters<typeof typed>[0]) => [...typed(entry), entry[0].card!.answeredBy];
      const own = new Set(mine.flatMap(used));
      const states = [...askStates(rows)];
      // a line that answered a question here settles none elsewhere, unless this bot closed that one on other words of it
      const spent = new Set([...own, ...states.flatMap((entry) => (byBot(entry[0]) ? typed : used)(entry))]);
      const closed = new Set(states.filter(([row]) => byBot(row)).map(([row]) => row.card!.answeredBy));
      allowed = row => !spent.has(row.id) && !(closed.has(row.id) && loose(typedWords(row)) === loose(spoken(words)));
      if (answers(mine, row => own.has(row.id)) && !answers(theirs, allowed)) return { status: 200, body: { closed: false, settled: "answered" } };
    }
    const matches = away ? theirs : mine;
    // an exact title picks its own card; a loose one that fits two different questions picks neither
    const exact = matches.filter(([message]) => message.card!.subtitle.trim() === question);
    if (!exact.length && new Set(matches.map(([message]) => message.card!.subtitle.trim())).size > 1) {
      return { status: 400, body: { error: "several open questions match: send the exact question text" } };
    }
    const chats = new Set((exact.length ? exact : matches).map(([, , threadId]) => threadId));
    if (chats.size > 1) {
      const names = [...chats].map((id) => others!.find(({ threadId }) => threadId === id)!).map(({ group, title }) => [group && `group ${group}`, title && `"${title}"`].filter(Boolean).join(", "));
      return { status: 400, body: { error: `${chats.size} of your other chats have that question open (${names.join("; ")}): ask which one, or close it from inside that chat` } };
    }
    for (const [message, state, threadId] of exact.length ? exact : matches) {
      if (state.state !== "waiting") {
        settled = state.state;
        continue;
      }
      if (deps.answering?.(threadId, message.id)) {
        settled = "answered";
        continue;
      }
      // a card closed with no message to file loses its answer at the next restart
      const source = answer(message, threadId, allowed);
      if ("error" in source) return { status: 400, body: { error: source.error } };
      closing.push([message, source.by, threadId]);
    }
    let closed = deps.cancelHeld(from.id, request.fromThreadId, question);
    for (const [message, by, threadId] of closing) {
      const card: NonNullable<Message["card"]> = { ...message.card!, answered: ANSWERED_IN_CHAT };
      if (threadId === request.fromThreadId) {
        card.answeredBy = by.id;
        const came = reported(message, by);
        if (came && closing.length === 1) card.came = came;
      }
      closed = Boolean(deps.patchMessage(threadId, message.id, { card })) || closed;
    }
    return { status: 200, body: closed || !settled ? { closed } : { closed, settled } };
  }
  const { options: choices, details } = askUserOptions(request.choices);
  const notice = request.fact && (() => {
    try {
      return deps.forum?.(from.id, request.fromThreadId, question, choices);
    } catch (cause) {
      console.warn(`board: ${cause}`);
      return "";
    }
  })();
  const message: Omit<Message, "id" | "at"> = {
    role: "bot",
    kind: "options",
    card: { title: ASK_USER_TITLE, subtitle: question, options: choices, ...(details && { details }), ...(request.expect && { expect: request.expect }), askUser: true, staysOpen: true },
  };
  // rooms attribute the question to the member who asked, like show_image
  if (owner.group) message.from = { botId: from.id, name: from.name, color: from.color };
  const joinedAsk = deps.joinedAsk?.(request.fromThreadId);
  if (joinedAsk) message.joinedAsk = joinedAsk;
  const threadId = request.fromThreadId;
  const target = deps.alertThread(from, threadId);
  // a Forum-held card asked again posts once
  if (!notice) deps.cancelHeld(from.id, threadId, question, true);
  let posted: Message | undefined;
  deps.whenSettled(from.id, threadId, (askedAt) => {
    if (askedAt !== undefined) message.card!.askedAt = askedAt;
    // a bot deleted or removed from the room while its card waited has nobody to ask for
    if (!deps.conversation(from.id, threadId)) return;
    const replyId = deps.turnText?.(from.id, threadId);
    const through = owner.group && deps.directThrough?.(from, threadId);
    if (through) message.card!.directThrough = through;
    posted = deps.appendMessage(threadId, replyId ? { ...message, card: { ...message.card!, replyId } } : message);
    deps.notifyQuestion(from, target, question, target === threadId ? posted.id : undefined);
  }, question, Boolean(notice));
  if (notice) return { status: 200, body: { notice } };
  return posted ? { status: 201, body: { messageId: posted.id } } : { status: 202, body: { held: true } };
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
// models retype a question with other quote marks, spacing, case, width or end punctuation
const loose = (text: string) =>
  flat(text.normalize("NFKC").replace(/["'`“”‘’«»]/g, " ")).replace(/ ?([\p{P}\p{S}]) ?/gu, "$1").replace(/[\s\p{P}]+$/u, "").toLowerCase();

// what one word goes on with: "Yesterday", "can’t", "No-one", "1,000", but Korean ‘예’로 ends at the quote mark
const JOINED = [["[\\p{L}\\p{N}\\p{M}]", ""], ["\\p{sc=Latn}", "['’-]"], ["\\p{N}", "[.,:]"]];
/** Whether a text says `words` as whole words: "Yes" is not said in "Yesterday". */
const saysWhole = (words: string) => {
  const before = JOINED.map(([letter, join]) => `${letter}${join}(?=${letter})`).join("|");
  const after = JOINED.map(([letter, join]) => `(?<=${letter})${join}${letter}`).join("|");
  const whole = new RegExp(`(?<!${before})${words.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!${after})`, "u");
  return (text: string) => whole.test(text.normalize("NFC"));
};

/** The one message from the person since `card` holding `words` as typed, or saying them outside a quotation when several hold them, else their newest: what a close:true answered. */
function chatAnswer(path: readonly Message[], card: Message, words: string, cardThread: string, replyThread: string, otherWriter: AskUserDeps<Sender>["otherWriter"], allow = (_row: Message) => true): { by: Message } | { error: string } {
  const said = flat(spoken(words));
  const required = { error: "answer required: the person's exact words from the message that answered it" };
  if (!said) return required;
  const own = answerPrefix(card);
  const body = (text = "") => text.startsWith(own) ? text.slice(own.length) : text;
  const at = allow(card) ? pathPlaces(path, isAskUserCard).find(i => path[i] === card) ?? -1 : -1;
  const through = at < 0 && card.card?.directThrough;
  const start = through ? path.findLastIndex(row => row.id === through && allow(row)) : at;
  const says = at < 0 ? saysWhole(said) : (text: string) => text.includes(said);
  const received = at < 0 ? rowCursor(cardThread, card.id) : undefined;
  const afterQuestion = (row: Message) => {
    if (at >= 0) return true;
    const sent = rowCursor(replyThread, row.id);
    if (received === undefined || sent === undefined) return false;
    if (sent > received) return true;
    if (!otherWriter?.(cardThread, card.id)) return false;
    // The asking PC knew the chat through start. Older cards and queued words have only the action time.
    return (start >= 0 && row.actedAt === undefined) || (row.actedAt ?? row.at) > card.at;
  };
  let newest: Message | undefined, holding: Message | undefined;
  for (const i of placesBack(path, asksOrAnswers)) {
    if (i <= start) break;
    const row = path[i]!;
    const text = row.text ?? "";
    if (!answersQuestion(row) || (row.answersCard && row.answersCard !== card.id) || (text.startsWith("Re: “") && !text.startsWith(own)) || !allow(row)) continue;
    newest ??= row;
    if (!says(flat(at < 0 ? body(typedWords(row)) : spoken(cardAnswer(card, row).answer))) || !afterQuestion(row)) continue;
    holding ??= row;
    if (says(flat(body(text).split("\n").filter(line => !QUOTED.test(line)).join("\n")))) return { by: row };
  }
  // here the newest line stands beside the card, but in another chat it may be about anything
  if (at < 0 && !holding) return required;
  // a near-miss retype still closes on the person's own message
  const by = holding ?? newest;
  return by ? { by } : { error: "no message from the person since this question" };
}

/** Per bot and thread, the current turn's last text: where a tap on its ask_user card lands. */
export function askTurnTexts() {
  const turns = new Map<string, { turnId?: string; messageId?: string; final?: boolean }>();
  const key = (botId: string, threadId: string) => `${botId}\n${threadId}`;
  return {
    started(botId: string, threadId: string, turnId: string | undefined) {
      turns.set(key(botId, threadId), { turnId });
    },
    text(botId: string, threadId: string, turnId: string | undefined, messageId: string, phase?: string) {
      const turn = turns.get(key(botId, threadId));
      const same = turn && (!turn.turnId || !turnId || turn.turnId === turnId);
      // a tap lands on the final answer, not on commentary after it
      if (same && turn.final && phase === "commentary") return;
      turns.set(key(botId, threadId), { turnId: (same && turn.turnId) || turnId, messageId, final: (same && turn.final) || phase === "final_answer" });
    },
    last(botId: string, threadId: string): string | undefined {
      return turns.get(key(botId, threadId))?.messageId;
    },
  };
}

/** Resolve only the buffered card IDs, once per thread for this synchronous replay. `rowsFrom` reads a chat from the first of them on: no earlier line answers one. */
export function settledReplayQuestions(
  frames: readonly { question?: { threadId: string; cardId?: string } }[],
  rowsFrom: (threadId: string, ids: ReadonlySet<string>) => readonly Message[],
  activeLeaf?: (threadId: string) => string | null | undefined,
) {
  const byThread = new Map<string, Set<string>>();
  for (const { question } of frames) {
    if (!question?.cardId) continue;
    const ids = byThread.get(question.threadId) ?? new Set<string>();
    ids.add(question.cardId);
    byThread.set(question.threadId, ids);
  }
  for (const [threadId, ids] of byThread) {
    const settled = new Set<string>();
    const rows = rowsFrom(threadId, ids);
    const leaf = activeLeaf?.(threadId);
    const path = leaf ? pathRuns(rows, rows.findLastIndex(row => row.id === leaf)).flatMap(([start, end]) => rows.slice(start, end)) : undefined;
    for (const row of rows) {
      if (row.card?.requestId && ids.delete(row.id) && !isOpenRequest(row)) settled.add(row.id);
    }
    for (const [card, state] of selectedAskStates(rows, path).states) {
      if (ids.delete(card.id) && state.state !== "waiting") settled.add(card.id);
      if (!ids.size) break;
    }
    byThread.set(threadId, settled);
  }
  return byThread;
}

/** The ask_user card with this id, in a chat of any length. */
export const askCard = (messages: readonly Message[], id: string): Message | undefined => pathRows(messages, isAskUserCard).find((row) => row.id === id);

/** A settled question's row (projecting its chat answer when not stored on the card) and any linked answer row, for 409 conflicts. */
export function settledAsk(messages: readonly Message[], messageId: string, path?: readonly Message[]): { message: Message; answer?: Message } | null {
  for (const [asked, state] of selectedAskStates(messages, path, false, messageId).states) {
    if (asked.id !== messageId) continue;
    if (state.state === "waiting") return null;
    const answer = state.state === "answered" ? state.by : undefined;
    // Older windows can only apply a card patch. Project the answer without changing storage.
    const message = state.state === "answered" && !asked.card!.answered
      ? { ...asked, card: { ...asked.card!, answered: state.reply } }
      : asked;
    return { message, answer };
  }
  return null;
}

export function cardPrompt(path: readonly Message[], asked: Message | undefined, text: string): string {
  return asked ? linkedAnswerText(path, path.length, asked.id, text, () => asked) : text;
}

/** The bot's notes on the person's message: an older ask_user card it closed unanswered, or every card still open, `elsewhere` those of its other chats. No `closerId`: a steer not yet in `messages`. */
export function closedAskNotes(messages: readonly Message[], text: string, closerId?: string, botId?: string, elsewhere: readonly OpenCard[] = [], ownTools = false): string[] {
  // ids are unique, and the closer is the newest line: read from the end
  const end = closerId === undefined ? messages.length : messages.findLastIndex((message) => message.id === closerId);
  if (end < 0 || (closerId !== undefined && !isSentByPerson(messages[end]!))) return [];
  const linked = messages[end]?.answersCard;
  return [...(linked ? [] : closedNote(messages, end, text, botId)), ...openAsksNote(messages, end, text, botId, ownTools), ...elsewhereNote(elsewhere, ownTools)];
}

function closedNote(messages: readonly Message[], end: number, text: string, botId?: string): string[] {
  for (let i = end - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (wasTyped(message) && isSentByPerson(message) && !takenBack(message)) return [];
    if (!isAskUserCard(message)) continue;
    const card = message.card!;
    // a tapped choice can arrive before its answered patch
    if (card.answered || card.dismissed || card.options?.includes(text.trim())) return [];
    if ((botId && message.from?.botId !== botId) || card.staysOpen) return [];
    return [`[Your question card ("${replyExcerpt(card.subtitle, CLOSED_QUESTION_CHARS)}") closed unanswered when they typed their latest message. It is gone from their screen; if you still need it, ask again.]`];
  }
  return [];
}

const replayedAsks: ReplayedAsks<Message> = new WeakMap();

// full questions, not excerpts: closing one needs its exact text
function openAsksNote(messages: readonly Message[], end: number, text: string, botId: string | undefined, ownTools: boolean): string[] {
  if (!pathPlaces(messages, isAskUserCard).length) return [];
  const typed: Message = { id: "", at: 0, role: "user", kind: "text", text, answersCard: messages[end]?.answersCard };
  const rows = pathPlaces(messages, asksOrAnswers).filter((at) => at < end).map((at) => messages[at]!);
  const states = [...waitingAsks(rows, replayedAsks, typed)];
  // `by` is the row itself, so identity marks what the typed message answered
  if (states.some(([, state]) => state.state === "answered" && state.by === typed)) return [];
  const open = states.filter(([card, state]) => state.state === "waiting" && (!botId || card.from?.botId === botId)).map(([card]) => `"${card.card!.subtitle.trim()}"`);
  if (!open.length) return [];
  const title = open.length === 1 ? "Your question card is still open" : `${open.length} of your question cards are still open`;
  const close = open.length === 1 ? "answers it in their own words, close it" : "answers one in their own words, close that card";
  return [`[${title}: ${open.join("; ")}.${ownTools ? "" : ` If their latest message ${close} with ask_user close:true, its exact question text and their exact words as answer.`}]`];
}

function elsewhereNote(cards: readonly OpenCard[], ownTools: boolean): string[] {
  if (!cards.length) return [];
  const open = cards.map(({ card, group }) => `"${card.card!.subtitle.trim()}"${group === undefined ? "" : ` (group ${group})`}`);
  return [`[Question cards of yours still open in your other chats: ${open.join("; ")}.${ownTools ? "" : " If their latest message answers or settles one, close it from here with ask_user close:true, its exact question text and their exact words as answer."}]`];
}

/** A room member's note, until it first speaks after the message that closed its card. */
export function memberClosedAskNotes(messages: readonly Message[], botId: string, ownTools = false): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.from?.botId === botId) return [];
    if (isSentByPerson(message)) return closedAskNotes(messages, message.text ?? "", message.id, botId, [], ownTools);
  }
  return [];
}

/** The newest waiting ask_user card when the bot asks `next`. */
export function skippedQuestion(before: readonly Message[], next: Message): Message | null {
  return isAskUserCard(next) ? scanQuestion(before) : null;
}

/** Files a question card a newer one followed unanswered on its thread's asks list, and closes it once answered; a line taken back takes the questions filed from it along. `update` saves what `change` returns; null saves nothing. */
export function watchSkippedQuestions(
  store: Pick<Store, "onChange" | "activePath" | "activeLeaf" | "findLastOnPath" | "openCards" | "importingSync">,
  update: (threadId: string, change: (book: AskBook | undefined) => SavedAsks | null) => void,
  now = Date.now,
): void {
  const answered = (book: AskBook | undefined, asks: TaskAsk[] | null): SavedAsks | null => asks && { asks, lastAskId: lastAskIdOf(book) };
  store.onChange((change) => {
    if (change.type === "message.patch" && takenBack(change.message)) {
      const left = turnLeftovers([{ ...change.message, takenBack: undefined }]);
      if (left.length) update(change.threadId, (book) => dropLeftovers(book, left, change.message.at));
    }
    if (store.importingSync) return;
    if (change.type === "message" && !change.imported && isAskUserCard(change.message)) {
      const open = store.openCards(change.threadId, change.message.parentId);
      const path = open ? [] : questionRows(store.activePath(change.threadId));
      if (path.at(-1)?.id === change.message.id) path.pop();
      const card = (open ? open.at(-1) : skippedQuestion(path, change.message))?.card;
      if (card) update(change.threadId, (book) => addQuestionAsk(book, card.subtitle, card.options ?? [], now()));
    } else if (change.type === "message" && !change.imported && isSentByPerson(change.message)) {
      // a typed answer leaves no patch; only a thread with a filed question pays for the walk
      update(change.threadId, (book) => {
        const asks = book?.asks;
        if (!asks?.some((ask) => ask.kind === "question" && isOpenAsk(ask))) return null;
        const left = store.openCards(change.threadId, change.message.id)?.map((card) => card.id);
        if (left) {
          const closed = store.openCards(change.threadId, change.message.parentId)?.find((card) => !left.includes(card.id));
          return closed ? answered(book, answerQuestionAsk(asks, closed.card!.subtitle, closed.at, now())) : null;
        }
        const path = questionRows(store.activePath(change.threadId));
        if (path.at(-1)?.id !== change.message.id) path.push(change.message);
        for (const [card, state] of askStates(path)) {
          if (state.state === "answered" && state.by?.id === change.message.id) return answered(book, answerQuestionAsk(asks, card.card!.subtitle, card.at, now()));
        }
        return null;
      });
    } else if (change.type === "message.patch" && isAskUserCard(change.message) && change.message.card!.answered) {
      // a card-typed answer can land just after its message filed the card as skipped
      const { card, at } = change.message;
      update(change.threadId, (book) => answered(book, answerQuestionAsk(book?.asks, card!.subtitle, at, now())));
    } else if (change.type === "message.patch" && !change.imported && takenBack(change.message)) {
      const line = change.message;
      const open = store.openCards(change.threadId, store.activeLeaf(change.threadId));
      if (open?.length === 0) return;
      const newest = store.findLastOnPath(change.threadId, isAskUserCard);
      if (open?.every((card) => card.id === newest?.id)) return;
      const path = store.activePath(change.threadId);
      const states = askStates(path);
      for (const [card, state] of askStates(path.map((row) => (row.id === line.id ? { ...row, takenBack: undefined, stopped: undefined } : row)))) {
        if (state.state !== "answered" || state.by?.id !== line.id || card.id === newest?.id || states.get(card)?.state !== "waiting") continue;
        update(change.threadId, (book) => reopenQuestionAsk(book, card.card!.subtitle, card.card!.options ?? [], card.at, line.at, now()));
      }
    }
  });
}
