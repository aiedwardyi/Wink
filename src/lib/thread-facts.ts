import type { Message } from "@/state/store-types";
import type { ThreadFacts } from "../../shared/thread-facts";

export function factOr<T>(chat: { facts?: ThreadFacts<Message> } | null | undefined, select: (facts: ThreadFacts<Message>) => T, derive: () => T): T {
  return chat?.facts ? select(chat.facts) : derive();
}
