// The agents proxy's ask_user: a question pinned for the user that never
// pauses the bot. It lands as a bot options card marked `askUser` (so the
// client can tell it from the first-run quiz, which has no requestId either)
// and buzzes the same "has a question" alert as a provider's own ask. The
// answer arrives as a user message, so nothing here waits and the bot's
// activity is never set to waiting-on-you.
import { z } from "zod";

import { ANSWERED_IN_CHAT, answerPrefix, answersQuestion, asksOrAnswers, askStates, isAskUserCard, isSentByPerson, scanQuestion, selectedAskStates, takenBack, waitingAsks, type AskState, type ReplayedAsks } from "../shared/open-question.ts";
import { wasTyped } from "../shared/live-call.ts";
import { pathPlaces, pathRows } from "../shared/path-rows.ts";
import { cardAnswer, QUOTED, spoken, typedWords } from "./pick-sources.ts";
import { linkedAnswerText, replyExcerpt } from "./replies.ts";
import type { BotRecord, Message, OpenCard, Store } from "./store.ts";
import { addQuestionAsk, answerQuestionAsk, dropLeftovers, isOpenAsk, lastAskIdOf, reopenQuestionAsk, type AskBook, type SavedAsks, type TaskAsk } from "./task-asks.ts";
import { turnLeftovers } from "./turn-leftovers.ts";

const ASK_USER_TITLE = "Your bot has a question";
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
  /** An answer to that card is on its way to a bot. */
  answering?(threadId: string, cardId: string): boolean;
  cancelHeld(botId: string, threadId: string, question: string, forumOnly?: boolean): boolean;
  /** The thread the alert opens, read when the bot asks: a routine run is over by release. */
  alertThread(bot: B, threadId: string): string;
  notifyQuestion(bot: B, target: string, question: string, cardId?: string): void;
  /** Runs `post` now, or once the asking turn has replied. */
  whenSettled(botId: string, threadId: string, post: () => void, question: string, forum?: boolean): void;
  /** Forum posts that may answer a question the bot marked as a fact, sent to the bot while its card waits for the turn to settle; "" for none. */
  forum?(botId: string, threadId: string, question: string, choices: readonly string[]): string;
  /** The last text the bot's current turn in that thread wrote. */
  turnText?(botId: string, threadId: string): string | undefined;
}

