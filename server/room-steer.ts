// A busy room's plain send joins the working member's turn, the same steer a 1:1 send makes.
import { scanQuestion } from "../shared/open-question.ts";
import { fromVisitor } from "../shared/room-routing.ts";
import { closedAskNotes } from "./ask-user.ts";
import { adoptHumanRoot } from "./comms-root.ts";
import type { ProviderInstance } from "./contracts.ts";
import { groupResponders } from "./group-responders.ts";
import { answering } from "./owed-reply.ts";
import { beginPeerUserReply } from "./peer-user-reply.ts";
import { linkedAnswerText, promptWithReply, rowsFor } from "./replies.ts";
import { turnRegistry } from "./turn-registry.ts";
import type { HostedGroup } from "./rooms/asks.ts";
import { hostSend, type HostFiles } from "./rooms/send.ts";
import { steersSend } from "./send-deliver.ts";
import type { BotRecord, GroupRecord, Message, Store } from "./store.ts";

export type RoomSteerDeps = {
  store: Pick<Store, "bot" | "group" | "groupTaskByThread" | "appendMessage" | "activePath"> & Partial<Pick<Store, "patchRow">>;
  responder?: GroupRecord["defaultResponder"];
  instanceForBot?: (bot: BotRecord, threadId?: string) => ProviderInstance | null;
  userName: () => string;
  human?: boolean;
  /** Bots answering beside the main speaker; one in a tagged question to several (a snapshot) takes no lines. */
  replies?: { active(threadId: string): readonly { bot: { id: string }; slot: string; snapshot?: unknown; end?: unknown }[] };
  taken?: (botId: string, slot: string) => void;
  drain?: () => void;
  /** Whose turn the line was for, when it did not take it. */
  missed?: (botId: string) => void;
  /** The engine dropped a recorded line that its model never read. */
  unread?: (botId: string, line: Message) => void;
};

/** The steered row, or null when the line should start the room's next turn as before. */
export async function steerRoomSend(
  { store, responder, instanceForBot, userName, human = true, replies, taken, drain, missed, unread }: RoomSteerDeps,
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
  mentionAt?: number[],
  retry?: string[],
): Promise<Message | null> {
  const busy = group.busyBotId ? store.bot(group.busyBotId) : null;
  // the guest's words reach a bot only with a turn of its own
  if (!busy || fromVisitor(replyTo)) return null;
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
  const responderIds = retry ?? (choiceAskerId ? [choiceAskerId] : []);
  const [only, ...others] = retry ? members.filter((bot) => !bot.hidden && retry.includes(bot.id)) : choiceAskerId
    ? (asker ? [asker] : [])
    : groupResponders(group, text, members, asker ? { kind: "member", botId: asker.id } : responder ?? { kind: "member", botId: busy.id }, replyTo, mentionIds, undefined, responderIds, mentionAt);
  const slot = only && !others.length ? slotOf(only.id, group.busyBotId) : undefined;
  if (!only || !slot) return null;
  if (answering(threadId, undefined, only.id) && !answering(threadId, text, only.id)) return null;
  const adapter = instanceForBot?.(only, slot)?.adapter;
  if (!steersSend(adapter, true, false)) return null;
  const said = answersCard ? linkedAnswerText(path, path.length, answersCard, text) : text;
  const notes = closedAskNotes(path, said, undefined, only.id, [], adapter.capabilities.ownToolsOnly);
  const beside = turnRegistry.steerNotes(slot, text, human);
  const prompt = [...notes, ...beside.notes, promptWithReply(said, replyTo && rowsFor(only.id, [replyTo], path)[0], userName(), true, adapter.capabilities.ownToolsOnly)].join("\n\n");
  let dropped = false;
  let took = adapter?.capabilities.steerConsumed !== true;
  const input = beginPeerUserReply(only.id, slot, prompt, took ? "taken" : "pending", {
    id: group.id, threadId, toPeer: text => groupResponders(group, text, members, { kind: "mentions" }).some(bot => bot.id !== only.id),
  });
  let row: Message | undefined;
  const run = turnRegistry.run(slot);
  // only the turn that read the line works on the owner's request, never the next one in its place
  const adopt = () => {
    if (took && row && slotOf(only.id) === slot && turnRegistry.run(slot) === run) adoptHumanRoot(threadId, row.sendId ?? row.id, { botId: only.id, slot });
  };
  // a line the engine took stays with the task whose turn took it, also when that turn ended meanwhile
  const home = () => {
    const current = store.group(group.id);
    return current && (current.threadId === threadId || store.groupTaskByThread(group.id, threadId)) ? current : undefined;
  };
  const record = (current: GroupRecord) => {
    taken?.(only.id, slot);
    const marks = { steered: true, pasted, answersCard, actedAt, waited, sendSeq, sentAfterId, mentionIds, responderIds, askedBy: choiceAskerId } as const;
    row = current.hosted
      ? hostSend(current as HostedGroup, text, replyTo, sendId, roomFiles, marks).message
      : store.appendMessage(threadId, { role: "user", kind: "text", text, replyToId: replyTo?.id, sendId, ...marks, takenBy: only.id, steerRead: took || undefined });
    if (input?.accept(row)) drain?.();
    adopt();
    return row;
  };
  turnRegistry.joins(slot, { text, pasted, replyToId: replyTo?.id }, [...notes, ...beside.notes]);
  const steered = await adapter.steer(slot, prompt, (read) => {
    if (read) beside.accepted?.();
    dropped = !read;
    took = read;
    if (read && row) store.patchRow?.(threadId, row.id, { steerRead: true });
    if (dropped && row) unread?.(only.id, row);
    if (row) adopt();
    // recorded at the read: the turn can answer and end before steer() resolves
    const current = read && !row && home();
    if (current) try {
      record(current);
    } catch (error) {
      console.warn(`[send] could not record a taken line yet: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (input?.consumed(read)) drain?.();
  }, { fromUser: human || adapter.provider !== "codex", approval: only.autoApprove ? "auto" : "ask" }).catch(() => false);
  if (steered && took) beside.accepted?.();
  if (row) return row;
  if (!steered || dropped) {
    input?.cancel();
    missed?.(only.id);
    return null;
  }
  const current = home();
  if (!current) throw Object.assign(new Error("the target task no longer exists"), { status: 409 });
  return record(current);
}
