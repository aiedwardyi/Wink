// A long chat is read in pages once, then by what changed.
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import * as db from "../message-db.ts";
import { redactBotAuthored, Store, type Message } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { workerEventsByPath } from "../thread-cache.ts";
import { chatRecord, mergeHistory, transcriptRow } from "./record.ts";
import { chatFolder, history } from "./history.ts";

const opened = new Set<{ close(): void }>();
afterEach(() => {
  for (const item of opened) item.close();
  opened.clear();
  vi.restoreAllMocks();
  db.closeMessageDb();
  removeTestData(DATA_DIR);
});

const text = (id: string, parentId?: string | null): Message => ({ id, parentId, role: "bot", kind: "text", text: "orchard " + id, at: 1 });

function longChat(count: number, limit = 100) {
  const store = new Store(() => ({ instanceId: "codex", model: "test" }));
  const { threadId } = store.createBot({ name: "Test" }, { seedMessages: false });
  db.withMessageTransaction(() => {
    for (let i = 0; i < count; i++) db.insertMessage(threadId, text("r" + i, i ? "r" + (i - 1) : null));
    db.setActiveLeaf(threadId, "r" + (count - 1));
  });
  return { store, threadId, ...reader(store, threadId, limit) };
}
function reader(store: Store, threadId: string, limit = 100) {
  const file = new DatabaseSync(":memory:");
  file.exec("CREATE TABLE messages(id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT; CREATE TABLE state(key TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT");
  const clientMessage = vi.fn((row: Message) => redactBotAuthored(row));
  const record = chatRecord(file, { store, threadId, clientMessage, longChat: limit });
  const item = { close() { record.close(); file.close(); opened.delete(item); } };
  opened.add(item);
  return { record, clientMessage, close: item.close };
}
/** Runs `change` each time the read lets the server work, at most `limit` times. */
async function during<T>(read: Promise<T>, limit: number, change: () => void) {
  let reading = true, changes = 0;
  const done = read.finally(() => { reading = false; });
  while (reading && changes < limit) { change(); changes++; await nextTurn(); }
  return { rows: await done, changes };
}
const whole = (threadId: string) => [...db.activePathBack(threadId) ?? []].reverse().map(row => transcriptRow(redactBotAuthored(row)));

it("reads a long chat in pages, not one query per row", async () => {
  const { threadId } = longChat(3_000);
  // SAFETY: every prepared statement shares the StatementSync prototype.
  const statement = Object.getPrototypeOf(db.messageDatabase().prepare("SELECT 1"));
  const reads = [vi.spyOn(statement, "get"), vi.spyOn(statement, "all")];
  expect([...db.activePathBack(threadId)!]).toHaveLength(3_000);
  expect(reads.reduce((sum, spy) => sum + spy.mock.calls.length, 0)).toBeLessThan(30);
});

it("reads only what is new after a turn, and nothing after a sync commit", async () => {
  const { store, threadId, record, clientMessage } = longChat(500);
  const first = await record.readPath();
  clientMessage.mockClear();
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "new" });
  store.patchMessage(threadId, "r20", { text: "edited" });
  const next = await record.refresh();
  expect(next).toEqual(whole(threadId));
  expect(next![499]).toBe(first[499]);
  expect(clientMessage).toHaveBeenCalledTimes(2);

  clientMessage.mockClear();
  const worker = new DatabaseSync(db.messageDbFile());
  try { worker.exec("CREATE TABLE staging(id INTEGER) STRICT; INSERT INTO staging VALUES (1)"); } finally { worker.close(); }
  expect(await record.refresh()).toBeUndefined();
  expect(clientMessage).not.toHaveBeenCalled();
});

it("finishes the first read while sync keeps committing", async () => {
  const { threadId, record, clientMessage } = longChat(3_000);
  const worker = new DatabaseSync(db.messageDbFile());
  opened.add(worker);
  worker.exec("CREATE TABLE staging(id INTEGER) STRICT");
  const { rows, changes } = await during(record.readPath(), 200, () => worker.exec("INSERT INTO staging VALUES (1)"));
  expect(changes).toBeGreaterThan(10);
  expect(clientMessage).toHaveBeenCalledTimes(3_000);
  expect(rows).toEqual(whole(threadId));
});

it("adds what arrives during the first read instead of starting over", async () => {
  const { store, threadId, record, clientMessage } = longChat(3_000);
  let step = 0;
  const { rows, changes } = await during(record.readPath().then(found => ({ found, now: whole(threadId) })), 200, () => {
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "arrived " + step });
    store.patchMessage(threadId, "r" + (2_999 - 97 * step++), { text: "edited" });
  });
  expect(changes).toBeGreaterThan(10);
  expect(rows.found).toEqual(rows.now);
  expect(clientMessage.mock.calls.length).toBeLessThan(3_100);
});

