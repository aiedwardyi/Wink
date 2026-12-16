import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { testHome } from "../testing/test-home.ts";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { desktopSupportDir } from "../data-dir.ts";
import { closeMessageDb, scanThreadRows } from "../message-db.ts";
import { Store, type Message } from "../store.ts";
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

it.each([
  ["1.0.335", "completed"],
  ["1.0.339", "completed"],
  ["1.0.339", "interrupted"],
])("keeps the same chat head and order across two reopens from %s when the first turn was %s", async (version, first) => {
  const { threadProjection } = await vi.importActual<any>("../../lab/t3/runtime/projection.mjs");
  const { nativeTurns, nativeMessageId } = await vi.importActual<any>("./screen-turns.mjs");
  const selection = () => ({ instanceId: "codex", model: "test" });
  const original = new Store(selection);
  const { threadId } = original.createBot({ name: "Upgrade" }, { seedMessages: false });
  const folder = mkdtempSync(join(testHome(), "upgrade-chat-"));
  const runs = ["0", "1"].map(id => ({ id, threadId: "native", rootNodeId: "root", userMessageId: "u" + id,
    ordinal: Number(id) + 1, status: id === "0" ? first : "completed", modelSelection: selection() }));
  const turnItems = runs.flatMap(({ id, userMessageId }) => {
    const row = { threadId: "native", runId: id, nodeId: "root", status: "completed" };
    return [
      { ...row, type: "user_message", ordinal: 1, id: userMessageId, messageId: userMessageId, text: "Request " + id },
      { ...row, type: "assistant_message", ordinal: 2, id: "p" + id, messageId: "p" + id, phase: "commentary", text: "Working " + id },
      { ...row, type: "assistant_message", ordinal: 3, id: "a" + id, messageId: "a" + id, text: "Done " + id },
    ];
  }).filter(row => first !== "interrupted" || row.id !== "a0");
  const expected = first === "interrupted" ? ["Request 0", "Request 1", "Done 1"] : ["Request 0", "Done 0", "Request 1", "Done 1"];
  // Older chats had only the shared transcript. Native chats also tracked the input and saved the final reply.
  const prior = version === "1.0.339" ? history(folder, { store: original, threadId }) : undefined;
  try {
    await prior?.recover();
    for (const row of turnItems) {
      if ("phase" in row && row.phase === "commentary") continue;
      const role = row.type === "user_message" ? "user" : "bot";
      if (prior) {
        if (role === "user") prior.trackNative(row.messageId);
        prior.record({ kind: "message", message: { id: nativeMessageId(row), role, kind: "text", text: row.text, at: Date.now() } });
      } else original.appendMessage(threadId, { role, kind: "text", text: row.text });
    }
  } finally {
    prior?.close();
  }
  const head = original.activeLeaf(threadId);
  const saved = scanThreadRows(threadId).messages;
  closeMessageDb();
  for (const snapshotSequence of [1, 2]) {
    const store = new Store(selection);
    const chat = history(folder, { store, threadId });
    try {
      await chat.recover();
      const projection = threadProjection("native");
      const frame = { kind: "snapshot", snapshotSequence, projection: {
        thread: { id: "native" }, runs, attempts: [], nodes: [], providerTurns: [], turnItems,
      } };
      projection.update([frame]);
      const native = nativeTurns(chat, (message: Message) => chat.record({ kind: "message", message }));
      if (snapshotSequence === 1) native.observe([frame], projection);
      else projection.watchWorkers((frames: unknown[]) => native.observe(frames, projection));
      expect(store.activePath(threadId).map(row => row.text)).toEqual(expected);
      expect(store.activeLeaf(threadId)).toBe(head);
      expect(scanThreadRows(threadId).messages).toEqual(saved);
    } finally {
      chat.close();
      closeMessageDb();
    }
  }
});
