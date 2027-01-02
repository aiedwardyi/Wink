import { useCallback, useLayoutEffect, useReducer, useRef } from "react";
import { answersQuestion, isAskUserCard, isOpenRequest } from "../../shared/open-question";
import { askUserStatus } from "@/lib/open-question";
import type { AppState, Message } from "./store-types";

const indexes = new WeakMap<readonly Message[], { cards: Map<string, Message>; linked: Set<string> }>();

function questionIndex(messages: readonly Message[]) {
  const known = indexes.get(messages);
  if (known) return known;
  const cards = new Map<string, Message>();
  const linked = new Set<string>();
  for (const row of messages) {
    if (isAskUserCard(row) || row.card?.requestId) cards.set(row.id, row);
    if (row.answersCard && answersQuestion(row)) linked.add(row.answersCard);
  }
  const index = { cards, linked };
  indexes.set(messages, index);
  return index;
}

export function questionWaiting(state: AppState, threadId: string, cardId: string) {
  const group = state.groups.find(g => g.threadId === threadId);
  const bot = group ? undefined : state.bots.find(b => b.threadId === threadId);
  const chat = group ?? bot;
  if (!chat) return true;
  const { cards, linked } = questionIndex(chat.messages);
  const card = cards.get(cardId);
  if (card?.card?.requestId) return isOpenRequest(card);
  return card ? askUserStatus(chat.messages, card, bot?.activeLeafId ?? null, chat.hasMore).state === "waiting" : !linked.has(cardId);
}

// A snapshot and its buffered patches can still be in the same React batch as the alert.
export function usePendingAlerts() {
  const pending = useRef<Array<() => void>>([]);
  const [batch, commit] = useReducer(n => n + 1, 0);
  useLayoutEffect(() => {
    for (const show of pending.current.splice(0)) show();
  }, [batch]);
  return useCallback((alert: () => void) => {
    pending.current.push(alert);
    commit();
  }, []);
}
