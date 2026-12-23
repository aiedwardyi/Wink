// A busy room's plain send joins the working member's turn, the same steer a 1:1 send makes.
import { scanQuestion } from "../shared/open-question.ts";
import { closedAskNotes } from "./ask-user.ts";
import { adoptHumanRoot } from "./comms-root.ts";
import type { ProviderInstance } from "./contracts.ts";
import { groupResponders } from "./group-responders.ts";
import { promptWithReply } from "./replies.ts";
import type { HostedGroup } from "./rooms/asks.ts";
import { hostSend, type HostFiles } from "./rooms/send.ts";
import { steersSend } from "./send-deliver.ts";
import type { BotRecord, GroupRecord, Message, Store } from "./store.ts";

export type RoomSteerDeps = {
  store: Pick<Store, "bot" | "group" | "appendMessage" | "activePath">;
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  userName: () => string;
  /** Bots answering beside the main speaker; one in a tagged question to several (a snapshot) takes no lines. */
  replies?: { active(threadId: string): readonly { bot: { id: string }; slot: string; snapshot?: unknown; end?: unknown }[] };
  taken?: (botId: string, slot: string) => void;
};

/** The steered row, or null when the line should start the room's next turn as before. */
export async function steerRoomSend(
  { store, instanceForBot, userName, replies, taken }: RoomSteerDeps,
  group: GroupRecord,
  text: string,
  replyTo?: Message,
  sendId?: string,
  answersCard?: string,
  roomFiles?: HostFiles,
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
  /** Where a bot's running turn listens, if it can take a line. */
  const slotOf = (botId: string, busyBotId = store.group(group.id)?.busyBotId) => {
    const beside = replies?.active(threadId).find((run) => run.bot.id === botId);
    if (beside) return beside.snapshot || beside.end ? undefined : beside.slot;
    return busyBotId === botId ? threadId : undefined;
  };
  const path = store.activePath(threadId);
  const members = group.memberIds.flatMap((id) => store.bot(id) ?? []);
  // a typed line answers the open question, so its asker takes it; a mention still wins
  const askerId = choiceAskerId ?? scanQuestion(path)?.from?.botId;
  const asker = members.find((member) => !member.hidden && member.id === askerId);
  const [only, ...others] = choiceAskerId
    ? (asker ? [asker] : [])
    : groupResponders(group, text, members, { kind: "member", botId: (asker ?? busy).id }, replyTo, mentionIds);
  const slot = only && !others.length ? slotOf(only.id, group.busyBotId) : undefined;
  if (!only || !slot) return null;
  const adapter = instanceForBot?.(only, slot)?.adapter;
  if (!steersSend(adapter, true, false)) return null;
  const prompt = [...closedAskNotes(path, text, undefined, only.id), promptWithReply(text, replyTo, userName(), true)].join("\n\n");
  const steered = await adapter.steer(slot, prompt, undefined, { fromUser: true }).catch(() => false);
  if (!steered) return null;
  const current = store.group(group.id);
  if (current?.threadId !== threadId || slotOf(only.id) !== slot) {
    throw Object.assign(new Error("the running turn ended before the steered message could be recorded"), { status: 409 });
  }
  taken?.(only.id, slot);
  const marks = { steered: true, pasted, answersCard, actedAt, waited, sendSeq, sentAfterId, mentionIds, askedBy: choiceAskerId } as const;
  const row = current.hosted
    ? hostSend(current as HostedGroup, text, replyTo, sendId, roomFiles, marks).message
    : store.appendMessage(threadId, { role: "user", kind: "text", text, replyToId: replyTo?.id, sendId, ...marks });
  // the request goes to the turn that took the line, not to whoever holds the main chat
  adoptHumanRoot(threadId, row.sendId ?? row.id, { botId: only.id, slot });
  return row;
}
