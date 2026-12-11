// A bot's ask_user question stays open until the person answers it (a tapped
// choice, or typing to a pinned question without choices) or dismisses it.
// Nothing extra is stored: the state is derived from the transcript, so the
// sidebar glow, the pin over the composer and the inline record can never disagree.
import type { Message } from "@/state/store";
import { isShownMessage } from "./shown-message";
import { answerPrefix, answerText, askStates, isAskUserCard, isOpenRequest, isSentByPerson, type AskState } from "../../shared/open-question";
import type { ThreadFacts } from "../../shared/thread-facts";
import { factOr } from "./thread-facts";

export { ANSWERED_IN_CHAT, shownAnswer } from "../../shared/open-question";
export { isAskUserCard, isSentByPerson };

export interface NeedsYou {
  /** The chat's newest open ask_user card, if any. */
  question: Message | null;
  /** Every ask_user card still waiting, oldest first. */
  questions: readonly Message[];
  /** An approval or engine question card is still open. */
  request: boolean;
}

/** A chat as it opened: question cards scrolled in above `pageHead` never pin or glow, however far back the person reads. */
export interface OpenedChat {
  messages: readonly Message[];
  pageHead?: string;
  hasMore?: boolean;
  facts?: ThreadFacts<Message>;
}

const NONE: NeedsYou = { question: null, questions: [], request: false };
const cache = new WeakMap<readonly Message[], { head?: string; more: boolean; result: NeedsYou }>();

/** What in this chat is waiting on the person, memoized per message array. */
export function needsYou(chat: OpenedChat): NeedsYou {
  return factOr(chat, (facts) => ({ questions: facts.questions, question: facts.questions.at(-1) ?? null, request: facts.hasRequest }), () => deriveNeedsYou(chat));
}

function deriveNeedsYou({ messages, pageHead, hasMore = false }: OpenedChat): NeedsYou {
  if (!messages.length) return NONE;
  const cached = cache.get(messages);
  if (cached && cached.head === pageHead && cached.more === hasMore) return cached.result;
  const head = pageHead ? messages.findIndex((message) => message.id === pageHead) : -1;
  const rows = head > 0 ? messages.slice(head) : messages;
  const questions = [...askStates(rows, rows.length, undefined, head > 0 || hasMore)].flatMap(([card, status]) => (status.state === "waiting" ? [card] : []));
  const question = questions.at(-1) ?? null;
  const request = messages.some(isOpenRequest);
  const result = question || request ? { question, questions, request } : NONE;
  cache.set(messages, { head: pageHead, more: hasMore, result });
  return result;
}

export function openQuestion(chat: OpenedChat): Message | null {
  return needsYou(chat).question;
}

export function openQuestions(chat: OpenedChat): readonly Message[] {
  return needsYou(chat).questions;
}

/** An open permission ask: it takes the composer over, so it hides the pin. */
function isOpenApproval(message: Message): boolean {
  return isOpenRequest(message) && Boolean(message.card?.tool);
}

/** The question pinned above the composer. `visible` is the shown branch,
 * where an approval waits; the question comes from the whole chat. */
export function pinnedQuestion(chat: OpenedChat, visible: readonly Message[] = chat.messages): Message | null {
  return factOr(chat, (facts) => facts.requests, () => visible).some(isOpenApproval) ? null : openQuestion(chat);
}

/** The chat moved on from `question`: the person sent a message after it (a queued line landing by itself is not one), or its asker replied. */
export function chatMovedOn(messages: readonly Message[], question: Message): boolean {
  const at = messages.indexOf(question);
  const asker = question.from?.botId;
  return at >= 0 && messages.slice(at + 1).some((message) =>
    message.role === "bot"
      ? message.kind === "text" && message.from?.botId === asker && isShownMessage(message)
      : isSentByPerson(message) && !message.queueId);
}

/** Where a tap on the open question lands: its own record once the pin no longer hides it, else the text of the turn that asked it, paged in when older than the loaded tail. */
export function questionJumpId(messages: readonly Message[], question: Message, pinned: Message | null, hasMore = false): string | null {
  if (question.id !== pinned?.id) return messages.some((message) => message.id === question.id) ? question.id : null;
  const id = question.card?.replyId;
  const reply = id ? messages.find((message) => message.id === id) : undefined;
  if (reply) return isShownMessage(reply) ? reply.id : null;
  return id && hasMore ? id : null;
}

/** True when a sidebar row for this chat should glow. */
export function chatNeedsYou(chat: OpenedChat): boolean {
  const state = needsYou(chat);
  return Boolean(state.question) || state.request;
}

export type AskUserStatus = Exclude<AskState, { state: "answered" }> | { state: "answered"; reply: string };

const statuses = new WeakMap<readonly Message[], Map<string, AskState>>();

/** How a marked card reads in the transcript. */
export function askUserStatus(messages: readonly Message[], message: Message, facts?: ThreadFacts<Message>): AskUserStatus {
  const known = facts?.questionStatuses[message.id];
  if (known) return known;
  let states = statuses.get(messages);
  if (!states) statuses.set(messages, (states = new Map([...askStates(messages)].map(([card, state]) => [card.id, state]))));
  const status = states.get(message.id) ?? askStates([message]).get(message)!;
  return status.state === "answered" ? { state: "answered", reply: status.reply } : status;
}

/** False only for an ask_user card that already settled, so a stale tap cannot answer it again. */
export function canAnswerCard(messages: readonly Message[], messageId: string): boolean {
  const message = messages.find((candidate) => candidate.id === messageId);
  return !message || !isAskUserCard(message) || askUserStatus(messages, message).state === "waiting";
}

export function questionRow(chat: OpenedChat, id: string): Message | undefined {
  return chat.messages.find((row) => row.id === id) ?? chat.facts?.questions.find((row) => row.id === id) ?? chat.facts?.requests.find((row) => row.id === id);
}

export function answerInChat(chat: OpenedChat, question: Message, answer: string): string {
  return factOr(chat, (facts) => facts.latestQuestionId === question.id ? answer : `${answerPrefix(question)}${answer}`, () => answerText(chat.messages, question, answer));
}

/** For the control hiding the rows (drawer button, collapsed sidebar or
 * section): does any chat other than the open one need the person? */
export function anyChatNeedsYou(
  chats: Iterable<OpenedChat & { id: string; hidden?: boolean }>,
  exceptId?: string,
): boolean {
  for (const chat of chats) {
    if (chat.id !== exceptId && !chat.hidden && chatNeedsYou(chat)) return true;
  }
  return false;
}