it("keeps two reads at once apart", async () => {
  const { store, threadId, record } = longChat(3_000);
  const first = record.readPath();
  await nextTurn();
  store.patchMessage(threadId, "r2990", { text: "edited" });
  const second = record.readPath();
  expect(await first).toEqual(whole(threadId));
  expect(await second).toEqual(whole(threadId));
});

it("publishes only the rows that changed", async () => {
  const { store, threadId, record } = longChat(500);
  let shown = await record.readPath();
  const chat = { snapshot: () => ({ bots: [{ messages: shown }] }), replaceHistory(rows: Message[]) { shown = rows; } };
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "new" });
  store.patchMessage(threadId, "r20", { text: "edited" });
  const published: string[] = [];
  const compared = vi.spyOn(JSON, "stringify");
  await record.refresh(undefined, rows => mergeHistory(chat, rows, threadId, frame => { published.push(frame.kind + " " + frame.message.text); }));
  expect(compared.mock.calls.length).toBeLessThan(20);
  expect(published).toEqual(["message.patch edited", "message new"]);
  expect(shown).toEqual(whole(threadId));
});

it("leaves the omitted row out without forgetting the rest", async () => {
  const { store, threadId, record, clientMessage } = longChat(500);
  const sent = store.appendMessage(threadId, { role: "user", kind: "text", text: "sent" });
  expect((await record.readPath(sent.id)).at(-1)?.id).toBe("r499");
  clientMessage.mockClear();
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "answer" });
  expect((await record.refresh(sent.id))!.slice(-2).map(row => row.text)).toEqual(["orchard r499", "answer"]);
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "more" });
  expect((await record.refresh())!.slice(-3).map(row => row.text)).toEqual(["sent", "answer", "more"]);
  expect(clientMessage.mock.calls.length).toBeLessThan(5);
});

/** Every kind of change a chat can see, in a repeatable random order. Moving a row can make it its own ancestor. */
function changer(threadId: string, count: number, usual = 0, moves = true) {
  let seed = 1216, made = 0;
  const random = (below: number) => { seed = seed * 48271 % 2147483647; return seed % below; };
  const ids = Array.from({ length: count }, (_, i) => "r" + i);
  const pick = () => ids[Math.max(0, ids.length - 1 - random(random(3) ? 40 : ids.length))];
  const missing: string[] = [];
  function change() {
    const id = "s" + made++;
    const head = db.storedHead(threadId)!;
    const kind = random(usual + 1) ? random(13) : random(20);
    if (kind < 9) { db.appendMessage(threadId, text(id, head)); ids.push(id); }
    else if (kind < 13) db.updateMessage(threadId, { ...db.readMessage(threadId, pick()) ?? text(id, head), text: "edit " + made });
    else if (kind === 13) { db.appendMessage(threadId, text(id, pick())); ids.push(id); }
    else if (kind === 14) db.setActiveLeaf(threadId, pick());
    else if (kind === 15) { const row = db.readMessage(threadId, pick()); if (row) db.insertMessage(threadId, { ...row, text: "stored again " + made }); }
    else if (kind === 16 && moves) { const row = db.readMessage(threadId, pick()); if (row) db.updateMessage(threadId, { ...row, parentId: pick() }); }
    else if (kind === 17) { db.insertMessage(threadId, text(id)); db.setActiveLeaf(threadId, id); ids.push(id); }
    else if (kind === 18) { const gone = pick(); db.messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(threadId, gone); missing.push(gone); }
    else if (missing.length && moves) db.insertMessage(threadId, text(missing.pop()!, pick()));
  }
  /** Keeps the chat long enough to be read by its changes. */
  const grow = (rows: number) => db.withMessageTransaction(() => {
    for (let i = 0; i < rows; i++) { const id = "f" + made++; db.insertMessage(threadId, text(id, db.storedHead(threadId)!)); db.setActiveLeaf(threadId, id); ids.push(id); }
  });
  return { change, grow, random };
}

it("equals a full read after any change", async () => {
  const { threadId, record } = longChat(300);
  const { change, grow, random } = changer(threadId, 300);
  let rows = await record.readPath(), reused = 0, full = 0;
  for (let step = 0; step < 400; step++) {
    for (let changes = 1 + random(3); changes > 0; changes--) change();
    const before = rows;
    rows = await record.refresh() ?? rows;
    expect(rows, "step " + step).toEqual(whole(threadId));
    if (rows !== before && rows[0] === before[0]) reused++;
    else if (rows !== before) full++;
    if (rows.length < 150) grow(200);
  }
  expect(reused).toBeGreaterThan(50);
  expect(full).toBeGreaterThan(20);
});

