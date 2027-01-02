import { sameModelSelection } from "../shared/model-selection.ts";
import { peerMessagePrompt } from "./chief-of-staff.ts";
import { commLink, getOrCreateChannel, mirrorExchange, patchDelegationChip, trackDelegationChip, type CommsBus } from "./comms-visibility.ts";
import { newId } from "./contracts.ts";
import { acceptPeerTask, findDelegationReceipt, finishDelegatedTurn, pendingDelegationInfo, queueDelegation, updateReceipt, type DelegationItem, type QueuedDelegation } from "./delegations.ts";
import { terminalMailState } from "./mail-types.ts";
import { cancelPeerApproval, requestPeerApproval } from "./peer-approval.ts";
import { switchHeld } from "./pending-model.ts";
import { redactSecretsInText } from "./redact.ts";
import { notePeerRead } from "./replies.ts";
import { hasQueuedSends } from "./steer-queue.ts";
import type { BotRecord } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";

type Options = NonNullable<Parameters<typeof queueDelegation>[5]>;

function receiver(bot: BotRecord) {
  if (!bot.busy || bot.activeThreadId !== bot.threadId || bot.paneWakePaused) return;
  const turn = turnRegistry.current(bot.threadId, bot.id);
  if (!turn || turn.owner !== "user" || turn.unshared) return;
  const adapter = turnRegistry.adapter(turn.turnId);
  const steer = !turn.limited && !switchHeld(bot) && !hasQueuedSends(bot.id) && adapter?.capabilities.queueing && adapter.capabilities.steerConsumed
    ? adapter.steer?.bind(adapter) : undefined;
  if (steer || turn.nowWatch.length) return { turn, steer, ownTools: adapter?.capabilities.ownToolsOnly };
}