export interface AskUserResult {
  status: number;
  body: { error: string } | { messageId: string } | { held: true } | { closed: boolean; settled?: Exclude<AskState["state"], "waiting"> } | { notice: string };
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
    const states = [...askStates(path)];
    const here = states.filter(([message]) => (owner.group ? message.from?.botId === from.id : !message.from)).map(([message, state]) => [message, state, request.fromThreadId] as const);
    const others = deps.otherChatCards ? deps.otherChatCards(from.id, request.fromThreadId) : [];
    const elsewhere = (others ?? []).map(({ card, threadId }) => [card, { state: "waiting" }, threadId] as const);
    const mine = here.filter(([message]) => loose(message.card!.subtitle) === asked);
    const theirs = elsewhere.filter(([message]) => loose(message.card!.subtitle) === asked);
    // one close answers one question: this chat's own comes first
    const away = !mine.some(([, state]) => state.state === "waiting") && (!others || theirs.length > 0);
    if (away && deps.cancelHeld(from.id, request.fromThreadId, question)) return { status: 200, body: { closed: true } };
    if (!others && away) return { status: 409, body: { error: "your other chats are still being read after the update, so that question may be open in one of them: try again in a few minutes" } };
    const words = request.answer ?? "";
    const answers = (rows: readonly Message[], cards: typeof here) => cards.some(([message]) => "by" in chatAnswer(rows, message, words));
    let lines = path;
    if (away) {
      const typed = ([, state]: readonly [Message, AskState<Message>, ...unknown[]]) => (state.state === "answered" && state.by ? [state.by.id] : []);
      const used = (entry: Parameters<typeof typed>[0]) => [...typed(entry), entry[0].card!.answeredBy];
      const own = new Set(mine.flatMap(used));
      const byBot = new Set(here.map(([message]) => message));
      // a line that answered a question here settles none elsewhere, unless this bot closed that one on other words of it
      const spent = new Set([...own, ...states.flatMap((entry) => (byBot.has(entry[0]) ? typed : used)(entry))]);
      const closed = new Set(here.map(([message]) => message.card!.answeredBy));
      const since = Math.min(...theirs.map(([message]) => message.at));
      lines = path.filter((row) => row.at > since && !spent.has(row.id) && !(closed.has(row.id) && loose(typedWords(row)) === loose(spoken(words))));
      if (mine.length && answers(path.filter((row) => own.has(row.id)), mine) && !answers(lines, theirs)) return { status: 200, body: { closed: false, settled: "answered" } };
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
      const source = chatAnswer(lines, message, words);
      if ("error" in source) return { status: 400, body: { error: source.error } };
      closing.push([message, source.by, threadId]);
    }
    let closed = deps.cancelHeld(from.id, request.fromThreadId, question);
    for (const [message, by, threadId] of closing) {
      const card: NonNullable<Message["card"]> = { ...message.card!, answered: ANSWERED_IN_CHAT };
      if (threadId === request.fromThreadId) card.answeredBy = by.id;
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
    card: { title: ASK_USER_TITLE, subtitle: question, options: choices, ...(details && { details }), askUser: true, staysOpen: true },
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
  deps.whenSettled(from.id, threadId, () => {
    // a bot deleted or removed from the room while its card waited has nobody to ask for
    if (!deps.conversation(from.id, threadId)) return;
    const replyId = deps.turnText?.(from.id, threadId);
    posted = deps.appendMessage(threadId, replyId ? { ...message, card: { ...message.card!, replyId } } : message);
    deps.notifyQuestion(from, target, question, owner.group && target === threadId ? posted.id : undefined);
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
function chatAnswer(path: readonly Message[], card: Message, words: string): { by: Message } | { error: string } {
  const said = flat(spoken(words));
  const required = { error: "answer required: the person's exact words from the message that answered it" };
  if (!said) return required;
  const own = answerPrefix(card);
  const body = (text = "") => text.startsWith(own) ? text.slice(own.length) : text;
  const at = path.indexOf(card);
  // a card of another chat is not on this path: only its time says what came after it
  const replies = path.filter((row, i) => (at < 0 ? row.at > card.at : i > at)).filter((row) => {
    const text = row.text ?? "";
    return answersQuestion(row) && (!row.answersCard || row.answersCard === card.id) && (!text.startsWith("Re: “") || text.startsWith(own));
  });
  const says = at < 0 ? saysWhole(said) : (text: string) => text.includes(said);
  // the words filing keeps, quote marks and labels aside, so a close never succeeds on words its pick drops; for another chat only what the person typed themselves
  const holding = replies.filter((row) => says(flat(at < 0 ? body(typedWords(row)) : spoken(cardAnswer(card, row).answer))));
  const saying = holding.length > 1 ? holding.filter((row) => says(flat(body(row.text).split("\n").filter((line) => !QUOTED.test(line)).join("\n")))) : holding;
  // here the newest line stands beside the card, but in another chat it may be about anything
  if (at < 0 && !holding.length) return required;
  // a near-miss retype still closes on the person's own message
  const by = (saying.length ? saying : holding.length ? holding : replies).at(-1);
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
      // commentary after the final answer is hidden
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
    for (const [card, state] of selectedAskStates(rowsFrom(threadId, ids)).states) {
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
export function closedAskNotes(messages: readonly Message[], text: string, closerId?: string, botId?: string, elsewhere: readonly OpenCard[] = []): string[] {
  // ids are unique, and the closer is the newest line: read from the end
  const end = closerId === undefined ? messages.length : messages.findLastIndex((message) => message.id === closerId);
  if (end < 0 || (closerId !== undefined && !isSentByPerson(messages[end]!))) return [];
  const linked = messages[end]?.answersCard;
  return [...(linked ? [] : closedNote(messages, end, text, botId)), ...openAsksNote(messages, end, text, botId), ...elsewhereNote(elsewhere)];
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
function openAsksNote(messages: readonly Message[], end: number, text: string, botId?: string): string[] {
  const typed: Message = { id: "", at: 0, role: "user", kind: "text", text, answersCard: messages[end]?.answersCard };
  const rows = pathPlaces(messages, asksOrAnswers).filter((at) => at < end).map((at) => messages[at]!);
  const states = [...waitingAsks(rows, replayedAsks, typed)];
  // `by` is the row itself, so identity marks what the typed message answered
  if (states.some(([, state]) => state.state === "answered" && state.by === typed)) return [];
  const open = states.filter(([card, state]) => state.state === "waiting" && (!botId || card.from?.botId === botId)).map(([card]) => `"${card.card!.subtitle.trim()}"`);
  if (!open.length) return [];
  if (open.length === 1) return [`[Your question card is still open: ${open[0]}. If their latest message answers it in their own words, close it with ask_user close:true, its exact question text and their exact words as answer.]`];
  return [`[${open.length} of your question cards are still open: ${open.join("; ")}. If their latest message answers one in their own words, close that card with ask_user close:true, its exact question text and their exact words as answer.]`];
}

function elsewhereNote(cards: readonly OpenCard[]): string[] {
  if (!cards.length) return [];
  const open = cards.map(({ card, group }) => `"${card.card!.subtitle.trim()}"${group === undefined ? "" : ` (group ${group})`}`);
  return [`[Question cards of yours still open in your other chats: ${open.join("; ")}. If their latest message answers or settles one, close it from here with ask_user close:true, its exact question text and their exact words as answer.]`];
}

/** A room member's note, until it first speaks after the message that closed its card. */
export function memberClosedAskNotes(messages: readonly Message[], botId: string): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.from?.botId === botId) return [];
    if (isSentByPerson(message)) return closedAskNotes(messages, message.text ?? "", message.id, botId);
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
      const path = open ? [] : store.activePath(change.threadId);
      const card = (open ? open.at(-1) : skippedQuestion(path.at(-1)?.id === change.message.id ? path.slice(0, -1) : path, change.message))?.card;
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
        const path = store.activePath(change.threadId);
        for (const [card, state] of askStates(path.at(-1)?.id === change.message.id ? path : [...path, change.message])) {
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
      if (open?.every((card) => card.id === store.findLastOnPath(change.threadId, isAskUserCard)?.id)) return;
      const path = store.activePath(change.threadId);
      const states = askStates(path);
      const newest = path.findLast(isAskUserCard);
      for (const [card, state] of askStates(path.map((row) => (row.id === line.id ? { ...row, takenBack: undefined, stopped: undefined } : row)))) {
        if (state.state !== "answered" || state.by?.id !== line.id || card === newest || states.get(card)?.state !== "waiting") continue;
        update(change.threadId, (book) => reopenQuestionAsk(book, card.card!.subtitle, card.card!.options ?? [], card.at, line.at, now()));
      }
    }
  });
}
