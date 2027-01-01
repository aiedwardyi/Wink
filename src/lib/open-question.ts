// A bot's ask_user question stays open until the person answers it (a tapped
// choice, or typing to a pinned question without choices) or dismisses it.
import type { Message } from "@/state/store";
import { streamAnchor } from "./send-accept";
import { isShownMessage } from "./shown-message";
import { hasLanded, onStartPhone, questionsHere, startFlow } from "./start-flow";
import { isVoiceLine, wasTyped } from "../../shared/live-call";
import { askStates, currentAlarm, isAskUserCard, isOpenRequest, isSentByPerson, passesAlarm, selectedAskStates, type AskState } from "../../shared/open-question";

export { ANSWERED_IN_CHAT, shownAnswer } from "../../shared/open-question";
export { isAskUserCard, isSentByPerson };

export interface NeedsYou {
  /** The chat's newest open ask_user card, if any. */
  question: Message | null;
  /** Every ask_user card still waiting, oldest first. */
  questions: readonly Message[];
  /** An approval or engine question card is still open. */
  request: boolean;
  requests?: readonly Message[];
}

/** A chat as it opened: question cards scrolled in above `pageHead` never pin or glow, however far back the person reads. */
export interface OpenedChat {
  messages: readonly Message[];
  activeLeafId?: string | null;
  earlierRequests?: readonly Message[];
  routines?: readonly { id: string; updatedAt: number }[];
  pageHead?: string;
  pageLines?: readonly string[];
  hasMore?: boolean;
}

const NONE: NeedsYou = { question: null, questions: [], request: false, requests: [] };
const cache = new WeakMap<readonly Message[], Omit<OpenedChat, "messages"> & { result: NeedsYou }>();
const indexed = new WeakMap<readonly Message[], readonly Message[]>();

export function updateOpenRequests(before: readonly Message[], after: readonly Message[], changed: Message) {
  const known = indexed.get(before);
  if (known) indexed.set(after, [...known.filter(row => row.id !== changed.id), ...(isOpenRequest(changed) ? [changed] : [])]);
}

/** What in this chat is waiting on the person, memoized per message array. */
export function needsYou(chat: OpenedChat): NeedsYou {
  const { messages, earlierRequests, routines, pageHead, pageLines, hasMore = false } = chat;
  // A group task snapshot's leaf stays behind when the room appends a reply.
  const activeLeafId = "memberIds" in chat ? undefined : chat.activeLeafId;
  if (!messages.length) return NONE;
  const cached = cache.get(messages);
  if (cached && cached.activeLeafId === activeLeafId && cached.routines === routines && cached.earlierRequests === earlierRequests
    && cached.pageHead === pageHead && cached.pageLines === pageLines && cached.hasMore === hasMore) return cached.result;
  const head = pageHead ? messages.findIndex((message) => message.id === pageHead) : -1;
  const { states } = questionStates(messages, activeLeafId, hasMore);
  const lines = pageLines && new Set(pageLines);
  const questions = messages.filter((row, i) => (i >= head || lines?.has(row.id)) && states.get(row.id)?.state === "waiting");
  let requests: Message[] | undefined;
  if (head >= 0 || earlierRequests?.length || messages.some(row => row.card?.routineRequest)) {
    const carried = earlierRequests?.map(card => messages.find(row => row.id === card.id) ?? card).filter(isOpenRequest) ?? [];
    requests = carried.concat(messages.filter((row, i) => (i >= head || lines?.has(row.id)) && row.card?.requestId
      && isOpenRequest(row) && !earlierRequests?.some(card => card.id === row.id)));
    if (requests.some(row => row.card?.routineRequest)) {
      const path = activeLeafId ? walkVisible(messages, activeLeafId, hasMore) : messages;
      const last = path.findLastIndex(row => passesAlarm(row));
      requests = requests.filter(row => !row.card?.routineRequest || ((last < 0 || path.indexOf(row) > last) && currentAlarm(row, path, routines)));
    }
  }
  const question = questions.at(-1) ?? null;
  const known = requests ?? indexed.get(messages);
  const request = known ? known.length > 0 : messages.some(row => row.card?.requestId && isOpenRequest(row));
  const result = question || request ? { question, questions, request, requests } : NONE;
  cache.set(messages, { activeLeafId, pageHead, earlierRequests, routines, pageLines, hasMore, result });
  return result;
}

