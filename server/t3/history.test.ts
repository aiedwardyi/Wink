import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { testHome } from "../testing/test-home.ts";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { desktopSupportDir } from "../data-dir.ts";
import { closeMessageDb } from "../message-db.ts";
import { Store } from "../store.ts";
import { ensureWorkspace, memorySystemPrompt } from "../workspace.ts";
import { history } from "./history.ts";

it("reopens the user's existing chat, new turn and memory in the same Wink home", () => {
  expect(DATA_DIR).toBe(join(testHome(), ".orbit"));
  expect(desktopSupportDir()).toBe(DATA_DIR);
  const selection = () => ({ instanceId: "codex", model: "gpt-5.4" });
  const original = new Store(selection);
  const bot = original.createBot({ name: "Atlas" });
  original.appendMessage(bot.threadId, { kind: "text", role: "bot", text: "Earlier reply" });
  writeFileSync(join(ensureWorkspace(bot.id), "MEMORY.md"), "The project is called Clover.");
  closeMessageDb();

  const folder = join(DATA_DIR, "chats", createHash("sha256").update(bot.threadId).digest("hex"));
  mkdirSync(folder, { recursive: true });
  for (const restart of [false, true]) {
    const store = new Store(selection);
    expect(store.bot(bot.id)?.name).toBe("Atlas");
    expect(memorySystemPrompt(bot.id, true)).toContain("Clover");
    const chat = history(folder);
    try {
      const rows = chat.recover(() => store.activePath(bot.threadId));
      expect(rows.map(row => row.text)).toEqual(restart ? ["Earlier reply", "Follow-up", "New reply"] : ["Earlier reply"]);
      if (!restart) {
        chat.record({ kind: "message", message: { id: "ask", role: "user", kind: "text", text: "Follow-up", parentId: rows[0].id, at: Date.now() } });
        chat.record({ kind: "message", message: { id: "answer", role: "bot", kind: "text", text: "New reply", parentId: "ask", at: Date.now() } });
      }
    } finally {
      chat.close();
      closeMessageDb();
    }
  }
});

it("waits for another reader of a chat's file instead of losing the message", async () => {
  const folder = mkdtempSync(join(testHome(), "busy-chat-"));
  const chat = history(folder);
  const reader = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData, { readOnly: true });
    db.exec("BEGIN");
    db.prepare("SELECT id FROM messages").all();
    parentPort.postMessage("reading");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);
  `, { eval: true, workerData: join(folder, "chat.sqlite") });
  try {
    await once(reader, "message");
    chat.record({ kind: "message", message: { id: "ask", role: "user", kind: "text", text: "Hello", at: Date.now() } });
    expect(chat.message("ask")?.text).toBe("Hello");
    await once(reader, "exit");
  } finally {
    await reader.terminate();
    chat.close();
  }
});
