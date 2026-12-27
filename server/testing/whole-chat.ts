// What a turn's start reads its chat through, for tests that run a slice of index.ts.
import type { promptChat } from "../prompt-chat.ts";
import type { Message, Store } from "../store.ts";

type PromptChat = Awaited<ReturnType<typeof promptChat>>;

/** A chat that is in memory. */
export function wholeChat(store: { activePath(threadId: string): Message[]; messagesFor(threadId: string): Message[] }, threadId: string): PromptChat {
  const path = () => store.activePath(threadId);
  const nothing = async () => {};
  return { path, all: () => store.messagesFor(threadId), whole: nothing, recheck: nothing, partial: () => false, at: (rows) => path()[rows.length - 1] };
}

/** promptChat with the test's own load. */
export const loadsWhole = (load: (store: Store, threadId: string) => Promise<void>): typeof promptChat => async (store, threadId, _turn, told) => {
  if (!store.loaded(threadId)) await load(store, threadId);
  told(store.activePath(threadId));
  return wholeChat(store, threadId);
};
