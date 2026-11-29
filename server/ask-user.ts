// The agents proxy's ask_user: a question pinned for the user that never
// pauses the bot. It lands as a bot options card marked `askUser` (so the
// client can tell it from the first-run quiz, which has no requestId either)
// and buzzes the same "has a question" alert as a provider's own ask. The
// answer arrives as a user message, so nothing here waits and the bot's
// activity is never set to waiting-on-you.
import { z } from "zod";

import { ANSWERED_IN_CHAT, answerPrefix, answersQuestion, askStates, isSentByPerson, scanQuestion, takesAnswer, type AskState } from "../shared/open-question.ts";
import { cardAnswer, QUOTED, spoken } from "./pick-sources.ts";
import { replyExcerpt } from "./replies.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import { addQuestionAsk, answerQuestionAsk, isOpenAsk, lastAskIdOf, type AskBook, type SavedAsks, type TaskAsk } from "./task-asks.ts";

export const ASK_USER_TITLE = "Your bot has a question";
export const ASK_USER_QUESTION_MAX = 2_000;
const CHOICE_MAX = 200;
const CLOSED_QUESTION_CHARS = 200;

/** Anything malformed reads as empty, so the handler answers with a 4xx. */
export const askUserRequestSchema = z
  .object({
    fromBotId: z.string().catch(""),
    fromThreadId: z.string().catch(""),
    question: z.string().catch(""),
    choices: z.array(z.string().catch("")).catch([]),
    close: z.boolean().optional().catch(undefined),
    // with close: the person's words that answered it, as they typed them
    answer: z.string().optional().catch(undefined),
    // with close: the bot retires a question that no longer makes sense
    withdrawn: z.boolean().optional().catch(undefined),
    // the exact text of the bot's older open question this one re-asks
    replaces: z.string().optional().catch(undefined),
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

/** Trimmed, deduped, non-empty choices. */
export function askUserChoices(raw: readonly string[]): string[] {
  const choices: string[] = [];
  for (const value of raw) {
    const choice = value.trim().slice(0, CHOICE_MAX);
    if (!choice || choices.includes(choice)) continue;
    choices.push(choice);
  }
  return choices;
}

type Sender = Pick<BotRecord, "id" | "name" | "color">;

export interface AskUserDeps<B extends Sender> {
  bot(id: string): B | null | undefined;
  /** The sender's own 1:1 task or a room it belongs to; null otherwise. */
  conversation(botId: string, threadId: string): { group?: object } | null;
  appendMessage(threadId: string, message: Omit<Message, "id" | "at">): Message;
  activePath: Store["activePath"];
  patchMessage: Store["patchMessage"];
  cancelHeld(botId: string, threadId: string, question: string, forumOnly?: boolean): boolean;
  /** The thread the alert opens, read when the bot asks: a routine run is over by release. */
  alertThread(bot: B, threadId: string): string;
  notifyQuestion(bot: B, target: string, question: string): void;
  /** Runs `post` now, or once the asking turn has replied. */
  whenSettled(botId: string, threadId: string, post: () => void, question: string, forum?: boolean): void;
  /** Forum posts that may answer a question the bot marked as a fact, sent to the bot while its card waits for the turn to settle; "" for none. */
  forum?(botId: string, threadId: string, question: string, choices: readonly string[]): string;
  /** The last text the bot's current turn in that thread wrote. */
  turnText?(botId: string, threadId: string): string | undefined;
}

export interface AskUserResult {
  status: number;
  body: { error: string } | { messageId: string; open?: string[] } | { held: true; open?: string[] } | { closed: boolean; settled?: Exclude<AskState["state"], "waiting"> } | { notice: string };
}

export function postAskUser<B extends Sender>(deps: AskUserDeps<B>, request: AskUserRequest): AskUserResult {
  const from = deps.bot(request.fromBotId);
  if (!from) return { status: 403, body: { error: "unknown sender" } };
  if (!request.fromThreadId) return { status: 400, body: { error: "no active thread" } };
  const owner = deps.conversation(from.id, request.fromThreadId);
  if (!owner) return { status: 403, body: { error: "source thread does not belong to sender" } };
  const question = request.question.trim().slice(0, ASK_USER_QUESTION_MAX);
  if (!question) return { status: 400, body: { error: "question required" } };
  const own = (message: Message) => (owner.group ? message.from?.botId === from.id : !message.from);
  if (request.close) {
    let settled: Exclude<AskState["state"], "waiting"> | undefined;
    const path = deps.activePath(request.fromThreadId);
    const closing: [Message, Message | null][] = [];
    for (const [message, state] of askStates(path)) {
      if (message.card!.subtitle.trim() !== question) continue;
      if (!own(message)) continue;
      if (state.state !== "waiting") {
        settled = state.state;
        continue;
      }
      if (request.withdrawn) {
        closing.push([message, null]);
        continue;
      }
      // a card closed with no message to file loses its answer at the next restart
      const source = chatAnswer(path, message, request.answer ?? "");
      if ("error" in source) return { status: 400, body: { error: source.error } };
      closing.push([message, source.by]);
    }
    let closed = deps.cancelHeld(from.id, request.fromThreadId, question);
    for (const [message, by] of closing) {
      const card = by ? { ...message.card!, answered: ANSWERED_IN_CHAT, answeredBy: by.id } : { ...message.card!, withdrawn: path.at(-1)!.id };
      closed = Boolean(deps.patchMessage(request.fromThreadId, message.id, { card })) || closed;
    }
    return { status: 200, body: closed || !settled ? { closed } : { closed, settled } };
  }
  const choices = askUserChoices(request.choices);
  const replaces = request.replaces?.trim();
  // listed so the bot sorts them now: only it or the person ever retires one
  const open: string[] = [];
  for (const [card, state] of askStates(deps.activePath(request.fromThreadId))) {
    const asked = card.card!.subtitle.trim();
    if (state.state === "waiting" && own(card) && asked !== question && asked !== replaces) open.push(asked);
  }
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
    card: { title: ASK_USER_TITLE, subtitle: question, options: choices, askUser: true, staysOpen: true },
  };
  if (replaces && replaces !== question) message.card!.replaces = replaces;
  // rooms attribute the question to the member who asked, like show_image
  if (owner.group) message.from = { botId: from.id, name: from.name, color: from.color };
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
    deps.notifyQuestion(from, target, question);
  }, question, Boolean(notice));
  if (notice) return { status: 200, body: { notice } };
  const also = open.length ? { open } : {};
  return posted ? { status: 201, body: { messageId: posted.id, ...also } } : { status: 202, body: { held: true, ...also } };
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** The one message from the person since `card` holding `words` as typed, or saying them outside a quotation when several hold them: what a close:true answered. */
function chatAnswer(path: readonly Message[], card: Message, words: string): { by: Message } | { error: string } {
  const said = flat(spoken(words));
  if (!said) return { error: "answer required: the person's exact words from the message that answered it" };
  const own = answerPrefix(card);
  const body = (row: Message) => {
    const text = row.text ?? "";
    return text.startsWith(own) ? text.slice(own.length) : text;
  };
  const replies = path.slice(path.indexOf(card) + 1).filter((row) => {
    const text = row.text ?? "";
    return answersQuestion(row) && (!row.answersCard || row.answersCard === card.id) && (!text.startsWith("Re: “") || text.startsWith(own));
  });
  // the words filing keeps, quote marks and labels aside, so a close never succeeds on words its pick drops
  const holding = replies.filter((row) => flat(spoken(cardAnswer(card, row).answer)).includes(said));
  const saying = holding.length > 1 ? holding.filter((row) => flat(body(row).split("\n").filter((line) => !QUOTED.test(line)).join("\n")).includes(said)) : holding;
  if (saying.length === 1) return { by: saying[0]! };
  if (!holding.length) return { error: "no message from the person since this question holds those words; copy them exactly as they typed them" };
  return { error: `${holding.length} messages since this question hold those words; pass more of the one that answered it` };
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

const isAskUserCard = (message: Message) => message.kind === "options" && Boolean(message.card?.askUser) && !message.card?.requestId;

/** The stored row of a question already answered, dismissed or closed: it takes no second answer, such as a tap from a screen that missed the close. */
export function settledAsk(messages: readonly Message[], messageId: string): Message | null {
  for (const [message, state] of askStates(messages)) if (message.id === messageId) return takesAnswer(state) ? null : message;
  return null;
}

/** The bot's notes on the person's message: an older ask_user card it closed unanswered, or every card still open when two or more wait. No `closerId`: a steer not yet in `messages`. */
export function closedAskNotes(messages: readonly Message[], text: string, closerId?: string, botId?: string): string[] {
  // ids are unique, and the closer is the newest line: read from the end
  const end = closerId === undefined ? messages.length : messages.findLastIndex((message) => message.id === closerId);
  if (end < 0 || (closerId !== undefined && !isSentByPerson(messages[end]!))) return [];
  return [...closedNote(messages, end, text, botId), ...openAsksNote(messages, end, text, botId)];
}

function closedNote(messages: readonly Message[], end: number, text: string, botId?: string): string[] {
  for (let i = end - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (isSentByPerson(message)) return [];
    if (!isAskUserCard(message)) continue;
    const card = message.card!;
    // a tapped choice can arrive before its answered patch
    if (card.answered || card.dismissed || card.options.includes(text.trim())) return [];
    if ((botId && message.from?.botId !== botId) || card.staysOpen) return [];
    return [`[Your question card ("${replyExcerpt(card.subtitle, CLOSED_QUESTION_CHARS)}") closed unanswered when they typed their latest message. It is gone from their screen; if you still need it, ask again.]`];
  }
  return [];
}

// full questions, not excerpts: closing one needs its exact text
function openAsksNote(messages: readonly Message[], end: number, text: string, botId?: string): string[] {
  const typed: Message = { id: "", at: 0, role: "user", kind: "text", text };
  const states = [...askStates(messages, end, typed)];
  // `by` is the row itself, so identity marks what the typed message answered
  if (states.some(([, state]) => state.state === "answered" && state.by === typed)) return [];
  const open = states.filter(([card, state]) => state.state === "waiting" && (!botId || card.from?.botId === botId)).map(([card]) => `"${card.card!.subtitle.trim()}"`);
  if (open.length < 2) return [];
  return [`[${open.length} of your question cards are still open: ${open.join("; ")}. If their latest message answers one in their own words, close that card with ask_user close:true, its exact question text and their exact words as answer.]`];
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

/** Files a question card a newer one followed unanswered on its thread's asks list, and closes it once answered. `update` saves what `change` returns; null saves nothing. */
export function watchSkippedQuestions(
  store: Pick<Store, "onChange" | "activePath" | "importingSync">,
  update: (threadId: string, change: (book: AskBook | undefined) => SavedAsks | null) => void,
  now = Date.now,
): void {
  const answered = (book: AskBook | undefined, asks: TaskAsk[] | null): SavedAsks | null => asks && { asks, lastAskId: lastAskIdOf(book) };
  // the row is filed by words: a room peer still waiting on the same words keeps it
  const askedElsewhere = (states: Map<Message, AskState>, question: string) => [...states].some(([card, state]) => state.state === "waiting" && card.card!.subtitle.trim() === question.trim());
  store.onChange((change) => {
    if (store.importingSync) return;
    if (change.type === "message" && !change.imported && isAskUserCard(change.message)) {
      const path = store.activePath(change.threadId);
      const before = path.at(-1)?.id === change.message.id ? path.slice(0, -1) : path;
      const replaces = change.message.card!.replaces;
      const states = replaces ? askStates(before, before.length, change.message) : undefined;
      const replaced = states && [...states].find(([card, state]) => state.state === "replaced" && card.card!.subtitle.trim() === replaces)?.[0];
      const skipped = skippedQuestion(before, change.message);
      const card = skipped === replaced ? undefined : skipped?.card;
      if (card) update(change.threadId, (book) => addQuestionAsk(book, card.subtitle, card.options, now()));
      if (replaced && !askedElsewhere(states!, replaced.card!.subtitle)) update(change.threadId, (book) => answered(book, answerQuestionAsk(book?.asks, replaced.card!.subtitle, replaced.at, now())));
    } else if (change.type === "message" && !change.imported && isSentByPerson(change.message)) {
      // a typed answer leaves no patch; only a thread with a filed question pays for the walk
      update(change.threadId, (book) => {
        const asks = book?.asks;
        if (!asks?.some((ask) => ask.kind === "question" && isOpenAsk(ask))) return null;
        const path = store.activePath(change.threadId);
        for (const [card, state] of askStates(path.at(-1)?.id === change.message.id ? path : [...path, change.message])) {
          if (state.state === "answered" && state.by?.id === change.message.id) return answered(book, answerQuestionAsk(asks, card.card!.subtitle, card.at, now()));
        }
        return null;
      });
    } else if (change.type === "message.patch" && isAskUserCard(change.message) && (change.message.card!.answered || change.message.card!.withdrawn)) {
      // a card-typed answer can land just after its message filed the card as skipped
      const { card, at } = change.message;
      if (!card!.answered && askedElsewhere(askStates(store.activePath(change.threadId)), card!.subtitle)) return;
      update(change.threadId, (book) => answered(book, answerQuestionAsk(book?.asks, card!.subtitle, at, now())));
    }
  });
}
