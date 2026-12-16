import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { listBackups, readBackupBot, writeBackup } from "../backup.ts";
import { BACKUP_MAX_BYTES, DATA_DIR } from "../config.ts";
import * as db from "../message-db.ts";
import { createMediaIndex } from "../media-index.ts";
import { redactSecretsInText } from "../redact.ts";
import { Store, type Message } from "../store.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { createThreadRoutes } from "../thread-routes.ts";
import { chatFolder, history, recoverChatRecords } from "./history.ts";
import { remoteContext, withEarlierPlans } from "./record.ts";

const selection = () => ({ instanceId: "codex", model: "test" });
const sessions = new Set<{ close(): void }>();
function open(store: Store, threadId: string) {
  const folder = chatFolder(DATA_DIR, threadId);
  mkdirSync(folder, { recursive: true });
  const session = history(folder, { store, threadId });
  sessions.add(session);
  return session;
}
function close(session: { close(): void }) {
  sessions.delete(session);
  session.close();
}
function fixture() {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Test" }, { seedMessages: false });
  const thread = bot.threadId;
  return { store, bot, thread, chat: open(store, thread) };
}
const row = (id: string, role: Message["role"], parentId: string | null = null): Message =>
  ({ id, role, parentId, at: Date.now(), kind: "text", text: "orchard " + id });

it("tells the bot what was said while it was busy, once", () => {
  const typed: Message = { ...row("typed", "user"), text: "yes do it", quick: { state: "asked" } };
  const fast: Message = { ...row("fast", "bot"), text: "Starting now.", quick: { state: "answer", askId: "typed" } };
  const queued: Message = { ...row("queued", "user"), text: "later", queueId: "q1", quick: { state: "handoff" } };
  const rows = [{ ...row("offer", "bot"), text: "The plan: ship tonight." }, typed, fast, queued, { ...row("line", "user"), text: "later" }];
  const context = remoteContext(rows, () => false);
  expect(context).toContain('{"author":"user","text":"yes do it"}\n{"author":"bot, fast reply","text":"Starting now."}');
  expect(context.split('"later"')).toHaveLength(2);
  expect(withEarlierPlans(rows, "")).toContain('{"role":"user","text":"yes do it"}');
});

afterEach(() => {
  for (const session of sessions) close(session);
  db.closeMessageDb();
  removeTestData(DATA_DIR);
});

it("1 copies rows, edits and stops by id without notifying any turn or wake listener", async () => {
  const { store, chat, thread } = fixture();
  await chat.recover(() => []);
  const heard = vi.fn();
  store.onChange(heard);
  const question = { ...row("u", "user"), from: { botId: "source", name: "Peer", color: "blue" }, sendId: "send" };
  const answer = { ...row("a", "bot", "u"), replyToId: "u", pictures: { chart: "chart.png" } };
  const edit = { ...answer, text: "edited", stopped: true as const };
  chat.record({ kind: "message", message: question });
  chat.record({ kind: "message", message: answer });
  chat.record({ kind: "message.patch", message: edit });
  chat.record({ kind: "message.patch", message: edit });
  expect(store.activePath(thread)).toEqual([question, edit]);
  expect(store.activeLeaf(thread)).toBe("a");
  expect(heard).not.toHaveBeenCalled();
});

it("1 keeps both branches and moves the head only for an append, including after an old edit", async () => {
  const { store, chat, thread } = fixture();
  await chat.recover(() => []);
  for (const message of [row("u", "user"), row("a", "bot", "u"), row("b", "bot", "u")]) chat.record({ kind: "message", message });
  chat.record({ kind: "message.patch", message: { ...row("a", "bot", "u"), text: "old branch" } });
  expect(store.activePath(thread).map(m => m.id)).toEqual(["u", "b"]);
  expect(db.readMessage(thread, "a")?.text).toBe("old branch");
  close(chat);
  expect((await open(store, thread).recover(() => store.activePath(thread))).map(m => m.id)).toEqual(["u", "b"]);
});

