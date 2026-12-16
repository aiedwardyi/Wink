import { randomUUID } from "node:crypto";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { personMessage, wakePickup } from "./pickup.mjs";
import { questionText } from "./peer-questions.mjs";

const autoModes = ["full-access", "auto", "auto-accept-edits"];

// The source belongs to the accepted message, not to whichever turn is running
// when a queued prompt arrives. Never accept a turn source from the HTTP body.
export function threadStarts(bot, options, stream) {
  const pending = new Map();
  const native = new Map();
  const dispatchModes = new Map();
  const internal = randomUUID();
  let active, currentModel;
  const requests = new Set();

  function rights(id, current, modes) {
    // T3 can pick up a queued run before its first projection reaches Wink.
    const sources = [active?.source, ...Array.from(pending.values(), item => item.source)];
    const depth = Math.max(...sources.map(item => item?.commsDepth ?? 0));
    const auto = current.autoApprove === true && !sources.some(item => item?.readOnly || item?.webReader);
    const mode = auto && autoModes.find(candidate => !modes || modes.includes(candidate));
    const runtimeMode = mode || "approval-required";
    if (id) dispatchModes.set(id, runtimeMode);
    return { depth, runtimeMode };
  }

  function joined(service) {
    if (service && active) active.followUp = undefined;
    if (service && active?.source.commsDepth && active.resolve) {
      const text = active.answer?.text?.trim() || active.partial?.trim();
      active.resolve({ replied: !!text, text: text || bot.name + " is now helping their person." });
      active.resolve = undefined;
    }
    options.screenJoined?.({ id: bot.id, threadId: bot.threadId });
  }

  function checkPeer() {
    if (!active?.source.commsDepth || !requests.size || stream.connected()) return;
    const id = active.original;
    queueMicrotask(() => {
      if (active?.original !== id || !requests.size || stream.connected() || active.unanswered) return;
      active.unanswered = true;
      active.resolve?.({ replied: false, text: "Approval unavailable" });
      active.resolve = undefined;
      options.unanswered?.(bot.threadId, id);
    });
  }

  function cancel(id, reason) {
    dispatchModes.delete(id);
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    item.resolve?.({ replied: false, text: reason });
    item.source.onDispatchError?.(reason);
  }

  function emit(frame, page, runId) {
    const event = frame.event;
    if (frame.native && event?.type === "turn.started") {
      if (native.has(event.turnId)) return;
      const entry = { id: event.turnId, original: event.turnId, registryId: randomUUID(), source: {}, requests: new Set() };
      native.set(event.turnId, entry);
      options.started(bot, entry.registryId, entry.source, event, frame.model, frame.runtimeMode);
    }
    const decision = event?.type === "request.opened" || event?.type === "request.resolved";
    if (active?.source.commsDepth && frame.message?.role === "user" && frame.message.trialContinuesStream) {
      if (frame.kind === "message") active.followUp = frame.message.id;
      if (frame.kind === "message.patch" && frame.message.steered && frame.message.id === active.followUp) joined(true);
    }
    if (frame.kind === "bot") currentModel = frame.bot.modelSelection;
    if (!frame.native && event?.type === "turn.started") {
      if (active?.retrying) {
        // Provider retries are one dispatch for permissions, receipts and usage.
        active = { ...active, id: event.turnId, retrying: false, partial: undefined, answer: undefined, error: undefined };
      } else {
        const item = pending.get(event.turnId);
        pending.delete(event.turnId);
        active = { id: event.turnId, original: event.turnId, registryId: randomUUID(), source: item?.source ?? {},
          resolve: item?.resolve, wake: item?.wake, internal: !!item };
        options.started(bot, active.registryId, active.source, event, frame.model ?? currentModel,
          frame.runtimeMode ?? dispatchModes.get(event.turnId));
        dispatchModes.delete(event.turnId);
      }
    }
    if (frame.kind === "queue.cancelled") {
      for (const { sendId } of frame.sends) cancel(sendId, "The queued turn was cancelled.");
    }
    const turn = frame.native ? native.get(event.turnId) : runId ? native.get(runId) : active;
    if (turn && frame.kind === "message" && frame.message.role === "bot" && !frame.message.from) {
      if (frame.message.kind === "text") turn.answer = frame.message;
      if (frame.message.kind === "activity" && frame.message.tool?.ok === false) turn.error = frame.message;
    }
    if (turn && event?.turnId === turn.id) {
      if (turn.resolve && event.type === "content.delta" && event.streamKind === "assistant_text") {
        turn.partial = (turn.partial ?? "") + event.delta;
      }
      const open = turn.requests ?? requests;
      if (event.type === "turn.completed") open.clear();
      if (frame.retrying) {
        if (turn.followUp) joined(true);
        turn.retrying = true;
      } else if (event.type === "turn.completed") {
        if (frame.native) native.delete(turn.id);
        else active = undefined;
        const answer = event.ok && turn.answer?.text;
        turn.resolve?.({ replied: Boolean(answer), text: answer || "The bot did not reply." });
        // A limit can leave a partial transcript without the user having pressed Stop.
        const reply = frame.native && turn.error?.tool?.usageLimit && turn.answer?.stopped ? undefined : turn.answer;
        // A started receipt can precede pickup of the hidden wake prompt.
        if (turn.wake?.taken || event.promptAccepted || event.ok) turn.wake?.accepted(turn.registryId);
        options.settled(bot, turn.registryId, event.ok, turn.source, reply, { ...event, turnId: turn.original }, turn.error, frame.inputId);
      } else if (event.itemType === "tool" && (event.type === "item.started" || event.type === "item.completed")) {
        options.tool?.({ ...event, threadId: bot.threadId, turnId: turn.registryId });
      } else if (decision) {
        turn.requester = page;
        if (event.type === "request.opened") open.add(event.requestId);
        else open.delete(event.requestId);
        if (!frame.native) checkPeer();
        if (frame.native && event.type === "request.resolved" && open.size) return;
        options.request?.(bot, { ...event, turnId: turn.original }, turn.source);
      }
    }
    // The screen owns its prompts and tools. Written paths stay on the server.
    if (frame.native && (decision || event?.itemType === "tool")) return;
    if (event?.writes) {
      const { writes, ...visible } = event;
      frame = { ...frame, event: visible };
    }
    stream.emit(frame, decision || page === internal ? undefined : page);
    if (frame.kind === "message" || frame.kind === "message.patch" ||
        (frame.kind === "runtime" && (decision || !page || page === "local" || page === internal))) {
      options.publish?.(frame);
    }
  }

  async function send(chat, body, page, source, resolve, call) {
    const sendId = body.sendId;
    const selection = chat.snapshot().bots[0];
    const model = body.headerSelection ?? selection.pendingModelSelection ?? selection.modelSelection;
    const input = options.prepare?.(bot, source ?? {}, model, body.text);
    if (!source) {
      let receipt;
      try {
        // A peer turn started on the service page. Steer through that same owner.
        const takeover = active?.source.commsDepth && !body.deliver;
        const input = active?.internal && !takeover ? { ...body, deliver: "after" } : body;
        receipt = await chat.send(input, takeover ? internal : page, call ? { call } : undefined);
        return receipt;
      } finally {
        if (!receipt?.queued) dispatchModes.delete(sendId);
      }
    }
    if (pending.has(sendId) || active?.id === sendId) throw new Refusal(409, "Message already running");
    const visible = source.userMessage?.text ?? source.transcriptText ?? body.text;
    // Words a person typed that waited through a restart. They go out unchanged, so the page can show them.
    const typed = !input && !source.cardContinuation && personMessage(source) && source.userMessage?.text === body.text;
    const display = { typed, hidden: source.cardContinuation, text: source.peerSender ? questionText(source.peerSender, visible) : visible,
      from: source.peerSender, comm: source.peerComm, call: source.call };
    const wake = input?.accepted && { accepted: input.accepted };
    pending.set(sendId, { source, resolve, wake });
    try {
      const send = () => chat.send({ ...body, pasted: source.userMessage?.pasted, text: input?.text ?? body.text, deliver: "after" }, internal, display);
      const receipt = await (wake ? wakePickup.run(wake, send) : send());
      if (receipt.cancelled) cancel(sendId, "The queued turn was cancelled.");
      return source.cardContinuation ? { threadId: bot.threadId } : receipt;
    } catch (error) {
      dispatchModes.delete(sendId);
      pending.delete(sendId);
      throw error;
    }
  }

  return {
    emit, send, rights, checkPeer, joined,
    acceptsNotes: () => !active || personMessage(active.source) || active.source.paneNoteWake || active.source.keepGoingWake,
    requester: page => active?.requester ?? (active?.internal ? internal : page),
    nativeRun: () => [...native.keys()].at(-1),
    async interrupt(chat, turnId) {
      if (native.size && await chat.interruptNative(turnId)) return true;
      if (!active || (turnId && active.original !== turnId)) return false;
      const id = chat.snapshot().bots[0].trialMessage;
      if (!id) return false;
      await chat.stop(id, { threadId: bot.threadId }, false, internal);
      return true;
    },
    close() {
      for (const id of pending.keys()) cancel(id, "Chat closed");
      active?.resolve?.({ replied: false, text: "Chat closed" });
    },
  };
}

export function phoneMessage(body, threadId) {
  const { text, pasted, sendId = randomUUID(), replyToId, deliver, actedAt, sendSeq, sentAfterId, locale, cardId, answered } = body;
  return { threadId: body.threadId ?? threadId, text, pasted, sendId, replyToId, deliver, actedAt, sendSeq, sentAfterId, locale, cardId, answered };
}
