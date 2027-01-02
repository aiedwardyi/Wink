// Where a command try is saved. A group reply runs under its own slot id, which no bot's chat has, so its bot and chat come from that reply.
import { isHostedThread } from "./rooms/guards.ts";
import type { Store } from "./store.ts";

/** The bot and chat a command try in this thread is saved under; none for a thread with no bot, or in a hosted group, whose command tries are never kept. */
export function commandTryChat(store: Pick<Store, "botByThread" | "groupByThread">, room: { bot: { id: string }; threadId: string } | undefined, threadId: string) {
  const chat = room?.threadId ?? threadId;
  const bot = isHostedThread(store, chat) ? undefined : room?.bot.id ?? store.botByThread(threadId)?.id;
  return bot ? { bot, chat } : undefined;
}