it("1 removes deleted bot content and restores its parent as the selected head", async () => {
  const { store, chat, thread } = fixture();
  const parent = store.appendMessage(thread, row("u", "user"));
  const obsolete = store.appendMessage(thread, row("gone", "bot", parent.id));
  await chat.recover(() => store.activePath(thread));
  chat.record({ kind: "message.deleted", message: obsolete });
  expect(db.searchMessages("orchard gone", 2, thread)).toEqual([]);
  expect(store.activeLeaf(thread)).toBe(parent.id);
  expect(JSON.stringify(store.messagesFor(thread))).not.toContain("orchard gone");
});

it("1 replays an interrupted write once, then leaves a later legacy head alone", async () => {
  const { store, chat, thread } = fixture();
  await chat.recover(() => []);
  const bot = row("saved", "bot");
  store.setSyncWriter(() => { throw new Error("simulated interruption"); });
  try { chat.record({ kind: "message", message: bot }); } catch (e) { expect(String(e)).toContain("interruption"); }
  expect(db.readMessage(thread, bot.id)).toBeFalsy();
  close(chat);
  db.closeMessageDb();
  const next = new Store(selection);
  const recovered = open(next, thread);
  await recovered.recover(() => next.activePath(thread));
  close(recovered);
  next.appendMessage(thread, { role: "user", kind: "text", text: "later" });
  await open(next, thread).recover(() => next.activePath(thread));
  expect(next.activePath(thread).map(m => m.text)).toEqual(["orchard saved", "later"]);
});

it.each(["pending", "backfill"])("saves a %s reply without replacing the newer conversation on either open", async source => {
  const { store, chat, thread } = fixture();
  const prompt = store.appendMessage(thread, row("prompt", "user"));
  const reply = row("reply", "bot", prompt.id);
  if (source === "pending") {
    await chat.recover();
    store.setSyncWriter(() => { throw new Error("interrupted"); });
    expect(() => chat.record({ kind: "message", message: reply })).toThrow("interrupted");
  } else {
    const isolated = history(chatFolder(DATA_DIR, thread));
    isolated.record({ kind: "message", message: reply });
    isolated.close();
  }
  close(chat);
  db.closeMessageDb();
  const legacy = new Store(selection);
  legacy.appendMessage(thread, { role: "user", kind: "text", text: "later" });
  legacy.appendMessage(thread, { role: "bot", kind: "text", text: "latest" });
  for (let i = 0; i < 2; i++) {
    db.closeMessageDb();
    const next = new Store(selection);
    await recoverChatRecords(DATA_DIR, { store: next });
    const reopened = open(next, thread);
    expect((await reopened.recover()).map(m => m.text)).toEqual([prompt.text, "later", "latest"]);
    expect(db.readMessage(thread, reply.id)).toEqual(reply);
    close(reopened);
  }
});

it("1 keeps a newer edit after a crash between the shared commit and its acknowledgement", async () => {
  const { store, chat, thread } = fixture();
  await chat.recover();
  const answer = row("a", "bot");
  chat.record({ kind: "message", message: answer });
  const file = new DatabaseSync(join(chatFolder(DATA_DIR, thread), "chat.sqlite"));
  try {
    file.exec("CREATE TRIGGER crash BEFORE DELETE ON state WHEN old.key = 'pending' BEGIN SELECT RAISE(ABORT, 'crash'); END");
    expect(() => chat.record({ kind: "message.patch", message: { ...answer, text: "edit" } })).toThrow("crash");
    expect(db.readMessage(thread, answer.id)?.text).toBe("edit");
    file.exec("DROP TRIGGER crash");
  } finally { file.close(); }
  close(chat);
  store.patchMessage(thread, answer.id, { text: "later" });
  const written = vi.fn();
  store.onBeforeWrite(written);
  const reopened = await open(store, thread).recover();
  expect(reopened.map(m => m.text)).toEqual(["later"]);
  expect(written).not.toHaveBeenCalled();
});

it("1 preserves an earlier quote and picture when an edit only changes the text", async () => {
  const { store, chat, thread } = fixture();
  await chat.recover();
  const answer = row("a", "bot", "q");
  chat.record({ kind: "message", message: row("q", "user") });
  chat.record({ kind: "message", message: { ...answer, replyToId: "q", pictures: { chart: "chart.png" } } });
  chat.record({ kind: "message.patch", message: { ...answer, text: "edited" } });
  expect(store.row(thread, "a")).toMatchObject({ text: "edited", replyToId: "q", pictures: { chart: "chart.png" } });
});

