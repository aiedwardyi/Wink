import { createHash } from "node:crypto";
import { answerText } from "../../lab/t3/runtime/projection.mjs";
import { redactSecretsInText } from "../redact.ts";

const answer = row => row.type === "assistant_message" && row.phase !== "commentary" && row.delivery !== "async" &&
  ["completed", "interrupted", "failed"].includes(row.status);

export function savedLinks(threadId, path, imported, items, receipts) {
  const links = new Map();
  const ids = new Set();
  const replies = new Map();
  for (const row of path) {
    if (imported.has(row.id) || row.kind !== "text" || !row.text || row.summarized || row.from && row.role === "bot") continue;
    ids.add(row.id);
    if (row.role !== "bot" || /^[a-f0-9]{64}$/.test(row.id)) continue;
    if (!replies.has(row.text)) replies.set(row.text, []);
    replies.get(row.text).push(row);
  }
  for (const { messageId, winkId } of receipts.values()) {
    if (ids.has(winkId)) links.set(messageId, { id: winkId });
  }
  const turns = new Map();
  for (const item of items) {
    if (!answer(item) || !item.messageId || (item.threadId && item.threadId !== threadId)) continue;
    if (!turns.has(item.runId)) turns.set(item.runId, []);
    turns.get(item.runId).push(item);
  }
  // A service turn saves its whole answer once, even when a tool split it into several bubbles.
  const grouped = new Map();
  for (const [runId, parts] of turns) {
    if (!receipts.has(runId)) {
      const id = createHash("sha256").update(JSON.stringify([threadId, "wake", runId])).digest("hex");
      if (ids.has(id)) for (const part of parts) links.set(part.messageId, { id });
      continue;
    }
    const text = redactSecretsInText(answerText(parts.sort((a, b) => a.ordinal - b.ordinal)));
    if (!replies.has(text)) continue;
    if (!grouped.has(text)) grouped.set(text, []);
    grouped.get(text).push(parts);
  }
  for (const [text, groups] of grouped) {
    const rows = replies.get(text);
    if (rows.length !== groups.length) continue;
    groups.forEach((parts, i) => {
      const { id, stopped } = rows[i];
      for (const part of parts) links.set(part.messageId, { id, ...(stopped && { stopped }) });
    });
  }
  return links;
}

export function peerLink(rows, bot, name, message, answer, at) {
  const exchanges = rows.filter(({ comm }) => comm?.peer &&
    (comm.withBotId && bot ? comm.withBotId === bot : comm.withName === name));
  const questions = exchanges.filter(row => row.comm.peer === "message" && row.text?.trim() === message.trim());
  let question = questions.length === 1 ? questions[0] : undefined;
  if (questions.length > 1 && Number.isFinite(at)) {
    const distance = row => Math.abs(row.at - at);
    questions.sort((a, b) => distance(a) - distance(b));
    if (distance(questions[0]) < distance(questions[1])) question = questions[0];
  }
  const link = { id: question?.id, peer: true, reply: undefined };
  if (!question || !answer) return link;
  const { taskId } = question.comm;
  if (taskId) {
    const replies = exchanges.filter(row => row.comm.peer === "reply" && row.comm.taskId === taskId && row.text?.trim() === answer.trim());
    if (replies.length === 1) link.reply = replies[0].id;
  } else {
    // Without task ids only an isolated question and reply can be paired safely.
    const index = exchanges.indexOf(question);
    const reply = exchanges[index + 1];
    if (exchanges[index - 1]?.comm.peer !== "message" && reply?.comm.peer === "reply" && !reply.comm.taskId &&
        exchanges[index + 2]?.comm.peer !== "reply" && reply.text?.trim() === answer.trim()) link.reply = reply.id;
  }
  return link;
}

export function linkScreen(screen, links) {
  screen.links = links;
  // Only a summary that has another message to show belongs in the chat
  // when work steps are off. Updates for the same message can arrive many times.
  const notes = new Map();
  screen.observeReply = ({ runId, messageId, phase, status, delivery }) => {
    if (!runId || !messageId || delivery === "async" || status === "cancelled") return;
    const key = "turn-fold:" + runId;
    if (links.has(key)) return;
    const first = notes.get(runId);
    if (first && first !== messageId) {
      notes.delete(runId);
      screen.link(key, { progress: true });
    } else if (phase === "commentary" && status === "completed") {
      notes.set(runId, messageId);
    }
  };
  screen.link = (key, value) => {
    if (!key) return;
    const old = screen.links.get(key);
    if (old && old.id === value.id && old.reply === value.reply && old.peer === value.peer && old.stopped === value.stopped && old.card === value.card) return;
    screen.links.set(key, value);
    for (const channel of screen.channels?.values() ?? []) channel.link?.([[key, value]]);
  };
}

export function linkTurn(screen, snapshot, message) {
  if (!snapshot) return;
  const { run, items } = snapshot;
  if (message.role === "user") return screen.link(run.userMessageId, { id: message.id });
  for (const item of items) {
    if (item.rootNodeId === run.rootNodeId && answer(item)) {
      screen.link(item.messageId, { id: message.id, ...(message.stopped && { stopped: true }) });
    }
  }
}
