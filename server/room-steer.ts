// A busy room's plain send joins the working member's turn, the same steer a 1:1 send makes.
import { scanQuestion } from "../shared/open-question.ts";
import { closedAskNotes } from "./ask-user.ts";
import type { ProviderInstance } from "./contracts.ts";
import { groupResponders } from "./group-responders.ts";
import { promptWithReply } from "./replies.ts";
import type { HostedGroup } from "./rooms/asks.ts";
import { hostSend } from "./rooms/send.ts";
import { steersSend } from "./send-deliver.ts";
import type { BotRecord, GroupRecord, Message, Store } from "./store.ts";

export type RoomSteerDeps = {
  store: Pick<Store, "bot" | "group" | "appendMessage" | "patchMessage" | "activePath">;
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  memberRunThread?: (roomThreadId: string, botId: string) => string | undefined;
  userName: () => string;
};

/** The steered row, or null when the line should start the room's next turn as before. */
export async function steerRoomSend(
  { store, instanceForBot, memberRunThread, userName }: RoomSteerDeps,
  group: GroupRecord,
  text: string,
  replyTo?: Message,
  sendId?: string,
  answersCard?: string,
  roomFileIds: readonly string[] = [],
  actedAt?: number,
  waited?: boolean,
  sendSeq?: number,
  sentAfterId?: string | null,
  mentionIds?: string[],
): Promise<Message | null> {
  const busy = group.busyBotId ? store.bot(group.busyBotId) : null;
  if (!busy?.busy) return null;
  const threadId = group.threadId;
  const path = store.activePath(threadId);
  const members = group.memberIds.flatMap((id) => store.bot(id) ?? []);
  // a typed line answers the open question, so its asker takes it; a mention still wins
  const askerId = scanQuestion(path)?.from?.botId;
  const asker = members.find((member) => !member.hidden && member.id === askerId) ?? busy;
  const [only, ...others] = groupResponders(group, text, members, { kind: "member", botId: asker.id }, replyTo, mentionIds);
  if (only?.id !== busy.id || others.length) return null;
  const slot = memberRunThread?.(threadId, busy.id) ?? threadId;
  const adapter = instanceForBot?.(busy, slot)?.adapter;
  if (!steersSend(adapter, busy.busy, false)) return null;
  const prompt = [...closedAskNotes(path, text, undefined, busy.id), promptWithReply(text, replyTo, userName(), true)].join("\n\n");
  const steered = await adapter.steer(slot, prompt, undefined, { fromUser: true }).catch(() => false);
  if (!steered) return null;
  const current = store.group(group.id);
  if (current?.threadId !== threadId || current.busyBotId !== busy.id) {
    throw Object.assign(new Error("the running turn ended before the steered message could be recorded"), { status: 409 });
  }
  if (!current.hosted) return store.appendMessage(threadId, { role: "user", kind: "text", text, replyToId: replyTo?.id, sendId, steered: true, answersCard, actedAt, waited, sendSeq, sentAfterId, ...(mentionIds ? { mentionIds } : {}) });
  const { message } = hostSend(current as HostedGroup, text, replyTo, sendId, roomFileIds);
  return store.patchMessage(threadId, message.id, { steered: true, answersCard, actedAt, waited, mentionIds }) ?? message;
}