it("2 refreshes an already open media index on a new answer and its deletion", async () => {
  const { store, chat, thread } = fixture();
  await chat.recover();
  const index = createMediaIndex(store);
  const first = await index(thread);
  const answer = { ...row("a", "bot"), text: "![chart](chart.png)", pictures: { "chart.png": "chart.png" } };
  chat.record({ kind: "message", message: answer });
  const second = await index(thread, first.v);
  expect(second).toMatchObject({ ids: ["a"], ref: ["/api/attachments/chart.png"] });
  chat.record({ kind: "message.deleted", message: answer });
  expect(await index(thread, second.v)).toMatchObject({ ids: [] });
});

it("2 a backup restores the selected head, original ids, quote and picture reference", async () => {
  const { bot, chat, thread } = fixture();
  await chat.recover(() => []);
  const reply = { ...row("b", "bot", "a"), replyToId: "a", pictures: { chart: "chart.png" } };
  chat.record({ kind: "message", message: row("a", "user") });
  chat.record({ kind: "message", message: reply });
  mkdirSync(join(DATA_DIR, "attachments"), { recursive: true });
  writeFileSync(join(DATA_DIR, "attachments", "chart.png"), "synthetic");
  const dir = mkdtempSync(join(testHome(), "record-backup-"));
  await writeBackup({ dataDir: DATA_DIR, dir, maxBytes: BACKUP_MAX_BYTES, syncFolders: [], now: Date.now() });
  const [entry] = listBackups(dir);
  const saved = readBackupBot(entry.path, bot.id)!.threads[0];
  expect(saved).toMatchObject({ threadId: thread, activeLeafId: "b", messages: [{ id: "a" }, reply] });
  expect(readFileSync(join(entry.path, "attachments", "chart.png"), "utf8")).toBe("synthetic");
  const restored = new Store(selection);
  const target = restored.createBot({}, { seedMessages: false });
  restored.adoptSyncedTask(target.id, { threadId: "restored", title: "Test", createdAt: 1 }, saved.messages, saved.activeLeafId, true);
  expect(restored.activePath("restored")).toEqual(saved.messages);
});

it.each(["json", "markdown"])("2 existing %s export reads a new answer", async format => {
  const { store, chat, thread } = fixture();
  await chat.recover(() => []);
  chat.record({ kind: "message", message: row("export", "bot") });
  // SAFETY: exportThread uses only the data directory, store, settings and public row projection.
  const routes = createThreadRoutes({ dataDir: DATA_DIR, store, cfg: {}, clientMessage: (m: Message) => m } as Parameters<typeof createThreadRoutes>[0]);
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  const end = vi.spyOn(response, "end");
  await routes.exportThread(response, /^(.+)$/.exec(thread)!, new URL("http://localhost/?format=" + format));
  expect(end).toHaveBeenCalledWith(expect.stringContaining("orchard export"));
});

it("2 the shipping search reader finds a new answer", async () => {
  const { chat, thread } = fixture();
  await chat.recover(() => []);
  chat.record({ kind: "message", message: row("searchable", "bot") });
  expect(db.searchMessages("orchard searchable", 5, thread).map(hit => hit.messageId)).toEqual(["searchable"]);
});

it("3 the .333 reader sees B after A and .334 sees C exactly once after rollback", async () => {
  const { store, bot, thread, chat } = fixture();
  const a = store.appendMessage(thread, row("A", "user"));
  store.setResumeCursor(bot.id, "codex", "old", thread);
  await chat.recover(() => store.activePath(thread));
  chat.record({ kind: "message", message: row("B", "bot", a.id) });
  close(chat);
  db.closeMessageDb();
  const old = new Store(selection);
  // readThread is unchanged from v1.0.333.
  expect.soft(db.readThread(thread, join(DATA_DIR, "messages-" + thread + ".json")).messages.map(m => m.id)).toEqual(["A", "B"]);
  expect.soft(old.taskByThread(bot.id, thread)?.resumeCursors).toEqual({});
  expect.soft(old.bot(bot.id)?.resumeCursors).toEqual({});
  old.appendMessage(thread, { ...row("C", "user"), parentId: old.activeLeaf(thread) });
  db.closeMessageDb();
  const newer = new Store(selection);
  const rows = await open(newer, thread).recover(() => newer.activePath(thread));
  expect(rows.map(m => m.id)).toEqual(["A", "B", "C"]);
});

