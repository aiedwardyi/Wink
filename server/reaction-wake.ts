import { markKey } from "../shared/reactions.ts";
import { ownerChats } from "./one-mind.ts";
import type { BotRecord, Message, Store } from "./store.ts";

export const REACTION_WAKE_PROMPT = "The user reacted to your reply.";

/** The owner's 1:1 chats, where a 👎 starts a turn and the system prompt says to ask once; `sideThreads` holds routine runs and joined rooms' tasks. */
export const wakesOnThumbsDown = (bot: Pick<BotRecord, "threadId" | "tasks">, threadId: string, sideThreads: ReadonlySet<string>) =>
  ownerChats(bot, sideThreads).includes(threadId);

export interface ReactionWakeDeps {
  store: Pick<Store, "activePath" | "botByThread" | "taskByThread">;
  sideThreads(): ReadonlySet<string>;
  busy(botId: string, threadId: string): boolean;
  wake(botId: string, threadId: string, messageId: string): void;
}

/** A user 👎 on a bot reply in an idle 1:1 chat starts one turn; the mark rides that turn's prompt like any other. */
export function createReactionWake(deps: ReactionWakeDeps) {
  return (threadId: string, message: Message, emoji: string, by: string): void => {
    if (emoji !== "👎" || by !== "user" || message.role !== "bot" || message.kind !== "text") return;
    if (!message.reactions?.some((reaction) => reaction.emoji === emoji && reaction.by === by)) return;
    const bot = deps.store.botByThread(threadId);
    if (!bot || !wakesOnThumbsDown(bot, threadId, deps.sideThreads()) || deps.busy(bot.id, threadId)) return;
    // a stale client can mark a reply off the shown branch, which no prompt carries
    if (!deps.store.activePath(threadId).some((row) => row.id === message.id)) return;
    // only a mark the last turn already carried stays quiet: re-adding 👎 after a turn is fresh feedback
    if (deps.store.taskByThread(bot.id, threadId)?.reactionsDelivered?.includes(markKey(message, { emoji, by }))) return;
    deps.wake(bot.id, threadId, message.id);
  };
}
