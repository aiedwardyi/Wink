import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { personalInstructions } from "../../lab/t3/live/context.mjs";
import { promptWithReply } from "../replies.ts";
import { chatFolder, history } from "./history.ts";

// T3 already stores the queued text, order and run state. Keep only the
// routing information needed to expand its opaque prefix across host restarts.
export function createPickup(root, { lookup, context, record }, internal = new Map()) {
  const db = new DatabaseSync(join(root, "chat-inputs.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS inputs (
    id TEXT PRIMARY KEY, botId TEXT NOT NULL, threadId TEXT NOT NULL,
    cwd TEXT NOT NULL, replyToId TEXT NOT NULL, length INTEGER NOT NULL,
    UNIQUE (botId, threadId, cwd, replyToId, length)
  ) STRICT`);
  const insert = db.prepare("INSERT OR IGNORE INTO inputs VALUES (?, ?, ?, ?, ?, ?)");
  const find = db.prepare("SELECT id FROM inputs WHERE botId = ? AND threadId = ? AND cwd = ? AND replyToId = ? AND length = ?");
  const read = db.prepare("SELECT * FROM inputs WHERE id = ?");

  function prepareTurn(bot, text, replyToId, hidden, previous = "") {
    const { id: botId, threadId, cwd } = bot;
    let id;
    if (hidden) {
      // Private service inputs live with their caller, across engine restarts
      // but never on disk. Only the provider sees them.
      id = randomUUID();
      internal.set(id, { botId, threadId, cwd, replyToId, length: text.length, text, previous });
    } else {
      const scope = [botId, threadId, cwd, replyToId ?? "", text.length];
      insert.run(randomUUID(), ...scope);
      id = find.get(...scope).id;
      if (previous) internal.set(id, { botId, threadId, cwd, replyToId, length: text.length, previous });
    }
    return { text: "[wink:" + id + "]\n" + (hidden ? "" : text) };
  }

  function resolve(id) {
    const input = internal.get(id) ?? read.get(id);
    if (!input) return;
    const bot = lookup(input.threadId, true);
    if (!bot || bot.id !== input.botId || bot.threadId !== input.threadId || bot.cwd !== input.cwd) return;
    let quote = "";
    if (input.replyToId) {
      if (record) {
        quote = promptWithReply("", record.store.messagesFor(input.threadId).find(row => row.id === input.replyToId));
      } else {
        const store = history(chatFolder(root, input.threadId));
        try { quote = promptWithReply("", store.message(input.replyToId)); }
        finally { store.close(); }
      }
      if (!quote) return;
    }
    const instructions = personalInstructions(bot, input.length) + context(bot) + (input.previous ?? "");
    internal.delete(id);
    if (input.text !== undefined) {
      return instructions + "\n\n" + quote + input.text;
    }
    return instructions + "\n\n[Now reply to the user's latest message:]\n" + quote;
  }

  function attach(child) {
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", line => {
      const match = /^wink:pickup:([a-f0-9-]{36}):([a-f0-9-]{36})$/.exec(line);
      if (!match || !child.stdin.writable) return;
      const [, request, id] = match;
      let instructions;
      try { instructions = resolve(id); }
      catch { /* A missing binding or unavailable project must fail the turn. */ }
      child.stdin.write(JSON.stringify({ request, id, instructions: instructions ?? null }) + "\n");
    });
  }
  return { prepareTurn, resolve, attach, close() { if (db.isOpen) db.close(); } };
}
