import type { Message } from "@/state/store-types";
import type { ThreadFacts } from "../../shared/thread-facts";

export function factOr<T>(chat: { facts?: ThreadFacts<Message> } | null | undefined, select: (facts: ThreadFacts<Message>) => T, derive: () => T): T {
  return chat?.facts ? select(chat.facts) : derive();
}

/** The opening tail can consist entirely of hidden replies. Keep its actual
 * ancestry and cursor, and give the transcript the last readable line. */
export function withLastShown(rows: Message[], lastShown: Message | undefined, renders: (row: Message) => boolean): Message[] {
  return lastShown && !rows.some((row) => row.id === lastShown.id || renders(row)) ? [lastShown, ...rows] : rows;
}

export function promptForAnswer(rows: readonly Message[], answerId: string | undefined, facts?: ThreadFacts<Message>): Message | undefined {
  if (!answerId) return undefined;
  if (facts?.answeredPrompt?.answerId === answerId) return facts.answeredPrompt.prompt;
  const at = rows.findIndex((row) => row.id === answerId);
  return at < 0 ? undefined : rows.slice(0, at).findLast((row) => row.role === "user" && row.kind === "text");
}
