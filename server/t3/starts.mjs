import { randomUUID } from "node:crypto";
import { Refusal } from "../../lab/t3/chat/chat.ts";

// The source belongs to the accepted message, not to whichever turn is running
// when a queued prompt arrives. Never accept a turn source from the HTTP body.
export function threadStarts(bot, options, stream) {
  const pending = new Map();
  const internal = randomUUID();
  let active, currentModel;

  function cancel(id, reason) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    item.resolve?.({ replied: false, text: reason });
    item.source.onDispatchError?.(reason);
  }

  function emit(frame, page) {
    const event = frame.event;
    if (frame.kind === "bot") currentModel = frame.bot.modelSelection;
    if (event?.type === "turn.started") {
      if (active?.retrying) {
        // Provider retries are one dispatch for permissions, receipts and usage.
        active = { ...active, id: event.turnId, retrying: false, answer: undefined, error: undefined };
      } else {
        const item = pending.get(event.turnId);
        pending.delete(event.turnId);
        active = { id: event.turnId, original: event.turnId, registryId: randomUUID(), source: item?.source ?? {},
          resolve: item?.resolve, internal: !!item };
        options.started(bot, active.registryId, active.source, event, currentModel);
        item?.accepted?.(active.registryId);
      }
    }
    if (frame.kind === "queue.cancelled") {
      for (const { sendId } of frame.sends) cancel(sendId, "The queued turn was cancelled.");
    }
    if (active && frame.kind === "message" && frame.message.role === "bot" && !frame.message.from) {
      if (frame.message.kind === "text") active.answer = frame.message;
      if (frame.message.kind === "activity" && frame.message.tool?.ok === false) active.error = frame.message;
    }
    if (active && event?.turnId === active.id) {
      if (frame.retrying) active.retrying = true;
      else if (event.type === "turn.completed") {
        const answer = event.ok && active.answer?.text;
        active.resolve?.({ replied: Boolean(answer), text: answer || "The bot did not reply." });
        options.settled(bot, active.registryId, event.ok, active.source, active.answer, { ...event, turnId: active.original }, active.error);
        active = undefined;
      } else if (event.type === "request.opened" || event.type === "request.resolved") {
        options.request?.(bot, { ...event, turnId: active.original }, active.source);
      }
    }
    stream.emit(frame, page === internal ? undefined : page);
    if (frame.kind === "message" || frame.kind === "message.patch" ||
        (frame.kind === "runtime" && (!page || page === "local" || page === internal))) {
      options.publish?.(frame);
    }
  }

  async function send(chat, body, page, source, resolve) {
    const sendId = body.sendId;
    const selection = chat.snapshot().bots[0];
    const model = selection.pendingModelSelection ?? selection.modelSelection;
    const input = options.prepare?.(bot, source ?? {}, model, body.text);
    if (!source) return chat.send(active?.internal ? { ...body, deliver: "after" } : body, page);
    if (pending.has(sendId) || active?.id === sendId) throw new Refusal(409, "Message already running");
    const visible = source.userMessage?.text ?? source.transcriptText ?? body.text;
    const display = { hidden: source.cardContinuation, text: source.peerSender ? "@" + source.peerSender.name + "\n\n" + visible : visible,
      from: source.peerSender, comm: source.peerComm, call: source.call };
    pending.set(sendId, { source, resolve, accepted: input?.accepted });
    try {
      const receipt = await chat.send({ ...body, text: input?.text ?? body.text, deliver: "after" }, internal, display);
      if (receipt.cancelled) cancel(sendId, "The queued turn was cancelled.");
      return source.cardContinuation ? { threadId: bot.threadId } : receipt;
    } catch (error) {
      pending.delete(sendId);
      throw error;
    }
  }

  return {
    emit, send,
    requester: page => active?.internal ? internal : page,
    async interrupt(chat, turnId) {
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
  const { text, sendId = randomUUID(), replyToId, deliver, actedAt, sendSeq, sentAfterId, locale } = body;
  return { threadId: body.threadId ?? threadId, text, sendId, replyToId, deliver, actedAt, sendSeq, sentAfterId, locale };
}
