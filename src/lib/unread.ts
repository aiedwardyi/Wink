import { isLateNote, isNewReply, isReply, isShownMessage, readBoundary, type CountedMessage } from "./shown-message";
import { isWakeCard } from "../../shared/routine-run";
import { listedGroups } from "./sidebar-order";
import type { Bot, Group, Message } from "../state/store-types";

type CountedRoom = Partial<Pick<Group, "dm" | "unread" | "readAt" | "hasMore" | "earlierReplies">> & { hosted?: { roomId: string }; messages?: ReadonlyArray<Message> };
type CountedJoinedRoom = { roomId: string; unread?: number };

export function unreadConversationCount(
  bots: Array<{ hidden?: boolean; unread?: boolean }>,
  groups: Array<CountedRoom>,
  joined: ReadonlyArray<CountedJoinedRoom> = [],
): number {
  return bots.filter((bot) => !bot.hidden && bot.unread).length
    + listedGroups(groups).reduce((count, group) => {
      const replies = groupUnreadCount(group);
      return count + (group.hosted ? replies : Math.min(1, replies));
    }, 0)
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

/** New replies among these rows: each answer, and one for a turn that wrote only working notes. */
function newReplies(rows: ReadonlyArray<CountedMessage & { replyTurnId?: string }>, places: number[]): number {
  const replies = places.filter((at) => isReply(rows[at]!));
  const answers = replies.filter((at) => isNewReply(rows[at]!));
  const answered = new Set(answers.map((at) => rows[at]!.replyTurnId));
  const noted = replies.filter((at) => !isNewReply(rows[at]!) && !answered.has(rows[at]!.replyTurnId) && !isLateNote(rows, at));
  return answers.length + new Set(noted.map((at) => rows[at]!.replyTurnId)).size;
}

/** Older snapshots can claim an unread solely for a hidden wake. Keep other unread reasons intact. */
export function groupUnreadCount(group: CountedRoom): number {
  if (!group.unread) return 0;
  const messages = group.messages ?? [];
  let wake = false;
  let shown = false;
  let own = false;
  const unread: number[] = [];
  const earlier = group.earlierReplies;
  const start = group.hasMore && earlier?.count && earlier.readAt === group.readAt ? messages.findIndex(row => row.id === earlier.before) : -1;
  for (let i = messages.length - 1; i >= Math.max(0, start); i--) {
    const message = messages[i];
    if (readBoundary(message, group.readAt)) {
      // what stands above it was read, even when another PC's clock ran ahead
      own ||= readBoundary(message);
      if (group.readAt === undefined) break;
      // A run can finish after the read marker while its card stays anywhere before it.
      if (message.kind !== "routine.run" || (message.routineRun?.finishedAt ?? 0) <= group.readAt) continue;
    } else if (!own) unread.push(i);
    if (isWakeCard(message)) {
      wake = true;
      continue;
    }
    if (!isShownMessage(message) || message.kind === "compaction" || message.quick) continue;
    if (message.role === "bot" && message.kind === "text" && !message.text?.trim() && !message.roomFiles?.length) continue;
    if (message.kind === "activity" && !message.comm && message.tool?.ok !== false && !message.tool?.name.startsWith("error:")) continue;
    shown = true;
  }
  let replies = newReplies(messages, unread);
  if (!own && earlier && start >= 0) {
    replies += earlier.count;
    shown = true;
  }
  return wake && !shown ? 0 : Math.max(1, replies);
}

/** Shown replies since the chat was last read (since your last message for records without readAt); unread with none still shows 1. */
export function unreadReplyCount(
  unread: boolean | undefined,
  readAt: number | undefined,
  messages: ReadonlyArray<CountedMessage & { replyTurnId?: string }>,
  unreadFromId?: string,
  { readThrough, earlierReplies: earlier }: Pick<Bot, "readThrough" | "earlierReplies"> = {},
): number {
  if (!unread) return 0;
  const marked = unreadFromId ? messages.findLastIndex(row => row.id === unreadFromId) : -1;
  const page = marked < 0 && earlier?.readAt === readAt ? earlier : undefined;
  const start = page?.count ? messages.findIndex(row => row.id === page.before) : marked;
  const manual = marked >= 0 || (start >= 0 && unreadFromId && page?.unreadFromId === unreadFromId);
  // Older records have only a time. A later send from a slow PC cannot move your first read line.
  const first = !manual && !page && readThrough === undefined && readAt !== undefined ? messages.find(row => readBoundary(row) && readBoundary(row, readAt)) : undefined;
  const unreadAt: number[] = [];
  for (let i = messages.length - 1; i >= Math.max(0, start); i--) {
    const message = messages[i];
    if (!manual) {
      if (readThrough && message.id === readThrough) break;
      if ((readAt === undefined || message === first) && readBoundary(message)) break;
      if (readAt !== undefined && readBoundary(message, readAt)) continue;
    }
    unreadAt.push(i);
  }
  return Math.max(1, (page && start >= 0 ? page.count : 0) + newReplies(messages, unreadAt));
}

/** Replies can share a millisecond or arrive out of order. Older windows still use readAt. */
export function markUnreadPatch(messages: ReadonlyArray<CountedMessage>) {
  const last = messages.findLast(row => row.at !== undefined && isReply(row));
  return { unread: true as const, ...(last?.at !== undefined && { readAt: last.at - 1, unreadFromId: last.id }) };
}

export function formatCollapsedUnreadBadge(count: number): string | null {
  if (count <= 0) return null;
  return count > 9 ? "9+" : String(count);
}
