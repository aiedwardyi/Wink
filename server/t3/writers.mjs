import { Refusal } from "../../lab/t3/chat/chat.ts";

// Hold the same bot across provider preparation, native queue pickup and Stop.
// A bot frame can arrive before the send RPC returns, including on failure.
export function chatWriters({ occupied, writers = new Map(), busyRejection }) {
  const preparing = new Map();
  const native = new Set();
  // A run typed in the chat screen holds the bot until it ends, like one sent through write().
  function hold({ id, threadId }, running) {
    if (running) {
      native.add(threadId);
      if (!writers.has(id)) writers.set(id, threadId);
    } else native.delete(threadId);
  }
  function idle({ id, threadId }) {
    if (!native.has(threadId) && !preparing.has(id) && writers.get(id) === threadId) writers.delete(id);
  }
  async function write(bot, chat, work) {
    const { id, threadId } = bot;
    const held = writers.get(id);
    if (held ? held !== threadId : occupied?.(id, threadId)) {
      throw busyRejection?.("Working in another chat") ?? new Refusal(409, "Working in another chat");
    }
    writers.set(id, threadId);
    preparing.set(id, (preparing.get(id) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const count = preparing.get(id) - 1;
      if (count) preparing.set(id, count);
      else preparing.delete(id);
      if (!chat.snapshot().bots[0].busy) idle(bot);
    }
  }
  return { write, hold, idle, writer: id => writers.get(id) };
}