export function openQuestion(chat: OpenedChat): Message | null {
  return needsYou(chat).question;
}

export function openQuestions(chat: OpenedChat): readonly Message[] {
  return needsYou(chat).questions;
}

export function visibleRequests(chat: OpenedChat, visible?: readonly Message[]) {
  const { messages, earlierRequests } = chat;
  const { requests, request } = needsYou(chat);
  if (!request) return [];
  if (requests) return visible && visible !== messages ? requests.filter(row => visible.includes(row) || earlierRequests?.some(card => card.id === row.id)) : requests;
  if (visible) return visible.filter(row => row.card?.requestId && isOpenRequest(row));
  if (!indexed.has(messages)) indexed.set(messages, messages.filter(isOpenRequest));
  return indexed.get(messages)!;
}

/** The question pinned above the composer. `visible` is the shown branch,
 * where an approval waits; the question comes from the whole chat. */
export function pinnedQuestion(chat: OpenedChat, visible: readonly Message[] = chat.messages): Message | null {
  return visibleRequests(chat, visible).some(row => row.card?.tool) ? null : openQuestion(chat);
}

/** The chat moved on from `question`: the person sent a message after it (a queued line landing by itself is not one), or its asker replied. */
export function chatMovedOn(messages: readonly Message[], question: Message): boolean {
  const at = messages.indexOf(question);
  const asker = question.from?.botId;
  return at >= 0 && messages.slice(at + 1).some((message) =>
    message.role === "bot"
      ? message.kind === "text" && message.from?.botId === asker && isShownMessage(message) && !isVoiceLine(message)
      : wasTyped(message) && isSentByPerson(message) && !message.queueId);
}

/** Where a tap on the open question lands: the text of the turn that asked the pinned one, paged in when older than the loaded tail, else the question's own record. */
export function questionJumpId(messages: readonly Message[], question: Message, pinned: Message | null, hasMore = false): string | null {
  const id = question.id === pinned?.id ? question.card?.replyId : undefined;
  const reply = id ? messages.find((message) => message.id === id) : undefined;
  if (id && (reply ? isShownMessage(reply) : hasMore)) return id;
  return messages.some((message) => message.id === question.id) ? question.id : null;
}

/** True when a sidebar row for this chat should glow. */
export function chatNeedsYou(chat: OpenedChat & { threadId?: string }, routines = chat.routines): boolean {
  const { questions, request } = needsYou({ ...chat, routines });
  return request || questionsHere(startFlow(chat.threadId ?? ""), hasLanded(chat.threadId ?? "") && onStartPhone(), questions, chat.messages).here.length > 0;
}

export type AskUserStatus = Exclude<AskState, { state: "answered" }> | { state: "answered"; reply: string };

export function walkVisible(messages: readonly Message[], leafId: string, hasMore: boolean): Message[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  // a paged leaf lives on an older page; the loaded rows may be another branch
  if (!byId.has(leafId)) return hasMore ? [] : messages.slice();
  const path: Message[] = [];
  const seen = new Set<string>();
  let cur = byId.get(leafId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.push(cur);
    // A send receipt can beat the saved reply. Follow the line the person saw until its parent arrives.
    cur = cur.parentId ? byId.get(cur.parentId) ?? byId.get(streamAnchor(cur.sentAfterId)?.tail ?? "") : undefined;
  }
  return path.reverse();
}

const statuses = new WeakMap<readonly Message[], { leaf?: string | null; cut: boolean; states: Map<string, AskState>; discarded: Map<string, Message[]> }>();

function questionStates(messages: readonly Message[], leaf?: string | null, cut = false) {
  const cached = statuses.get(messages);
  if (cached?.cut === cut && cached.leaf === leaf) return cached;
  const path = leaf && messages.some(isAskUserCard) ? walkVisible(messages, leaf, cut) : undefined;
  const { states, discarded } = selectedAskStates(messages, path, cut);
  const result = { leaf, cut, discarded, states: new Map([...states].map(([card, state]) => [card.id, state])) };
  statuses.set(messages, result);
  return result;
}

