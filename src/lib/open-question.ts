// A bot's ask_user question stays open until the person answers it (a tapped
// choice, or typing to a pinned question without choices) or dismisses it.
// Nothing extra is stored: the state is derived from the transcript, so the
// sidebar glow, the pin over the composer and the inline record can never disagree.
import type { Message } from "@/state/store";
import { isShownMessage } from "./shown-message";
import { askStates, isAskUserCard, isOpenRequest, isSentByPerson, threadAskStates, type AskState } from "../../shared/open-question";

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
}

const NONE: NeedsYou = { question: null, questions: [], request: false };
const cache = new WeakMap<readonly Message[], { head?: string; more: boolean; result: NeedsYou }>();
const requests = new WeakMap<readonly Message[], readonly Message[]>();

/** Only People and Workers need every request. Other readers stop at the first. */
export function openRequests(messages: readonly Message[]): readonly Message[] {
  const known = requests.get(messages);
  if (known) return known;
  const open = messages.filter(isOpenRequest);
  requests.set(messages, open);
  return open;
}

/** Carry a pane's request list across a single append or replacement. Snapshots and paging get a fresh lookup. */
export function updateOpenRequests(before: readonly Message[], after: readonly Message[], changed: Message) {
  const known = requests.get(before);
  if (!known) return;
  const next = known.filter(request => request.id !== changed.id);
  if (isOpenRequest(changed)) next.push(changed);
  requests.set(after, next);
}

/** What in this chat is waiting on the person, memoized per message array. */
export function needsYou({ messages, pageHead, hasMore = false }: OpenedChat): NeedsYou {
  if (!messages.length) return NONE;
  const cached = cache.get(messages);
  if (cached && cached.head === pageHead && cached.more === hasMore) return cached.result;
  const head = pageHead ? messages.findIndex((message) => message.id === pageHead) : -1;
  const states = questionStates(messages, hasMore);
  const questions = messages.filter((row, i) => i >= head && states.get(row.id)?.state === "waiting");
  const question = questions.at(-1) ?? null;
  const indexed = requests.get(messages);
  const request = indexed ? indexed.length > 0 : messages.some(isOpenRequest);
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
  return visible.some(isOpenApproval) ? null : openQuestion(chat);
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

const statuses = new WeakMap<readonly Message[], { cut: boolean; states: Map<string, AskState> }>();

function questionStates(messages: readonly Message[], cut = false) {
  const cached = statuses.get(messages);
  if (cached?.cut === cut) return cached.states;
  const states = new Map([...threadAskStates(messages, cut)].map(([card, state]) => [card.id, state]));
  statuses.set(messages, { cut, states });
  return states;
}

/** How a marked card reads in the transcript. */
export function askUserStatus(messages: readonly Message[], message: Message): AskUserStatus {
  const status = questionStates(messages).get(message.id) ?? askStates([message]).get(message)!;
  return status.state === "answered" ? { state: "answered", reply: status.reply } : status;
}

/** False only for an ask_user card that already settled, so a stale tap cannot answer it again. */
export function canAnswerCard(messages: readonly Message[], messageId: string): boolean {
  const message = messages.find((candidate) => candidate.id === messageId);
  return !message || !isAskUserCard(message) || askUserStatus(messages, message).state === "waiting";
}

export function canAnswerBotCard(chat: OpenedChat, messageId: string, view?: readonly Message[]): boolean {
  const loaded = chat.messages.find((row) => row.id === messageId);
  const asked = loaded ?? (chat.hasMore && view?.find((row) => row.id === messageId));
  if (!asked || asked.kind !== "options" || !asked.card || asked.card.answered || asked.card.dismissed) return false;
  if (!isAskUserCard(asked)) return true;
  if (loaded) return questionStates(chat.messages, chat.hasMore).get(messageId)?.state === "waiting";
  return !chat.messages.some((row) => row.answersCard === messageId) && canAnswerCard(view!, messageId);
}

export type CardAnswerGate = ReturnType<typeof createCardAnswerGate>;

/** Synchronous per-card gate so rapid taps send only the first answer while it is in flight and once accepted. */
export function createCardAnswerGate() {
  const locked = new Map<string, { queueId?: string; cancelled?: string; reopen?: () => void }>();
  const key = (threadId: string, messageId: string) => `${threadId}\n${messageId}`;
  return {
    claim: (threadId: string, messageId: string) => {
      const id = key(threadId, messageId);
      if (locked.has(id)) return false;
      locked.set(id, {});
      return true;
    },
    queued(threadId: string, messageId: string, queueId: string, reopen: () => void) {
      const claim = locked.get(key(threadId, messageId));
      if (!claim) return;
      if (claim.cancelled === queueId) reopen();
      else Object.assign(claim, { queueId, reopen });
    },
    cancel({ threadId, answersCard, queueId }: { threadId: string; answersCard?: string; queueId: string }) {
      const claim = answersCard && locked.get(key(threadId, answersCard));
      if (!claim) return;
      // Stop can reach this window before the queued POST receipt.
      if (!claim.queueId) claim.cancelled = queueId;
      else if (claim.queueId === queueId) claim.reopen?.();
    },
    release: (threadId: string, messageId: string) => {
      locked.delete(key(threadId, messageId));
    },
  };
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