export function queuePeer(bus: CommsBus, from: BotRecord, item: DelegationItem, maxDepth: number,
  threadId: string, options: Options, privatePeer: (botId: string, threadId: string) => boolean, drain: () => void): QueuedDelegation {
  const { store } = bus;
  const prior = options.id && findDelegationReceipt(options.id);
  if (prior) return prior.toBotId === item.toBotId && prior.source?.botId === from.id && prior.sourceThreadId === threadId
    ? { result: "ok", id: prior.id } : { result: "no_target" };
  const target = store.bot(item.toBotId);
  const live = target && receiver(target);
  const back = turnRegistry.current(threadId, from.id)?.nowWatch.some(watch => findDelegationReceipt(watch.id)?.source?.botId === item.toBotId);
  const direct = !back && item.forumScope === "private" && !options.webhook && !options.turnLineId;
  if (!target || !live || from.id === target.id || threadId !== from.threadId || item.depth !== 0 || item.depth >= maxDepth ||
    (from.approvePeerComms && !options.ready) || (!direct && (!live.turn.nowWatch.length || from.approvePeerComms)) ||
    (direct && (!privatePeer(from.id, threadId) || !privatePeer(target.id, target.threadId)))) {
    return queueDelegation(bus, from, item, maxDepth, threadId, options);
  }

  const approval = from.approvePeerComms && !options.approved;
  const requestId = approval ? newId() : undefined;
  const id = options.id ?? newId();
  const kind = options.kind ?? "delegation";
  const message = redactSecretsInText(item.message);
  const reason = item.reason && redactSecretsInText(item.reason);
  const { turn } = live;
  const body = reason ? `${message}\n\n[Reason: ${reason}]` : message;
  const slot = target.threadId;
  const selection = target.modelSelection;
  const active = () => turnRegistry.get(turn.turnId)?.nowWatch === turn.nowWatch && store.bot(target.id)?.activeThreadId === slot;
  const state = approval ? "approval" : direct && live.steer ? "steered" : "ready";
  const mailKey = `${id}:status:${threadId}`;
  const chip = store.appendMessage(threadId, {
    role: "bot", kind: "activity", text: message,
    tool: { name: approval || !options.ready ? `Queued for @${target.name}, sends when this reply ends${reason ? `: ${reason}` : ""}` : `Delegation to @${target.name} waiting - they're busy` },
    comm: { groupId: store.dmGroup(from.id, target.id)?.id ?? "", withBotId: target.id, withName: target.name, withColor: "",
      taskId: id, state, deliver: "queued", mailKey, ...(kind === "ask" && { asked: true }) },
  });
  acceptPeerTask(from, target, threadId, kind, state, id, item.root, options);
  trackDelegationChip(id, threadId, chip.id);

  const available = () => store.bot(target.id)?.threadId === slot && !store.bot(target.id)?.paneWakePaused &&
    store.conversationForBot(from.id, threadId) && (!direct || privatePeer(from.id, threadId)) && store.onActivePath(threadId, [chip.id]).has(chip.id);
  const drop = () => {
    release();
    if (requestId) cancelPeerApproval(requestId);
    updateReceipt(id, { state: "dropped", status: "dropped", result: "Cancelled." });
    patchDelegationChip(bus, id, { name: "Cancelled.", ok: false });
  };
  // Stop can be lifted by a fresh send before the old turn settles.
  const release = store.onChange(change => {
    if (change.type !== "bot" || change.botId !== target.id || !store.bot(target.id)?.paneWakePaused) return;
    const state = findDelegationReceipt(id)?.state;
    if (state === "steered" || state === "approval" || state === "ready") drop();
  });
  let taken: boolean | undefined;
  let confirmed = false;
  const fallback = () => {
    release();
    const state = findDelegationReceipt(id)?.state;
    if (state !== "steered" && state !== "ready") return;
    try {
      if (!available()) return drop();
      const ready = options.ready || !options.turnId || !turnRegistry.get(options.turnId);
      // The original status row survives the move to the ordinary queue by mailKey.
      queueDelegation(bus, from, item, maxDepth, threadId, { ...options, id, ready, approved: approval || options.approved });
      if (taken === false) return;
      const off = store.onChange(change => {
        if (change.type !== "message" && change.type !== "message.patch" && change.type !== "bot.deleted") return;
        const receipt = findDelegationReceipt(id);
        if (!receipt?.state || terminalMailState(receipt.state) || change.type === "bot.deleted" && [target.id, from.id].includes(change.botId)) return off();
        if (change.type !== "message" || change.imported || change.threadId !== slot || receipt.state !== "running" ||
          receipt.target?.threadId !== slot || change.message.role !== "user" || change.message.from?.botId !== from.id ||
          change.message.text !== body || change.message.comm?.groupId !== store.dmGroup(from.id, target.id)?.id ||
          (change.message.comm?.taskId && change.message.comm.taskId !== id)) return;
        off();
        const current = store.bot(target.id);
        if (confirmed && current && sameModelSelection(selection, current.modelSelection)) notePeerRead(change.message, id);
      });
    } catch (error) {
      if (!pendingDelegationInfo(id)) {
        const result = "Delegated turn did not finish";
        updateReceipt(id, { state: "failed", status: "failed", result });
        patchDelegationChip(bus, id, { name: result, ok: false });
      }
      console.warn("could not queue a handoff", error);
    }
  };
  const offer = () => {
    if (!available()) return drop();
    const current = receiver(target);
    if (!active() || (direct && !privatePeer(target.id, slot)) || !current) {
      fallback();
      drain();
      return;
    }
    let resume: (() => void) | undefined;
    turn.nowWatch.push({
      id,
      settle(next) {
        // A failed turn can end before the engine reports which messages it read.
        if (taken === undefined && findDelegationReceipt(id)?.state === "steered") {
          resume = next;
          return false;
        }
        fallback();
        return true;
      },
      reply(senderId, text) {
        if (!taken || senderId !== from.id || !text.trim() || !active() || !available() || findDelegationReceipt(id)?.state !== "steered") return false;
        const channel = getOrCreateChannel(store, from, target);
        patchDelegationChip(bus, id, { name: `Delivered to @${target.name}` }, commLink(channel, target), message);
        mirrorExchange(bus, from, target, message, channel, threadId, { steered: body });
        release();
        return finishDelegatedTurn(bus, { toBotId: target.id, sourceThreadId: threadId, sourceBotId: from.id, taskId: id, channelId: channel.id }, true, text);
      },
    });
    if (!direct || !current.steer) {
      taken = false;
      if (state !== "ready") updateReceipt(id, { state: "ready" });
      return;
    }
    const beside = direct ? turn.recall?.(body) : undefined;
    const prompt = [...(beside?.notes ?? []), peerMessagePrompt(from, body, { replyTo: current.ownTools ? undefined : `reply:${from.id}:${id}` })].join("\n\n");
    const scope = turnRegistry.offer(turn.turnId);
    const consumed = (read: boolean, afterReply?: boolean, unproven?: boolean) => {
      if (taken !== undefined) return;
      taken = read && !afterReply;
      confirmed = taken && !unproven;
      if (confirmed) beside?.accepted();
      scope(taken);
      // All untaken jobs enter the normal queue in arrival order when the receiver settles.
      if (!taken && active() && findDelegationReceipt(id)?.state === "steered") updateReceipt(id, { state: "ready" });
      if (resume) {
        resume();
        drain();
      }
    };
    const refused = () => consumed(false);
    try {
      void current.steer(slot, prompt, consumed, { fromUser: false, approval: target.autoApprove ? "auto" : "ask" })
        .then(written => { if (!written) refused(); }, refused);
    } catch {
      refused();
    }
  };
  if (approval) {
    void requestPeerApproval(bus, from, target, message, "ask_bot", threadId, item.root, requestId).then(verdict => {
      if (findDelegationReceipt(id)?.state !== "approval") return release();
      if (verdict !== "allow") {
        release();
        updateReceipt(id, { state: "refused", status: "denied", result: "the user denied this handoff" });
        patchDelegationChip(bus, id, { name: `Delegation to @${target.name} denied by user`, ok: false });
        return;
      }
      updateReceipt(id, { state: "steered" });
      offer();
    });
  } else offer();
  return { result: "ok", id };
}