/** How a marked card reads in the transcript. */
export function askUserStatus(messages: readonly Message[], message: Message, leaf: string | null = messages.at(-1)?.id ?? null, cut = false): AskUserStatus {
  const status = questionStates(messages, leaf, cut).states.get(message.id) ?? askStates([message]).get(message)!;
  return status.state === "answered" ? { state: "answered", reply: status.reply } : status;
}

/** False only for an ask_user card that already settled, so a stale tap cannot answer it again. */
export function canAnswerCard(messages: readonly Message[], messageId: string): boolean {
  const message = messages.find((candidate) => candidate.id === messageId);
  return !message || !isAskUserCard(message) || askUserStatus(messages, message, null).state === "waiting";
}

export function canAnswerBotCard(chat: OpenedChat, messageId: string, view?: readonly Message[]): boolean {
  const loaded = chat.messages.find((row) => row.id === messageId);
  const asked = loaded ?? (chat.hasMore && view?.find((row) => row.id === messageId));
  if (!asked || asked.kind !== "options" || !asked.card || asked.card.dismissed) return false;
  if (!isAskUserCard(asked)) return !asked.card.answered;
  if (loaded) return questionStates(chat.messages, chat.activeLeafId, chat.hasMore).states.get(messageId)?.state === "waiting";
  return !chat.messages.some((row) => row.answersCard === messageId) && canAnswerCard(view!, messageId);
}

export type CardAnswerGate = ReturnType<typeof createCardAnswerGate>;

/** Synchronous per-card gate so rapid taps send only the first answer while it is in flight and once accepted. */
export function createCardAnswerGate() {
  const locked = new Map<string, { sendId?: string; replyId?: string; queueId?: string; cancelled?: string; reopen?: () => void }>();
  const key = (threadId: string, messageId: string) => `${threadId}\n${messageId}`;
  return {
    claim: (threadId: string, messageId: string, chat?: OpenedChat) => {
      const id = key(threadId, messageId);
      const prior = locked.get(id);
      if (prior) {
        const discarded = chat && questionStates(chat.messages, chat.activeLeafId, chat.hasMore).discarded.get(messageId);
        if (!discarded?.some(row => row.id === prior.replyId || (prior.sendId && row.sendId === prior.sendId) || (prior.queueId && row.queueId === prior.queueId))) return false;
      }
      locked.set(id, {});
      return true;
    },
    accepted(threadId: string, messageId: string, sendId: string, replyId?: string) {
      const claim = locked.get(key(threadId, messageId));
      if (claim) Object.assign(claim, { sendId, replyId });
    },
    queued(threadId: string, messageId: string, queueId: string, reopen: () => void) {
      const claim = locked.get(key(threadId, messageId));
      if (!claim) return;
      if (claim.cancelled === queueId) reopen();
      else Object.assign(claim, { queueId, reopen });
    },
    beforeSnapshot() {
      // A snapshot already in flight when a receipt arrives cannot confirm its cancellation.
      const receipts = new Map([...locked].filter(([, claim]) => claim.queueId));
      return (chat: OpenedChat & { threadId: string }, queued: readonly { queueId: string; answersCard?: string }[]) => {
        if (!receipts.size) return;
        for (const row of chat.messages) {
          if (!isAskUserCard(row)) continue;
          const id = key(chat.threadId, row.id);
          const claim = receipts.get(id);
          if (!claim || locked.get(id) !== claim) continue;
          if (queued.some(send => send.queueId === claim.queueId || send.answersCard === row.id)) continue;
          if (canAnswerBotCard(chat, row.id)) locked.delete(id);
        }
      };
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
  routines?: OpenedChat["routines"],
): boolean {
  for (const chat of chats) {
    if (chat.id !== exceptId && !chat.hidden && chatNeedsYou(chat, routines)) return true;
  }
  return false;
}
