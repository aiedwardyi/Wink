import { isUnreadReply, unreadReplyCountBack } from "../../shared/thread-facts";
import { listedGroups } from "./sidebar-order";
import type { Message } from "../state/store-types";
import type { ThreadFacts } from "../../shared/thread-facts";
import { factOr } from "./thread-facts";

type CountedRoom = { dm?: boolean; unread?: boolean; hosted?: { roomId: string }; readAt?: number; messages?: ReadonlyArray<Message>; facts?: ThreadFacts<Message> };
type CountedJoinedRoom = { roomId: string; unread?: number };

export function unreadConversationCount(
  bots: Array<{ hidden?: boolean; unread?: boolean }>,
  groups: Array<CountedRoom>,
  joined: ReadonlyArray<CountedJoinedRoom> = [],
): number {
  return bots.filter((bot) => !bot.hidden && bot.unread).length
    + listedGroups(groups).reduce((count, group) => count + (group.hosted ? unreadChatCount(group) : Number(Boolean(group.unread))), 0)
    + joined.reduce((count, room) => count + (room.unread ?? 0), 0);
}

/** Unread count for the collapsed sidebar's reopen button: the open conversation never counts. */
export function collapsedUnreadCount(
  bots: Array<{ id: string; hidden?: boolean; unread?: boolean }>,
  groups: Array<CountedRoom & { id: string }>,
  currentId: string,
  joined: ReadonlyArray<CountedJoinedRoom> = [],
): number {
  return unreadConversationCount(
    bots.filter((bot) => bot.id !== currentId),
    groups.filter((group) => group.id !== currentId),
    joined.filter((room) => `joined:${room.roomId}` !== currentId),
  );
}

export const unreadReplyCount = unreadReplyCountBack;
type CountedMessage = Parameters<typeof isUnreadReply>[0];

export function unreadChatCount(chat: CountedRoom, messages: ReadonlyArray<Message> = chat.messages ?? []): number {
  if (!chat.unread) return 0;
  const derive = () => unreadReplyCount(true, chat.readAt, messages);
  return factOr(chat, (facts) => facts.readAt === chat.readAt ? facts.unread : derive(), derive);
}

/** Just before the last reply, so Mark as Unread counts 1. */
export function markUnreadReadAt(messages: ReadonlyArray<CountedMessage>): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const at = messages[i].at;
    if (isUnreadReply(messages[i]) && at !== undefined) return at - 1;
  }
  return undefined;
}

export function formatCollapsedUnreadBadge(count: number): string | null {
  if (count <= 0) return null;
  return count > 9 ? "9+" : String(count);
}