it.each(["startup", "sync"])("5 %s preserves a chat previously known only to the new engine", async source => {
  const { store, bot } = fixture();
  store.appendMessage(bot.threadId, row("older", "bot"));
  const { threadId } = store.createTask(bot.id)!;
  const folder = chatFolder(DATA_DIR, threadId);
  mkdirSync(folder, { recursive: true });
  const isolated = history(folder);
  isolated.record({ kind: "message", message: row("newer", "bot") });
  isolated.close();
  const next = new Store(selection);
  if (source === "startup") next.followNewestTask(bot.id);
  else next.adoptSyncedTask(bot.id, { threadId: "remote", title: "Other", createdAt: 1 }, [row("peer", "user")], "peer", true);
  expect(next.taskByThread(bot.id, threadId)).toBeDefined();
  await recoverChatRecords(DATA_DIR, { store: next });
  expect(next.activePath(threadId).map(m => m.id)).toEqual(["newer"]);
});

it("6 never stores bot secrets in partials, completed rows or errors", async () => {
  const { chat, thread } = fixture();
  await chat.recover(() => []);
  const secret = "sk-" + "x".repeat(44);
  expect(redactSecretsInText(secret)).not.toContain(secret);
  for (const delta of [secret.slice(0, 12), secret.slice(12)]) chat.record({ kind: "runtime", event: { type: "content.delta", delta } });
  const file = join(chatFolder(DATA_DIR, thread), "chat.sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    expect.soft(JSON.stringify(reader.prepare("SELECT body FROM state").all())).not.toContain(secret);
    chat.record({ kind: "message", message: { ...row("e", "bot"), kind: "activity", tool: { name: "error: " + secret, ok: false } } });
    chat.record({ kind: "message", message: { ...row("r", "bot"), text: secret } });
    expect(JSON.stringify(reader.prepare("SELECT body FROM messages").all())).not.toContain(secret);
    expect(db.readMessage(thread, "r")?.text).toBe(redactSecretsInText(secret));
  } finally { reader.close(); }
});

it.each(["legacy", "native"])("7 yields while opening 200,000 %s rows and writing the next turn", async source => {
  const { store, chat, thread } = fixture();
  const count = 200_000;
  if (source === "native") {
    const file = new DatabaseSync(join(chatFolder(DATA_DIR, thread), "chat.sqlite"));
    try {
      const save = file.prepare("INSERT INTO messages VALUES (?, ?)");
      file.exec("BEGIN");
      for (let n = 0; n < count; n++) {
        const item = row(String(n), "bot", n ? String(n - 1) : null);
        save.run(item.id, JSON.stringify(item));
      }
      file.exec("COMMIT");
    } finally { file.close(); }
  } else db.withMessageTransaction(handle => {
    for (let n = 0; n < count; n += 500) {
      const batch = Array.from({ length: 500 }, (_, k) => row(String(n + k), "bot", n + k ? String(n + k - 1) : null));
      db.applySyncedRows(thread, batch, batch.at(-1)!.id, handle);
    }
  });
  let beats = 0, gap = 0;
  const start = performance.now();
  let last = start;
  const tick = () => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
    beats++;
  };
  const interval = setInterval(tick, 5);
  try {
    const messages = await chat.recover(() => store.activePath(thread));
    const ready = performance.now();
    chat.record({ kind: "message", message: row("last", "user", String(count - 1)) });
    tick();
    console.info("200k chat", source, { openMs: Math.round(ready - start), appendMs: Math.round(last - ready), beats, maxGapMs: Math.round(gap) });
    expect(messages).toHaveLength(count);
    expect(beats).toBeGreaterThan(2);
    expect(db.storedHead(thread)).toBe("last");
  } finally { clearInterval(interval); }
}, 180_000);
