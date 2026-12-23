import { useCallback, useLayoutEffect, useReducer, useRef, type RefObject } from "react";
import { answersQuestion, isAskUserCard } from "../../shared/open-question";
import { askUserStatus } from "@/lib/open-question";
import type { AppState, Message } from "./store-types";

type Alert = { threadId: string; cardId: string; show: () => void };

const indexes = new WeakMap<readonly Message[], { cards: Map<string, Message>; linked: Set<string> }>();

function questionIndex(messages: readonly Message[]) {
  const known = indexes.get(messages);
  if (known) return known;
  const cards = new Map<string, Message>();
  const linked = new Set<string>();
  for (const row of messages) {
    if (isAskUserCard(row)) cards.set(row.id, row);
    if (row.answersCard && answersQuestion(row)) linked.add(row.answersCard);
  }
  const index = { cards, linked };
  indexes.set(messages, index);
  return index;
}

// A snapshot and its buffered patches can still be in the same React batch as the alert.
export function useGroupQuestionAlerts(state: RefObject<AppState>) {
  const pending = useRef<Alert[]>([]);
  const [batch, commit] = useReducer(n => n + 1, 0);
  useLayoutEffect(() => {
    for (const { threadId, cardId, show } of pending.current.splice(0)) {
      const group = state.current.groups.find(g => g.threadId === threadId);
      if (group) {
        const { cards, linked } = questionIndex(group.messages);
        const card = cards.get(cardId);
        if (card) {
          if (askUserStatus(group.messages, card, null, group.hasMore).state !== "waiting") continue;
        } else if (linked.has(cardId)) continue;
      }
      show();
    }
  }, [batch, state]);
  return useCallback((alert: Alert) => {
    pending.current.push(alert);
    commit();
  }, []);
}