it("equals a full read when anything changes while it reads", async () => {
  const { store, threadId } = longChat(1_500);
  const { change, grow } = changer(threadId, 1_500, 8);
  let once = 0, again = 0;
  for (let step = 0; step < 120; step++) {
    const { record, clientMessage, close } = reader(store, threadId);
    const check = async () => {
      const found = await record.readPath(), now = whole(threadId);
      expect(found, "step " + step).toEqual(now);
      return now.length;
    };
    // Every other time a second window opens the chat while the first still reads.
    let second: Promise<number> | undefined, changes = 0;
    const { rows } = await during(check(), 20, () => { change(); if (step % 2 && ++changes === 3) second = check(); });
    await second;
    if (clientMessage.mock.calls.length < rows + 100) once++; else again++;
    close();
    if (rows < 1_000) grow(800);
  }
  expect(once).toBeGreaterThan(20);
  expect(again).toBeGreaterThan(5);
});

const stored = (threadId: string) => [...db.activePathBack(threadId) ?? []].reverse();
const inMemory = (store: Store, threadId: string) => store.loaded(threadId);

it("answers the server's other readers from its own copy, without loading the chat a second time", async () => {
  const { store, threadId, record, close } = longChat(400);
  await record.readPath();
  const { change, grow } = changer(threadId, 400, 4, false);
  for (let step = 0; step < 200; step++) {
    if (step) change();
    let rows = store.activePath(threadId);
    expect(rows, "step " + step).toEqual(stored(threadId));
    if (rows.length < 100) {
      // Back on a short branch, the store answers until the chat is long again.
      grow(200);
      await record.readPath();
      rows = store.activePath(threadId);
      expect(rows, "step " + step).toEqual(stored(threadId));
    }
    expect(store.activePath(threadId)).toBe(rows);
    const ids = ["r0", "r5", "r399", rows.at(-1)!.id];
    expect(store.onActivePath(threadId, ids)).toEqual(new Set(ids.filter(id => rows.some(row => row.id === id))));
  }
  expect(inMemory(store, threadId)).toBe(false);
  expect(await record.refresh()).toEqual(whole(threadId));
  // It stays the quicker answer once something else has loaded the chat.
  const kept = store.activePath(threadId);
  store.messagesFor(threadId);
  expect(inMemory(store, threadId)).toBe(true);
  expect(store.activePath(threadId)).toBe(kept);
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "after the load" });
  expect(store.activePath(threadId)).toEqual(stored(threadId));
  expect(store.activePath(threadId)[0]).toBe(kept[0]);
  close();
  expect(store.activePath(threadId)).toEqual(stored(threadId));
  expect(inMemory(store, threadId)).toBe(true);
});

it("hands the server what the page never gets to see", async () => {
  const { store, threadId, record, clientMessage } = longChat(200);
  clientMessage.mockImplementation(({ ...row }: Message) => {
    delete row.takenBy;
    delete row.mailbox;
    return redactBotAuthored(row);
  });
  const card = { title: "Run it?", subtitle: "", options: [], requestId: "old" };
  store.patchMessage(threadId, "r7", { takenBy: "bot", mailbox: { key: "letter" } });
  store.patchMessage(threadId, "r8", { kind: "options", card });
  const shown = await record.readPath();
  expect(shown[7]).not.toHaveProperty("takenBy");
  expect(shown[8].card?.dismissed).toBe(true);
  expect(store.activePath(threadId)).toEqual(stored(threadId));
  expect(store.activePath(threadId)[7]).toMatchObject({ takenBy: "bot", mailbox: { key: "letter" } });
  expect(store.activePath(threadId)[8].card).toEqual(card);
  store.patchMessage(threadId, "r9", { takenBy: "bot" });
  expect(store.activePath(threadId)[9].takenBy).toBe("bot");
  expect(inMemory(store, threadId)).toBe(false);
});

it("keeps the launches and requests of the chat beside the rows it hands out", async () => {
  const { store, threadId, record } = longChat(200);
  await record.readPath();
  const launch: Message = { ...text("launch", "r199"), kind: "launch", text: "Started" };
  const events = () => workerEventsByPath.get(store.activePath(threadId))?.map(row => row.id);
  expect(events()).toEqual([]);
  db.withMessageTransaction(() => { db.insertMessage(threadId, launch); db.insertMessage(threadId, text("after", "launch")); db.setActiveLeaf(threadId, "after"); });
  expect(store.activePath(threadId).at(-1)!.id).toBe("after");
  expect(events()).toEqual(["launch"]);
});

