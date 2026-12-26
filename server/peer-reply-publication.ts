import type { CommsBus } from "./comms-visibility.ts";
import { asksSender } from "./delegate-askback.ts";
import type { DelegationReceipt } from "./delegations.ts";
import type { MailDestination } from "./mail-types.ts";
import { registerReplyWake } from "./mail.ts";
import { linkRoomEntry } from "./rooms/mirror.ts";

export function replyDestinations(bus: CommsBus, receipt: DelegationReceipt, statusOnly = false, engine?: string): MailDestination[] {
  const sender = receipt.source && bus.store.bot(receipt.source.botId);
  const target = bus.store.bot(receipt.toBotId);
  const sourceId = receipt.sourceThreadId;
  const channel = receipt.source && bus.store.dmGroup(receipt.source.botId, receipt.toBotId);
  const room = bus.store.groupByThread(sourceId);
  const home = room || (sender && bus.store.taskByThread(sender.id, sourceId));
  if (!home && !channel) return [];
  const success = receipt.status === "done";
  const reply = receipt.result ?? "";
  const hasReply = success && !statusOnly && !!reply.trim();
  const comm = {
    groupId: channel?.id ?? room?.id ?? sender?.id ?? "",
    withBotId: receipt.toBotId,
    withName: receipt.toBotName,
    withColor: target?.color ?? sender?.color ?? "",
    taskId: receipt.id,
    deliver: receipt.deliver ?? "queued" as const,
    state: receipt.state,
  };
  const row: NonNullable<MailDestination["row"]> = hasReply
    ? {
        role: "bot", kind: room ? "text" : "activity", text: reply, engine,
        ...(receipt.webhook && { webhook: true }),
        ...(room ? { from: { botId: receipt.toBotId, name: receipt.toBotName, color: comm.withColor } } : { tool: { name: `Reply from @${receipt.toBotName}` } }),
        comm: { ...comm, peer: "reply", ...(receipt.kind === "delegation" && !room && sender && asksSender(reply, sender.name) ? { wake: true as const } : {}) },
      }
    : { role: "bot", kind: "activity", tool: { name: reply || "Delegated turn completed", ok: success }, ...(room && sender ? { from: { botId: sender.id, name: sender.name, color: sender.color } } : {}), comm };
  if (row.comm?.wake) row.origin = bus.deviceId;
  const destinations: MailDestination[] = [];
  const add = (threadId: string, role: string, value: NonNullable<MailDestination["row"]>) => {
    const mailKey = `${receipt.id}:${role}:${threadId}`;
    destinations.push({ threadId, mailKey, row: { ...value, comm: { ...value.comm!, mailKey } } });
  };
  const turnLineId = hasReply && room && receipt.source?.turnLineId;
  if (turnLineId) {
    // A queued ask can finish after the member has answered the group directly.
    if (!bus.store.groupAnswer(sourceId, turnLineId, receipt.toBotId)) add(sourceId, "reply", { ...row, turnLineId, turnEnd: true });
  } else if (home) {
    add(sourceId, hasReply ? "reply" : "status", row);
  }
  if (channel && channel.threadId !== sourceId) {
    add(channel.threadId, hasReply ? "reply" : "status", { ...row, kind: hasReply ? "text" : "activity", from: { botId: receipt.toBotId, name: receipt.toBotName, color: comm.withColor }, tool: hasReply ? undefined : row.tool, comm: { ...comm, peer: hasReply ? "reply" : undefined } });
  }
  if (room && sender && sourceId !== sender.threadId) {
    add(sender.threadId, "chip", { role: "bot", kind: "activity", tool: { name: `@${receipt.toBotName} finished a task in ${room.name}`, ok: success }, comm: { ...comm, groupId: room.id } });
  }
  return destinations;
}

export function publishPeerReply(bus: CommsBus, receipt: DelegationReceipt, repair = false): void {
  for (const destination of receipt.publish ?? []) {
    if (!destination.row) continue;
    if (!bus.store.botByThread(destination.threadId) && !bus.store.groupByThread(destination.threadId)) continue;
    const existing = bus.store.mailRow(destination.threadId, destination.mailKey);
    const row = existing && destination.row.comm?.peer !== "reply"
      ? bus.store.patchRow(destination.threadId, existing.id, { ...destination.row, comm: { ...destination.row.comm!, asked: existing.comm?.asked } })!
      : bus.store.appendMessage(destination.threadId, destination.row);
    if (repair && row.comm?.wake) bus.store.patchRow(destination.threadId, row.id, { comm: { ...row.comm, wake: undefined }, origin: undefined });
    destination.rowId = row.id;
    const room = bus.store.groupByThread(destination.threadId);
    if (room?.dm) linkRoomEntry(bus.store, room, row);
    if (room) bus.store.patchGroup(room.id, { unread: true });
  }
}

export function wakeForPeerReply(bus: CommsBus, receipt: DelegationReceipt): void {
  if (!bus.wakeSender || receipt.status !== "done" || !receipt.result?.trim()) return;
  const sender = receipt.source && bus.store.bot(receipt.source.botId);
  if (!sender) return;
  const question = asksSender(receipt.result, sender.name);
  if (!question && (sender.busy || bus.senderBusy?.(sender.id, receipt.sourceThreadId))) return;
  const home = receipt.publish?.find((destination) => destination.threadId === receipt.sourceThreadId && destination.row?.comm?.peer === "reply");
  if (!home || !bus.store.taskByThread(sender.id, home.threadId) || bus.store.groupByThread(home.threadId)) return;
  const row = bus.store.mailRow(home.threadId, home.mailKey);
  if (!row && home.row?.comm?.wake) bus.replyUnwoken?.(sender.id, "reply post failed");
  if (!row || row.comm?.read) return;
  registerReplyWake(row);
  bus.wakeSender(sender.id, home.threadId);
}
