import { nativeMessageId } from "./t3/screen-turns.mjs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { branchChat } from "../lab/t3/chat/branches.ts";
import { createResume } from "../lab/t3/live/resume.mjs";
import { json, readBody } from "./http-helpers.ts";
import { ownerChats } from "./one-mind.ts";
import { history, chatFolder as folder } from "./t3/history.ts";

const pending = new Set();

function binding(dataDir, threadId, target) {
  let root = folder(dataDir, threadId);
  if (!target) {
    const chat = history(root);
    try {
      const name = chat.binding()?.name;
      if (name && /^[a-f0-9-]{36}$/.test(name)) root = join(root, name);
    } finally { chat.close(); }
  }
  if (target) mkdirSync(root, { recursive: true });
  const registry = createResume({ root, dataDir });
  try {
    return target ? registry.bind({ threadId, ...target }) : registry.lookup(threadId);
  } finally {
    registry.close();
  }
}

export async function chatBranch(req, res, botId, root, store, skip) {
  const body = await readBody(req, 2048);
  const { action, threadId, messageId } = body ?? {};
  const bot = store.bot(botId);
  const task = bot && store.activeTask(botId);
  const owned = bot && ownerChats(bot, skip());
  if (!task || task.threadId !== threadId || !owned.includes(threadId)) {
    return json(res, 409, { error: "This conversation has changed." });
  }
  const chat = branchChat(root, threadId);
  const source = chat?.bot();
  if (source?.id !== botId) return json(res, 409, { error: "Wait for the conversation to connect." });
  if (source.busy || pending.has(botId)) return json(res, 409, { error: "Wait for this conversation to finish." });
  const parent = task.forkedFrom?.threadId;
  if (action === "open") {
    const id = body.target;
    if (!owned.includes(id) || !(id === parent || store.taskByThread(botId, id)?.forkedFrom?.threadId === threadId)) {
      return json(res, 404, { error: "Conversation not found." });
    }
    return json(res, 200, { threadId: id });
  }
  const merge = action === "merge";
  if (merge ? !parent || !owned.includes(parent) || messageId !== undefined : action !== "fork") {
    return json(res, 400, { error: "Invalid branch action." });
  }
  const rows = source.messages;
  const index = rows.findLastIndex(row => row.role === "bot" && row.kind === "text" && !row.from &&
    !row.stopped && row.text && (messageId === undefined || messageId === row.id));
  const prompt = rows.slice(0, index).findLast(row => row.role === "user" && row.kind === "text");
  const key = index >= 0 && chat.replyKey?.(rows[index].id);
  if (index < 0 || (!prompt && !key)) return json(res, 409, { error: "Choose a completed reply in this conversation." });
  const point = rows[index].id;
  pending.add(botId);
  try {
    const target = merge && binding(root, parent);
    if (merge && !target) return json(res, 409, { error: "The source conversation is unavailable." });
    if (merge && task.forkedFrom.mergedThrough === point) return json(res, 200, { threadId: parent });
    const match = key ? row => row.messageId === key : prompt.sendId ?? (row => nativeMessageId(row) === point);
    const result = await chat.branch(threadId, match, target || undefined);
    if (merge) {
      task.forkedFrom.mergedThrough = point;
      store.saveBots();
      return json(res, 200, { threadId: parent });
    }
    const title = (prompt?.text ?? rows[index].text).trim().replace(/\s+/g, " ").slice(0, 60);
    const child = store.createTask(botId, title, false);
    binding(root, child.threadId, result);
    const copy = history(folder(root, child.threadId));
    try {
      copy.select(source.modelSelection);
    } finally {
      copy.close();
    }
    child.cwd = task.cwd;
    child.forkedFrom = { threadId, messageId: point };
    store.saveBots();
    return json(res, 200, { threadId: child.threadId });
  } catch {
    return json(res, 409, { error: merge ? "Could not merge back. Check the source conversation for pending work."
      : "Could not fork this reply. Choose a completed turn in the new chat." });
  } finally {
    pending.delete(botId);
  }
}