it("hands the server the stored words when the page's copy has some taken out", async () => {
  const { store, threadId, record } = longChat(200);
  const secret = "sk-ant-api03-" + "a".repeat(95);
  const rows: Message[] = [{ ...text("words", "r199"), text: "Key " + secret },
    { ...text("tool", "words"), kind: "activity", text: undefined, tool: { name: "echo " + secret, ok: true } }];
  db.withMessageTransaction(() => { for (const row of rows) db.insertMessage(threadId, row); db.setActiveLeaf(threadId, "tool"); });
  const shown = await record.readPath();
  expect(JSON.stringify(shown.slice(-2))).not.toContain(secret);
  expect(store.activePath(threadId).slice(-2)).toEqual([db.readMessage(threadId, "words"), db.readMessage(threadId, "tool")]);
  expect(store.activePath(threadId)[5]).toBe(shown[5]);
});

it("reads inside a write that is taken back without keeping what it saw", async () => {
  const { store, threadId, record } = longChat(200);
  await record.readPath();
  const before = store.activePath(threadId);
  expect(() => db.withMessageTransaction(() => {
    expect(store.activePath(threadId)).toBe(before);
    db.appendMessage(threadId, text("draft", "r199"));
    expect(store.activePath(threadId).at(-1)?.id).toBe("draft");
    throw new Error("taken back");
  })).toThrow("taken back");
  expect(store.activePath(threadId)).toEqual(before);
  expect(inMemory(store, threadId)).toBe(false);
});

it("keeps a loaded chat loaded and current while the chat records", () => {
  const { store, threadId } = longChat(60);
  store.activePath(threadId);
  const record = (row: Message, head?: string | null) => store.recordChat(threadId, [row], head, () => {});
  const same = (loaded: boolean) => {
    expect(inMemory(store, threadId)).toBe(loaded);
    const rows = store.messagesFor(threadId), path = store.activePath(threadId), head = store.activeLeaf(threadId);
    const fresh = new Store(() => ({ instanceId: "codex", model: "test" }));
    expect(rows).toEqual(fresh.messagesFor(threadId));
    expect(path).toEqual(fresh.activePath(threadId));
    expect(head).toBe(fresh.activeLeaf(threadId));
  };
  record(text("a", "r59"), "a");
  same(true);
  record({ ...text("r20", "r19"), text: "edited" });
  same(true);
  record(text("b", "r30"), "b");
  same(true);
  record({ ...text("b", "r30"), summarized: true }, "r30");
  same(true);
  // A row or a head without a place is read again from the file.
  record(text("c"), "c");
  same(false);
  record({ ...text("c", "b"), text: "again" }, null);
  same(false);
});

it("changes one row of a chat that is not loaded without loading it", () => {
  const { store, threadId } = longChat(40);
  expect(store.patchMessage(threadId, "r5", { text: "edited" })?.text).toBe("edited");
  expect(store.toggleReaction(threadId, "r6", "👍", "user")?.reactions).toEqual([{ emoji: "👍", by: "user" }]);
  expect(store.patchMessage(threadId, "gone", { text: "edited" })).toBeNull();
  expect(store.toggleReaction(threadId, "gone", "👍", "user")).toBeNull();
  expect(db.readMessage(threadId, "r5")?.text).toBe("edited");
  expect(inMemory(store, threadId)).toBe(false);
});

it("marks a chat the app stopped in without loading it", () => {
  const { store, threadId } = longChat(40);
  db.appendMessage(threadId, { ...text("ask", "r39"), role: "user", text: "Sort the apples" });
  store.setActivity(store.botByThread(threadId)!.id, "working", threadId);
  store.flushSaves();
  const reopened = new Store(() => ({ instanceId: "codex", model: "test" }));
  expect(reopened.taskPacket(threadId)).toMatchObject({ instructionId: "ask" });
  expect(inMemory(reopened, threadId)).toBe(false);
});

it("stops listening when the chat closes", () => {
  const { store, threadId } = longChat(3);
  const folder = chatFolder(DATA_DIR, threadId);
  mkdirSync(folder, { recursive: true });
  const stop = vi.fn();
  vi.spyOn(db, "onMessageChange").mockReturnValue(stop);
  const chat = history(folder, { store, threadId });
  expect(stop).not.toHaveBeenCalled();
  chat.close();
  expect(stop).toHaveBeenCalledOnce();
});
