import { Refusal } from "../../lab/t3/chat/chat.ts";
import { dispatch } from "../../lab/t3/live/bind-consent.mjs";
import { LOCAL_TAG } from "../../shared/room-routing.ts";
import { savedMessage } from "./screen-media.ts";

function withFiles(text, attachments, uploads, original = "") {
  const tags = new Map();
  for (const tag of original.match(LOCAL_TAG) ?? []) {
    const picture = savedMessage(tag).attachments[0];
    if (picture) tags.set(picture.id, tag);
  }
  const files = attachments?.map(file => tags.get(file.id) ?? uploads.tag(file.id)).filter(Boolean);
  return [text, files?.join("\n")].filter(Boolean).join("\n\n");
}

const validId = value => typeof value === "string" && /^[\w.-]{1,128}$/.test(value);

export function waitingLine({ id, threadId }, chat, { queue, publish }, stoppedSends) {
  const listeners = new Set();
  const list = () => queue.list(id, threadId);
  function rows() {
    return list().map(({ messageId, sendId, chat: { page, payload }, actedAt }) => ({
      runId: messageId, messageId: sendId, context: payload.context,
      modelSelection: payload.headerSelection, createdAt: new Date(actedAt).toISOString(),
      ...(page ? savedMessage(payload.text) : { text: payload.text, attachments: payload.attachments ?? [] }),
    }));
  }
  function changed() {
    for (const listen of listeners) listen(rows());
  }
  function add(payload, page, screen) {
    const sendId = page ? payload.sendId : payload.messageId;
    const { text, replyToId } = payload;
    if (typeof sendId !== "string" || !sendId || typeof text !== "string" || (!text.trim() && !payload.attachments?.length) ||
        page && (payload.threadId !== threadId || !validId(sendId) || (replyToId !== undefined && !validId(replyToId)))) {
      throw new Refusal(400, "Unsupported send");
    }
    const previous = list().find(item => item.sendId === sendId);
    if (previous) return { queued: true, threadId, queueId: previous.messageId, actedAt: previous.actedAt };
    if (page && replyToId && !chat.snapshot().bots[0].messages.some(row => row.id === replyToId && row.kind === "text" && row.text?.trim())) {
      throw new Refusal(404, "the message being replied to is no longer available");
    }
    const headerSelection = chat.checkChoice(payload.headerSelection);
    const at = new Date(payload.actedAt).getTime();
    const actedAt = Number.isFinite(payload.actedAt) && at >= 0 ? at : Date.now();
    const saved = queue.add(id, threadId, page ? text : withFiles(text, payload.attachments, screen.uploads), {
      sendId, replyToId: page ? replyToId : undefined, actedAt, after: true, chat: { page, payload: { ...payload, headerSelection } },
    });
    if (saved.cancelled) return { cancelled: true, unsent: true, threadId };
    changed();
    return { queued: true, threadId, queueId: saved.id, actedAt };
  }
  function cancel(item, screen) {
    const result = queue.cancel(id, item.messageId);
    if (result.send) {
      const { commandId, messageId } = item.chat.payload;
      if (item.chat.page) stoppedSends.add(threadId, item.sendId);
      else if (commandId) screen?.stopped.add(JSON.stringify([commandId, messageId]));
      publish?.({ kind: "queue.cancelled", botId: id, sends: [result.send] });
      changed();
    }
    return result;
  }
  function command({ type, runId, text, attachments, beforeRunId, context }, screen) {
    const item = list().find(row => row.messageId === runId);
    if (!item) return false;
    if (type === "queued-run.cancel") {
      if (!cancel(item, screen).cancelled) throw new Refusal(409, "Chat changed");
      return true;
    }
    let update = {};
    if (type === "queued-run.edit") {
      const { page, payload } = item.chat;
      const files = attachments ?? (page ? savedMessage(payload.text).attachments : payload.attachments);
      if (typeof text !== "string" || (!text.trim() && !files?.length)) throw new Refusal(400, "Unsupported send");
      const full = withFiles(text, files, screen.uploads, page ? payload.text : "");
      const edited = page ? { ...payload, text: full } : { ...payload, text, attachments: files, context };
      update = { text: full, prompt: full, chat: { page, payload: edited } };
    } else if (type !== "queued-run.reorder") return false;
    if (!queue.change(id, threadId, runId, update, beforeRunId)) throw new Refusal(409, "Chat changed");
    changed();
    return true;
  }
  return { add, command, cancel, changed, list,
    subscribe(listen) {
      listeners.add(listen);
      listen(rows());
      return () => listeners.delete(listen);
    },
  };
}

export async function sendWaiting(screen, input) {
  if (input.type !== "message.dispatch" || screen.unavailable || screen.t3ThreadId !== input.threadId) throw new Refusal(409, "Chat changed");
  if (screen.received(input)) return;
  const payload = { ...input, dispatchMode: { type: "queue_after_active" } };
  delete payload.deliveryIntent;
  const release = await screen.writer.dispatch(payload, () => screen.prepare(payload));
  try {
    await screen.host.control(socket => dispatch(socket, payload, () => !screen.stale));
  } catch (error) {
    release?.();
    throw error;
  }
}
