import type { Group, Message } from "@/state/store";
import { isVisitor } from "../../shared/visitors";
import { roomRespondersForComposer } from "./group-routing";

export interface RoomRetryPayload {
  messageId: string;
  text: string;
  replyToId?: string;
  mentionIds?: string[];
  retryOf?: string;
  threadId: string;
}

export function roomRetry<T extends { id: string; name: string; hidden?: boolean }>(
  messages: Message[],
  members: T[],
  group: Pick<Group, "defaultResponder" | "dm">,
  threadId: string,
  busyBotId?: string | null,
  options?: { allowSetup?: boolean },
): RoomRetryPayload | null {
  if (busyBotId) return null;
  const last = messages.at(-1);
  if (!last) return null;
  const isError =
    last.kind === "activity" &&
    (Boolean(last.tool?.usageLimit) || Boolean(last.tool?.name?.startsWith("error:")));
  if (!isError) return null;
  if (last.tool?.setup && !options?.allowSetup) return null;
  if (!last.from?.botId) return null;

  const linked = last.turnLineId ? messages.findLast((row) => row.id === last.turnLineId) : undefined;
  // Older handoffs can point at a completed human turn instead of the newer post.
  const request = linked?.role === "bot" ? linked : messages.findLast((row) =>
    row.kind === "text" && row.text?.trim() && !isVisitor(row.author) && (!row.turnLineId || (row.turnEnd && row.askEnd !== "failed") || row.role === "user"));
  if (request?.kind !== "text" || !request.text?.trim()) return null;
  const post = request.role === "bot";
  if (post && (!request.from || request.from.botId === last.from.botId || request.turnEnd || request.turnLineId)) return null;
  if (!post && last.turnLineId && last.turnLineId !== request.id) return null;

  const saved = request.responderIds;
  if (saved && saved.length !== 1) return null;
  let responders = saved ? members.filter((member) => !member.hidden && saved.includes(member.id))
    : roomRespondersForComposer(request.text, members, post ? { defaultResponder: { kind: "mentions" } } : group, null, request.mentionIds);
  if (!saved && !responders.length && group.dm && !post) {
    const availableMembers = members.filter((member) => !member.hidden);
    const lastSpeakerId = [...messages]
      .reverse()
      .find((msg) => msg.kind === "text" && msg.from)?.from?.botId;
    const lastMember = availableMembers.find((b) => b.id === lastSpeakerId) ?? availableMembers[0];
    responders = lastMember ? [lastMember] : [];
  }
  if (responders.length !== 1 || responders[0].id !== last.from.botId) return null;

  return {
    messageId: last.id,
    text: request.text,
    replyToId: request.replyToId,
    ...(saved ? { retryOf: request.id } : {}),
    ...(request.mentionIds ? { mentionIds: request.mentionIds } : {}),
    threadId,
  };
}
