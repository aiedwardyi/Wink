type Chat = { threadId: string; readAt?: number; unread?: boolean };

/** Reads belong to the open task. A new reply can share the read's millisecond. */
export function alertWasRead(chat: Chat | null | undefined, threadId: string, at?: number, replyAt?: number, now: () => number = Date.now): boolean {
  const through = replyAt ?? at;
  if (!chat || chat.threadId !== threadId || chat.readAt === undefined || through === undefined || chat.readAt < through) return false;
  return chat.readAt <= now() && (!chat.unread || chat.readAt !== at);
}
