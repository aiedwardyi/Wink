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
  store: Pick<Store, "bot" | "group" | "appendMessage" | "activePath">;
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  userName: () => string;
};

/** The steered row, or null when the line should start the room's next turn as before. */
export async function steerRoomSend(
  { store, instanceForBot, userName }: RoomSteerDeps,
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
  choiceAskerId?: string,
  pasted?: Message["pasted"],
): Promise<Message | null> {
  const busy = group.busyBotId ? store.bot(group.busyBotId) : null;
  if (!busy) return null;
  const threadId = group.threadId;
  const path = store.activePath(threadId);
  const members = group.memberIds.flatMap((id) => store.bot(id) ?? []);
  // a typed line answers the open question, so its asker takes it; a mention still wins
  const askerId = choiceAskerId ?? scanQuestion(path)?.from?.botId;
  const asker = members.find((member) => !member.hidden && member.id === askerId);
  const [only, ...others] = choiceAskerId
    ? (asker ? [asker] : [])
    : groupResponders(group, text, members, { kind: "member", botId: (asker ?? busy).id }, replyTo, mentionIds);
  if (only?.id !== busy.id || others.length) return null;
  const adapter = instanceForBot?.(busy, threadId)?.adapter;
  if (!steersSend(adapter, true, false)) return null;
  const prompt = [...closedAskNotes(path, text, undefined, busy.id), promptWithReply(text, replyTo, userName(), true)].join("\n\n");
  const steered = await adapter.steer(threadId, prompt, undefined, { fromUser: true }).catch(() => false);
  if (!steered) return null;
  const current = store.group(group.id);
  if (current?.threadId !== threadId || current.busyBotId !== busy.id) {
    throw Object.assign(new Error("the running turn ended before the steered message could be recorded"), { status: 409 });
  }
  const marks = { steered: true, pasted, answersCard, actedAt, waited, sendSeq, sentAfterId, mentionIds, askedBy: choiceAskerId } as const;
  if (!current.hosted) return store.appendMessage(threadId, { role: "user", kind: "text", text, replyToId: replyTo?.id, sendId, ...marks });
  return hostSend(current as HostedGroup, text, replyTo, sendId, roomFileIds, marks).message;
}
