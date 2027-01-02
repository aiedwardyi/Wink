import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";

import { chatListPage, coldLoad, coldLoading, coldMediaPath, coldMessagePage, coldPageBefore, coldPaneReason, coldRoomPage, coldSendIds, coldWriteRows, earlierReplies, openedOn, sentRow, WARM_ROW_CAP, warmChats } from "./cold-thread.ts";
import { listPage, offscreenLimit } from "./chat-tail.ts";
import { DATA_DIR } from "./config.ts";
import { lateWorkerStatus } from "./late-worker-status.ts";
import { applySyncedRows, insertMessage, lastCursor, messageDatabase, messageDbFile, readThread, rowCursor, threadTailOn, updateMessage, withMessageTransaction } from "./message-db.ts";
import { paneLines, paneReason } from "../shared/pane-note.ts";
import { roomPageOn } from "./room-page.ts";
import { NOTICE_NAMES } from "../shared/sync-notice.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { removeRows } from "./testing/remove-rows.ts";
import * as cache from "./thread-cache.ts";
import type { SyncChange } from "./thread-sync-v2.ts";

afterEach(() => vi.restoreAllMocks());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));
type Chat = { unread?: boolean; readAt?: number };

function fullPage(threadId: string, limit: number, chat?: Chat) {
  const store = fresh();
  const all = store.messagesFor(threadId);
  const rows = chat ? offscreenLimit(all, limit, chat, store.activeLeaf(threadId)) : limit;
  const start = Math.max(0, all.length - rows);
  const page = all.slice(start);
  const lines = rows ? store.activePath(threadId).slice(-rows).filter((row) => !page.includes(row)) : [];
  return { messages: openedOn(page, lines), hasMore: start > 0 };
}

async function expectSamePages(threadId: string) {
  for (const limit of [0, 1, 50, 200, 1000])
    for (const chat of [undefined, {}, { unread: true }, { unread: true, readAt: 150 }]) {
      const store = fresh();
      expect(await chatListPage(store, threadId, limit, chat), `limit ${limit} ${JSON.stringify(chat)}`).toEqual(fullPage(threadId, limit, chat));
      expect(store.loaded(threadId)).toBe(false);
    }
}

const card = (subtitle: string): Omit<Message, "id" | "at"> => ({ role: "bot", kind: "options", card: { title: "Question", askUser: true, subtitle, options: ["Yes"] } });

describe("chat list page from a thread's tail", () => {
  it("checks the cursor, edits and selected branch together on the first list and on return", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    applySyncedRows(threadId, [{ id: "m", role: "user", kind: "text", at: 1, text: "hello", parentId: null }], "m");
    const store = fresh();
    const chat = {};
    const count = countRows();
    const page = () => chatListPage(store, threadId, 200, chat);
    expect((await page())?.messages).toHaveLength(1);
    expect(count.statements).toBeLessThanOrEqual(2);
    const first = count.statements;
    expect((await page())?.messages).toHaveLength(1);
    expect(count.statements - first).toBe(1);
  });

  it.each([false, true])("opens a full list page without reading it again or sharing the caller's changes (offscreen %s)", async (offscreen) => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 300 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: "bot", kind: "text", text: `line ${i}`, parentId: i ? `m${i - 1}` : null,
    }));
    applySyncedRows(threadId, rows, "m299");
    const store = fresh();
    const chat = offscreen ? { unread: true, readAt: 50 } : undefined;
    const page = () => coldMessagePage(store, threadId, null, 200, true, undefined, chat);
    const list = await chatListPage(store, threadId, 200, chat);
    list!.messages[0]!.text = "changed by caller";
    const post = vi.spyOn(Worker.prototype, "postMessage");
    const count = countRows();
    expect(await page()).toEqual({ messages: rows.slice(-200), hasMore: true });
    expect(reads(post)).toBe(0);
    expect(count.statements).toBe(1);
    updateMessage(threadId, { ...rows[200]!, text: "edited" });
    expect(await page()).toEqual(fullPage(threadId, 200));
    await chatListPage(store, threadId, 200);
    applySyncedRows(threadId, [], "m50");
    expect(await page()).toEqual(fullPage(threadId, 200));
  });

  it("reads an unchanged off-screen page once and follows its unread edge, edits and branch", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 300 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: i % 10 ? "bot" : "user", kind: "text", text: `line ${i}`, parentId: i ? `m${i - 1}` : null,
    }));
    applySyncedRows(threadId, rows, "m299");
    const store = fresh();
    const chat = { unread: true, readAt: 239 };
    const page = () => chatListPage(store, threadId, 200, chat);
    const first = await page();
    expect(first?.messages).toHaveLength(60);
    first!.messages[0]!.text = "changed by the reader";
    const post = vi.spyOn(Worker.prototype, "postMessage");
    const count = countRows();
    expect((await page())?.messages).toEqual(rows.slice(-60));
    expect(reads(post)).toBe(0);
    expect(count.rows).toBeLessThan(5);
    vi.restoreAllMocks();
    chat.unread = false;
    expect((await page())?.messages).toHaveLength(30);
    chat.unread = true;
    chat.readAt = 200;
    expect(await page()).toEqual(fullPage(threadId, 200, chat));
    updateMessage(threadId, { ...rows[298]!, text: "corrected" });
    expect((await page())?.messages.at(-2)?.text).toBe("corrected");
    applySyncedRows(threadId, [], "m150");
    expect(await page()).toEqual(fullPage(threadId, 200, chat));
    expect(await chatListPage(store, threadId, 50, chat)).toEqual(fullPage(threadId, 50, chat));
    applySyncedRows(threadId, [{ ...rows[299]!, id: "new", parentId: "m150" }], "new");
    expect(await page()).toEqual(fullPage(threadId, 200, chat));
    removeRows(store, threadId, ["m148"]);
    expect(await page()).toEqual(fullPage(threadId, 200, chat));
    const other = new DatabaseSync(messageDbFile());
    other.prepare("UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?").run(JSON.stringify({ ...rows[298]!, text: "elsewhere" }), threadId, "m298");
    other.close();
    expect(await page()).toEqual(fullPage(threadId, 200, chat));
    expect(store.loaded(threadId)).toBe(false);
  });

  it("counts a group's earlier replies once until a row or the read mark changes", async () => {
    const group = fresh().createGroup("Team", []);
    const rows = Array.from({ length: 80 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: "bot", kind: "text", text: "reply", parentId: i ? `m${i - 1}` : null,
    }));
    applySyncedRows(group.threadId, rows, "m79");
    const read = (at = 20) => earlierReplies(group.threadId, rows.slice(-30), at, group);
    expect((await read()).count).toBe(29);
    const post = vi.spyOn(Worker.prototype, "postMessage");
    expect((await read()).count).toBe(29);
    expect(reads(post)).toBe(0);
    updateMessage(group.threadId, { ...rows[30]!, summarized: true });
    expect((await read()).count).toBe(28);
    expect((await read(40)).count).toBe(9);
  });

  it("copies nested cards but never sends plain preview text back through the deep copier", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 50 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: "bot", kind: "text", text: "line", parentId: i ? `m${i - 1}` : null,
    }));
    Object.assign(rows[49]!, card("Ready?"));
    applySyncedRows(threadId, rows, "m49");
    const store = fresh();
    const chat = {};
    const page = () => chatListPage(store, threadId, 30, chat);
    const first = await page();
    first!.messages.at(-1)!.card!.title = "changed";
    const clone = vi.spyOn(globalThis, "structuredClone");
    const next = await page();
    expect(next!.messages.at(-1)!.card!.title).toBe("Question");
    const copied = clone.mock.calls.flatMap(([value]) => value && typeof value === "object" && "messages" in value && Array.isArray(value.messages) ? value.messages : [value]);
    expect(copied.filter(row => row.kind === "text")).toHaveLength(0);
  });

  it("never publishes a page edited on another connection while its rows are in flight", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const row: Message = { id: "first", role: "user", kind: "text", at: 1, text: "old", parentId: null };
    applySyncedRows(threadId, [row], row.id);
    const store = fresh();
    const other = new DatabaseSync(messageDbFile());
    try {
      const post = onPageRead(() => other.prepare("UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?")
        .run(JSON.stringify({ ...row, text: "now" }), threadId, row.id));
      const found = await chatListPage(store, threadId, 30);
      expect((found?.messages ?? store.messagesFor(threadId))[0]!.text).toBe("now");
      expect(reads(post)).toBe(1);
    } finally {
      other.close();
    }
  });

  it("counts a group reply as it stands when its page comes back", async () => {
    const group = fresh().createGroup("Team", []);
    const rows = Array.from({ length: 80 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: "bot", kind: "text", text: "reply", parentId: i ? `m${i - 1}` : null,
    }));
    applySyncedRows(group.threadId, rows, "m79");
    const post = onPageRead(() => updateMessage(group.threadId, { ...rows[30]!, summarized: true }));
    expect((await earlierReplies(group.threadId, rows.slice(-30), 20, group)).count).toBe(28);
    expect(reads(post)).toBe(1);
  });

  function switchDuringRead(threadId: string, away: string, back: string) {
    const { postMessage } = Worker.prototype;
    const post = onPageRead(() => applySyncedRows(threadId, [], back));
    return post.mockImplementation(function (this: Worker, value, ...args) {
      applySyncedRows(threadId, [], away);
      return Reflect.apply(postMessage, this, [value, ...args]);
    });
  }

  it("keeps the final group's earlier count through a switch away and back", async () => {
    const group = fresh().createGroup("Team", []);
    const rows = Array.from({ length: 44 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: "bot", kind: "text", text: "reply", parentId: i === 41 ? "m0" : i ? `m${i - 1}` : null,
    }));
    applySyncedRows(group.threadId, rows, "m40");
    const read = () => earlierReplies(group.threadId, rows.slice(11, 41), 0, group);
    const post = switchDuringRead(group.threadId, "m43", "m40");
    const found = await read();
    expect(reads(post)).toBe(1);
    vi.restoreAllMocks();
    expect(found.count).toBe(13);
    expect((await read()).count).toBe(13);
  });

  it.each(["list", "messages"])("keeps the final branch after switching twice during a %s read", async (page) => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 100 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: "bot", kind: "text", text: "line", parentId: i ? `m${i - 1}` : null,
    }));
    applySyncedRows(threadId, rows, "m99");
    const store = fresh();
    const chat = {};
    const read = () => page === "list" ? chatListPage(store, threadId, 50, chat) : coldMessagePage(store, threadId, null, 50, true);
    const post = switchDuringRead(threadId, "m10", "m99");
    const found = await read();
    expect(reads(post)).toBe(1);
    vi.restoreAllMocks();
    const expected = rows.slice(page === "list" ? -30 : -50);
    expect(found && found !== "missing" && found.messages).toEqual(expected);
    const again = await read();
    expect(again && again !== "missing" && again.messages).toEqual(expected);
  });

  it.each(["list", "messages", "room"])("keeps an open transaction out of the %s page and its next read", async (kind) => {
    const setup = fresh();
    const { threadId } = kind === "room" ? setup.createGroup("Team", []) : setup.createBot({}, { seedMessages: false });
    const row: Message = { id: "a", at: 1, role: "user", kind: "text", text: "saved", parentId: null };
    applySyncedRows(threadId, [row], "a");
    const store = fresh();
    const db = messageDatabase();
    const post = onPageRead(() => {
      db.exec("BEGIN IMMEDIATE");
      applySyncedRows(threadId, [{ ...row, text: "uncommitted" }], row.id, db);
    });
    try {
      const page = kind === "list" ? await chatListPage(store, threadId, 30, {})
        : kind === "messages" ? await coldMessagePage(store, threadId, null, 30, true) : await coldRoomPage(store, threadId, 30, {});
      const sent = page && page !== "missing" ? page.messages : store.messagesFor(threadId);
      expect(sent[0]?.text).toBe("saved");
      expect(reads(post)).toBe(1);
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
    expect(store.messagesFor(threadId)[0]?.text).toBe("saved");
  });

  it.each(["branch", "cursor", "room"])("reads the committed %s when an import is already open", async (kind) => {
    const setup = fresh();
    const { threadId } = kind === "room" ? setup.createGroup("Team", []) : setup.createBot({}, { seedMessages: false });
    const rows = branchedRows(threadId);
    const store = fresh();
    const db = messageDatabase();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (kind === "branch") applySyncedRows(threadId, [], "m10", db);
      else db.prepare("DELETE FROM messages WHERE thread_id = ? AND id = 'm50'").run(threadId);
      const page = kind === "room" ? await coldRoomPage(store, threadId, 10, { before: "m50" })
        : await coldMessagePage(store, threadId, kind === "branch" ? null : "m50", 10, kind === "branch" || null);
      expect(page && page !== "missing" && page.messages).toEqual(kind === "branch" ? rows.slice(-10) : rows.slice(40, 50));
    } finally {
      db.exec("ROLLBACK");
    }
  });

  it.each(["list", "messages"])("keeps a pending close out of the %s page", async (kind) => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const first: Message = { id: "old", at: 1, parentId: null, role: "bot", kind: "text", text: "first" };
    const ask: Message = { id: "ask", at: 2, role: "bot", parentId: "old", kind: "note", workerPermission: "open",
      text: "[pane abc00001] [Check] PERMISSION: Review", workerSessionId: "abc00001-first" };
    const close: Message = { ...first, at: 3, kind: "note", workerSessionId: ask.workerSessionId, workerPermission: "closed",
      text: "[pane abc00001] [Check] PERMISSION CLOSED: Done" };
    applySyncedRows(threadId, [first, ask], "ask");
    const store = fresh();
    const db = messageDatabase();
    onPageRead(() => {
      db.exec("BEGIN IMMEDIATE");
      applySyncedRows(threadId, [close], ask.id, db);
    });
    try {
      const page = kind === "list" ? await chatListPage(store, threadId, 1, {}) : await coldMessagePage(store, threadId, null, 1, true);
      expect(page && page !== "missing" && page.messages).toEqual([ask]);
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  });

  it("takes the group head and page from the same read", () => {
    const { threadId } = fresh().createGroup("Team", []);
    branchedRows(threadId);
    const reader = new DatabaseSync(messageDbFile(), { readOnly: true });
    const prepare = reader.prepare.bind(reader);
    let switched = false;
    try {
      vi.spyOn(reader, "prepare").mockImplementation(sql => {
        if (!switched && sql.includes("AS under")) {
          switched = true;
          applySyncedRows(threadId, [], "m12");
        }
        return prepare(sql);
      });
      const page = roomPageOn(reader, threadId, 5, {});
      expect(switched).toBe(true);
      expect(page.messages.at(-1)?.id).toBe(page.activeLeafId);
    } finally {
      reader.close();
    }
  });

  it.each(["edit", "import"])("keeps the list and its later requests together after a separate %s", async (change) => {
    const setup = fresh();
    const { threadId } = setup.createBot({}, { seedMessages: false });
    const other = setup.createBot({}, { seedMessages: false });
    const root: Message = { id: "root", at: 1, role: "user", kind: "text", text: "Go", parentId: null };
    const ask: Message = { id: "ask", at: 2, role: "bot", parentId: "root", kind: "note", workerPermission: "open",
      text: "[pane abc00001] PERMISSION: Review the request in the worker." };
    const close: Message = { ...ask, id: "closed", at: 3, parentId: "ask", quiet: true, workerPermission: "closed",
      text: "[pane abc00001] PERMISSION CLOSED: The worker has moved on." };
    const file = join(DATA_DIR, `messages-${threadId}.json`);
    if (change === "import") writeFileSync(file, "[");
    else applySyncedRows(threadId, [root, ask, close], close.id);
    const store = fresh();
    const status = async () => (await lateWorkerStatus([threadId, other.threadId], id => store.activeLeaf(id), 2)).get(threadId)?.open;
    const chat = {};
    if (change === "import") {
      expect(store.oldFileWaits(threadId)).toBe(true);
      writeFileSync(file, JSON.stringify([root, ask]));
    } else {
      const page = () => chatListPage(store, threadId, 2, chat);
      expect((await page())?.messages[0]?.workerPermissionSettled).toBe(true);
      expect(await status()).toEqual([]);
      const writer = new DatabaseSync(messageDbFile());
      try {
        applySyncedRows(threadId, [{ ...close, workerPermission: undefined, text: "Still running" }], close.id, writer);
      } finally {
        writer.close();
      }
      expect.soft((await page())?.messages[0]?.workerPermissionSettled).toBeUndefined();
    }
    expect(await status()).toEqual([ask.id]);
  });

  function onPageRead(change: () => void) {
    const { emit } = Worker.prototype;
    vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
      if (event === "message") change();
      return Reflect.apply(emit, this, [event, ...args]) as boolean;
    });
    return vi.spyOn(Worker.prototype, "postMessage");
  }

  it.each([true, false])("reads a page edited during the worker read again without loading the chat (offscreen %s)", async (offscreen) => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const line: Message = { id: "first", role: "user", kind: "text", at: 1, text: "before", parentId: null };
    applySyncedRows(threadId, [line], line.id);
    const store = fresh();
    const chat = offscreen ? {} : undefined;
    const post = onPageRead(() => updateMessage(threadId, { ...line, text: "after" }));
    expect((await chatListPage(store, threadId, 200, chat))?.messages[0]?.text).toBe("after");
    expect(store.loaded(threadId)).toBe(false);
    expect(reads(post)).toBe(1);
    vi.restoreAllMocks();
    expect((await chatListPage(store, threadId, 200, chat))?.messages[0]?.text).toBe("after");
  });

  function branchedRows(threadId: string) {
    const rows = Array.from({ length: 100 }, (_, i): Message => ({
      id: `m${i}`, at: i, role: "user", kind: "text", text: `line ${i}`, parentId: i === 13 ? "m6" : i ? `m${i - 1}` : null,
    }));
    applySyncedRows(threadId, rows, "m99");
    return rows;
  }

  it.each(["list", "messages"])("follows a branch chosen during a %s read even when no row changed", async (page) => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    branchedRows(threadId);
    const store = fresh();
    const post = onPageRead(() => applySyncedRows(threadId, [], "m12"));
    if (page === "list") expect(await chatListPage(store, threadId, 30)).toEqual(fullPage(threadId, 30));
    else expect(await coldMessagePage(store, threadId, null, 30, true)).toEqual(fullPage(threadId, 30));
    expect(reads(post)).toBe(1);
    expect(store.loaded(threadId)).toBe(false);
  });

  it.each(["list", "page"])("keeps an unchanged group %s when a sync worker commits elsewhere", async (page) => {
    const { threadId } = fresh().createGroup("Team", []);
    const rows = branchedRows(threadId);
    const store = fresh();
    const other = new DatabaseSync(messageDbFile());
    try {
      other.exec("CREATE TABLE IF NOT EXISTS sync_marker (id INTEGER PRIMARY KEY)");
      const post = onPageRead(() => other.exec("INSERT INTO sync_marker DEFAULT VALUES"));
      const found = page === "list" ? await chatListPage(store, threadId, 5, undefined, undefined, "room")
        : await coldRoomPage(store, threadId, 5, { before: "m99" });
      expect(found && found !== "missing" && found.messages).toEqual(page === "list" ? rows.slice(-5) : rows.slice(-6, -1));
      expect(reads(post)).toBe(1);
      expect(store.loaded(threadId)).toBe(false);
    } finally {
      other.close();
    }
  });

  it("keeps the same group page when a branch change rolls back", async () => {
    const { threadId } = fresh().createGroup("Team", []);
    const rows = branchedRows(threadId);
    const store = fresh();
    const post = onPageRead(() => {
      expect(() => withMessageTransaction(db => {
        applySyncedRows(threadId, [], "m12", db);
        throw new Error("rollback");
      })).toThrow("rollback");
    });
    const found = await coldRoomPage(store, threadId, 5, { before: "m99" });
    expect(found && found !== "missing" && found.messages).toEqual(rows.slice(-6, -1));
    expect(reads(post)).toBe(1);
    expect(store.loaded(threadId)).toBe(false);
  });

  it.each(["switch", "append", "move"])("matches the stored group order after a sync %s during the read", async (change) => {
    const { threadId } = fresh().createGroup("Team", []);
    const rows = branchedRows(threadId);
    const post = onPageRead(() => {
      if (change === "switch") applySyncedRows(threadId, [], "m12");
      else if (change === "append") applySyncedRows(threadId, [{ ...rows[99]!, id: "m100", at: 100, parentId: "m99" }], "m100");
      else applySyncedRows(threadId, [{ ...rows[90]!, parentId: "m12" }]);
    });
    const found = await coldRoomPage(fresh(), threadId, 30, {});
    expect(found).toEqual({ messages: fresh().messagesFor(threadId).slice(-30), hasMore: true });
    expect(reads(post)).toBe(1);
  });

  it("counts direct replies above a page of slow tool rows only on the shown branch", async () => {
    const store = fresh();
    const { threadId } = store.createBot({}, { seedMessages: false });
    const rows: Message[] = [40, 41, 20, 21, 22, 8, 9].map((at, i) => ({
      id: "m" + i, parentId: i ? "m" + (i === 5 ? 3 : i - 1) : null,
      role: "bot", kind: i === 5 ? "activity" : "text", text: "ok", at,
    }));
    applySyncedRows(threadId, rows, "m6");
    const page = await chatListPage(fresh(), threadId, 2, { unread: true, readAt: 10 });
    expect(await earlierReplies(threadId, page!.messages, 10, undefined, { readThrough: "m1" })).toEqual({ before: "m5", readAt: 10, count: 2 });
  });

  it("leaves working notes above the page out of the earlier count, also when one is the mark", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows: Message[] = [20, 21, 22, 23].map((at, i) => ({
      id: "m" + i, parentId: i ? "m" + (i - 1) : null, role: "bot", kind: "text", text: "ok", at, replySource: i === 1 ? "final_answer" : "commentary",
    }));
    applySyncedRows(threadId, rows, "m3");
    expect(await earlierReplies(threadId, rows.slice(3), 10, undefined, { readThrough: null })).toEqual({ before: "m3", readAt: 10, count: 1 });
    expect(await earlierReplies(threadId, rows.slice(3), 19, undefined, { unreadFromId: "m0" })).toEqual({ before: "m3", readAt: 19, count: 1, unreadFromId: "m0" });
    const group = fresh().createGroup("Notes", []);
    applySyncedRows(group.threadId, rows, "m3");
    expect((await earlierReplies(group.threadId, rows.slice(3), 10, group)).count).toBe(1);
  });

  it("counts each earlier turn that wrote only working notes once, and none the page already counts", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows: Message[] = ["one", "one", "two", "split", "split", "answered"].map((replyTurnId, i) => ({
      id: "m" + i, parentId: i ? "m" + (i - 1) : null, role: "bot", kind: "text", text: "ok", at: 20 + i, replyTurnId, replySource: i === 5 ? "final_answer" : "commentary",
    }));
    applySyncedRows(threadId, rows, "m5");
    const page = rows.slice(4);
    expect(await earlierReplies(threadId, page, 10, undefined, { readThrough: null })).toEqual({ before: "m4", readAt: 10, count: 2 });
    expect(await earlierReplies(threadId, page, 19, undefined, { unreadFromId: "m0" })).toEqual({ before: "m4", readAt: 19, count: 2, unreadFromId: "m0" });
    const group = fresh().createGroup("Notes", []);
    applySyncedRows(group.threadId, rows, "m5");
    expect((await earlierReplies(group.threadId, page, 10, group)).count).toBe(2);
  });

  it("stops the earlier count at a manually marked reply even when the clock goes back", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows: Message[] = [40, 20, 25, 9].map((at, i) => ({
      id: "m" + i, parentId: i ? "m" + (i - 1) : null, role: "bot", kind: "text", text: "ok", at,
    }));
    applySyncedRows(threadId, rows, "m3");
    const mark = { unreadFromId: "m1" };
    expect(await earlierReplies(threadId, rows.slice(2), 19, undefined, mark)).toEqual({ before: "m2", readAt: 19, count: 1, unreadFromId: "m1" });
  });

  it("attaches earlier replies to a visible row when a page opens with an old conflict notice", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const rows: Message[] = [
      { id: "a", parentId: null, role: "bot", kind: "text", at: 20, text: "one" },
      { id: "b", parentId: "a", role: "bot", kind: "text", at: 21, text: "two" },
      { id: "note", parentId: "b", role: "bot", kind: "activity", at: 8, tool: { name: NOTICE_NAMES[1]! } },
      { id: "late", parentId: "note", role: "bot", kind: "text", at: 9, text: "late" },
    ];
    applySyncedRows(threadId, rows, "late");
    expect(await earlierReplies(threadId, rows.slice(2), 10, undefined, { readThrough: null })).toEqual({ before: "late", readAt: 10, count: 2 });
  });

  it("matches the loaded page on a long thread with tool rows", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    for (let i = 0; i < 300; i++) {
      if (i % 40 === 0) store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `go ${i}`, at: i });
      else store.appendMessage(bot.threadId, { role: "bot", kind: "activity", at: i, tool: { name: "Bash", ok: true, detail: { input: `step ${i}`, output: ["ok"] } } });
    }
    await expectSamePages(bot.threadId);
  });

  it("matches when a reply quotes a question older than the tail", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    store.appendMessage(bot.threadId, card("Which db?"));
    for (let i = 0; i < 300; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `ok ${i}` });
    store.appendMessage(bot.threadId, card("Which port?"));
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Re: “Which db?”\nPostgres" });
    for (let i = 0; i < 120; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `ok ${i}` });
    expect(fullPage(bot.threadId, 200, {}).messages).toHaveLength(122);
    await expectSamePages(bot.threadId);
  });

  it("matches on a branched thread", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "start" });
    for (let i = 0; i < 260; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `ok ${i}` });
    store.branchMessage(bot.threadId, first.id, "start over");
    for (let i = 0; i < 20; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `again ${i}` });
    await expectSamePages(bot.threadId);
    store.setActiveLeaf(bot.threadId, store.messagesFor(bot.threadId)[200]!.id);
    await expectSamePages(bot.threadId);
  });

  it("matches on rows imported from a legacy file without parent ids", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const legacy = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, at: i, role: i % 30 ? "bot" : "user", kind: "text", text: `line ${i}` }));
    writeFileSync(join(DATA_DIR, `messages-${bot.threadId}.json`), JSON.stringify(legacy));
    fresh();
    await expectSamePages(bot.threadId);
  });

  it("hands the serving thread only the rows an off-screen chat shows", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    for (let i = 0; i < 300; i++) store.appendMessage(bot.threadId, { role: i % 10 ? "bot" : "user", kind: "text", text: `line ${i}` });
    const handed: number[] = [];
    const { emit } = Worker.prototype;
    vi.spyOn(Worker.prototype, "emit").mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
      // SAFETY: the reader's replies are the only messages a worker sends here.
      if (event === "message") handed.push((args[0] as { value: { messages: Message[] } }).value.messages.length);
      return Reflect.apply(emit, this, [event, ...args]) as boolean;
    });
    expect((await chatListPage(fresh(), bot.threadId, 200, {}))?.messages).toHaveLength(30);
    expect(handed).toEqual([30]);
  });

  it("reads the off-screen chat's unread mark without copying its tasks to the reader", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    applySyncedRows(threadId, Array.from({ length: 100 }, (_, i): Message => ({
      id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i, role: "bot", kind: "text", text: "ok",
    })));
    let reads = 0;
    const chat = { unread: true, readAt: 49, get tasks() { reads++; return []; } };
    expect((await chatListPage(fresh(), threadId, 75, chat))?.messages).toHaveLength(50);
    expect(reads).toBe(0);
  });

  it("leaves a loaded thread to the store", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(await chatListPage(store, bot.threadId, 200)).toBeNull();
  });

  it("leaves a thread loaded during its read to the store", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    fresh().appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    const store = fresh();
    const page = chatListPage(store, bot.threadId, 200);
    store.messagesFor(bot.threadId);
    expect(await page).toBeNull();
  });

  it("reads the head without loading the thread", () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const writer = fresh();
    const first = writer.appendMessage(bot.threadId, { role: "user", kind: "text", text: "start" });
    const reply = writer.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "ok" });
    const store = fresh();
    expect(store.activeLeaf(bot.threadId)).toBe(reply.id);
    const branch = writer.branchMessage(bot.threadId, first.id, "start over")!;
    expect(store.activeLeaf(bot.threadId)).toBe(branch.id);
    writer.setActiveLeaf(bot.threadId, reply.id);
    expect(store.activeLeaf(bot.threadId)).toBe(reply.id);
    expect(store.loaded(bot.threadId)).toBe(false);
  });
});

describe("older page from a thread's rows", () => {
  async function expectSameOlderPages(threadId: string) {
    const all = fresh().messagesFor(threadId);
    for (const at of [0, 1, 37, 150, all.length - 1])
      for (const limit of [0, 1, 50, 200, 1000]) {
        const store = fresh();
        const start = Math.max(0, at - limit);
        expect(await coldPageBefore(store, threadId, all[at]!.id, limit), `at ${at} limit ${limit}`).toEqual({ messages: all.slice(start, at), hasMore: start > 0 });
        expect(store.loaded(threadId)).toBe(false);
      }
  }

  it("matches the loaded page on a long thread", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    for (let i = 0; i < 300; i++) store.appendMessage(bot.threadId, { role: i % 40 ? "bot" : "user", kind: "text", text: `line ${i}`, at: i });
    await expectSameOlderPages(bot.threadId);
  });

  it("matches on a branched thread", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "start" });
    for (let i = 0; i < 200; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `ok ${i}` });
    store.branchMessage(bot.threadId, first.id, "start over");
    for (let i = 0; i < 20; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `again ${i}` });
    await expectSameOlderPages(bot.threadId);
  });

  it("matches on rows imported from a legacy file without parent ids", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const legacy = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, at: i, role: i % 30 ? "bot" : "user", kind: "text", text: `line ${i}` }));
    writeFileSync(join(DATA_DIR, `messages-${bot.threadId}.json`), JSON.stringify(legacy));
    fresh().messagesFor(bot.threadId);
    await expectSameOlderPages(bot.threadId);
  });

  it("leaves a loaded thread and an unknown cursor to the store", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const store = fresh();
    const row = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(await coldPageBefore(store, bot.threadId, row.id, 50)).toBeNull();
    expect(await coldPageBefore(fresh(), bot.threadId, "nope", 50)).toBeNull();
  });
});

it.each(["chat", "group"])("skips old cards when a %s page holds only a settled question", (kind) => {
  const store = fresh();
  const { threadId } = store.createBot({}, { seedMessages: false });
  for (let i = 0; i < 300; i++) store.appendMessage(threadId, card(`old ${i}`));
  for (let i = 0; i < 10; i++) store.appendMessage(threadId, { role: "bot", kind: "text", text: "ok" });
  const ask = card("Which pier?");
  const question = store.appendMessage(threadId, { ...ask, card: { ...ask.card!, dismissed: true } });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Re: “old 0”\nYes" });
  for (let i = 0; i < 40; i++) store.appendMessage(threadId, { role: "bot", kind: "text", text: `line ${i}` });
  store.flushSaves();
  const db = messageDatabase();
  const page = () => listPage(kind === "chat" ? threadTailOn(db, threadId, 51, true) : roomPageOn(db, threadId, 50, {}, true), 50, {});
  const count = countRows();
  expect(page().messages).toHaveLength(41);
  expect(count.rows).toBe(52);
  updateMessage(threadId, { ...question, ...ask });
  expect(page().messages[0]?.id).toBe(question.id);
});

it("reads older question cards only for an offscreen preview with a card", () => {
  const bot = fresh().createBot({}, { seedMessages: false });
  const store = fresh();
  for (let n = 0; n < 300; n++) store.appendMessage(bot.threadId, card(`old ${n}`));
  for (let n = 0; n < 60; n++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `row ${n}` });
  store.flushSaves();
  const count = countRows();
  expect(threadTailOn(messageDatabase(), bot.threadId, 51)).toMatchObject({ options: [], messages: { length: 51 } });
  expect(count.rows).toBeLessThan(60);
  store.appendMessage(bot.threadId, card("new"));
  store.flushSaves();
  const before = count.rows;
  expect(threadTailOn(messageDatabase(), bot.threadId, 51).options).toHaveLength(0);
  expect(count.rows - before).toBeLessThan(60);
  expect(threadTailOn(messageDatabase(), bot.threadId, 51, true).options).toHaveLength(300);
});

describe("warm chats", () => {
  it("loads every chat after the paint, the open one first", async () => {
    const setup = fresh();
    const bots = [setup.createBot({}, { seedMessages: false }), setup.createBot({}, { seedMessages: false }), setup.createBot({}, { seedMessages: false })];
    for (const bot of bots) setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    const store = fresh();
    const read = vi.spyOn(store, "look");
    let start!: () => Promise<void>;
    const open = warmChats(store, () => bots, (begin) => (start = begin));
    open(bots[2]!.id);
    expect(read).not.toHaveBeenCalled();
    await start();
    await vi.waitFor(() => expect(bots.every((bot) => store.loaded(bot.threadId))).toBe(true));
    expect(read.mock.calls.map(([threadId]) => threadId)).toEqual([bots[2]!.threadId, bots[0]!.threadId, bots[1]!.threadId]);
  });

  it("reads and counts the chats off the server thread", async () => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    for (let n = 0; n < 3_000; n++) setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    const store = fresh();
    const count = countRows();
    const asked = vi.spyOn(DatabaseSync.prototype, "prepare");
    let start!: () => Promise<void>;
    warmChats(store, () => [bot], (begin) => (start = begin));
    await start();
    await vi.waitFor(() => expect(store.loaded(bot.threadId)).toBe(true), { timeout: 20_000 });
    expect(store.messagesFor(bot.threadId)).toHaveLength(3_000);
    expect(count.rows).toBeLessThan(10);
    expect(asked.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("COUNT(*)"))).toEqual([]);
  });

  it("never loads a chat over the row cap, and warms the rest", async () => {
    const setup = fresh();
    const [big, small] = [setup.createBot({}, { seedMessages: false }), setup.createBot({}, { seedMessages: false })];
    setup.appendMessage(small!.threadId, { role: "user", kind: "text", text: "hi" });
    const db = messageDatabase();
    const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', 'row', ?)");
    db.exec("BEGIN");
    for (let index = 0; index <= WARM_ROW_CAP; index++) insert.run(big!.threadId, `row-${index}`, index, JSON.stringify({ id: `row-${index}`, at: index, role: "user", kind: "text", text: "row" }));
    db.exec("COMMIT");
    const store = fresh();
    const read = vi.spyOn(store, "look");
    let start!: () => Promise<void>;
    warmChats(store, () => [big!, small!], (begin) => (start = begin));
    await start();
    await vi.waitFor(() => expect(store.loaded(small!.threadId)).toBe(true));
    expect(read.mock.calls.map(([threadId]) => threadId)).toEqual([small!.threadId]);
    expect(store.loaded(big!.threadId)).toBe(false);
  });

  it("warms each chat once, and only into spare room", async () => {
    const setup = fresh();
    const bots = Array.from({ length: 4 }, () => setup.createBot({}, { seedMessages: false }));
    for (const bot of bots) for (const text of ["a", "b", "c"]) setup.appendMessage(bot.threadId, { role: "user", kind: "text", text });
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }), { threadCacheChars: readThread(bots[0]!.threadId, "").chars * 2.5 });
    const read = vi.spyOn(store, "look");
    let listed = 0;
    let start!: () => Promise<void>;
    warmChats(store, () => {
      if (++listed > 10) throw new Error("warming never ends");
      return bots;
    }, (begin) => (start = begin));
    await start();
    await vi.waitFor(() => expect(listed).toBe(5));
    expect(read.mock.calls.map(([threadId]) => threadId)).toEqual(bots.map((bot) => bot.threadId));
    expect(bots.map((bot) => store.loaded(bot.threadId))).toEqual([true, true, false, false]);
  });

  it("keeps warming past a thread that fails to load", async () => {
    const setup = fresh();
    const bots = [setup.createBot({}, { seedMessages: false }), setup.createBot({}, { seedMessages: false })];
    for (const bot of bots) setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    const store = fresh();
    const real = store.look.bind(store);
    const read = vi.spyOn(store, "look").mockImplementation((threadId, rows) => {
      if (threadId === bots[0]!.threadId) throw new Error("corrupt");
      return real(threadId, rows);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    let start!: () => Promise<void>;
    warmChats(store, () => bots, (begin) => (start = begin));
    await start();
    await vi.waitFor(() => expect(store.loaded(bots[1]!.threadId)).toBe(true));
    expect(read.mock.calls.filter(([threadId]) => threadId === bots[0]!.threadId)).toHaveLength(1);
  });

  function loading(rows: number) {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    for (let n = 0; n < rows; n++) setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    const store = fresh();
    const read = vi.spyOn(store, "look");
    const adopt = vi.spyOn(store, "adopt");
    let start!: () => Promise<void>;
    warmChats(store, () => [bot], (begin) => (start = begin));
    return { bot, store, read, adopt, start: () => start() };
  }

  it("keeps nothing of a task deleted during its warm", async () => {
    const setup = fresh();
    const [bot, other] = [setup.createBot({}, { seedMessages: false }), setup.createBot({}, { seedMessages: false })];
    const task = setup.createTask(bot!.id, "Doomed")!;
    for (const { threadId } of [task, other!]) setup.appendMessage(threadId, { role: "user", kind: "text", text: "hi" });
    const store = fresh();
    const chats = [{ id: bot!.id, threadId: task.threadId }, other!];
    const post = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: { threadId?: string; after?: number }, transfer) {
      if (request.threadId === task.threadId && request.after !== undefined && chats.length > 1) {
        chats.shift();
        store.deleteTask(bot!.id, task.threadId);
      }
      post.call(this, request, transfer);
    });
    let start!: () => Promise<void>;
    warmChats(store, () => chats, (begin) => (start = begin));
    await start();
    await vi.waitFor(() => expect(store.loaded(other!.threadId)).toBe(true));
    expect(chats).toHaveLength(1);
    expect(store.loaded(task.threadId)).toBe(false);
  });

  it("leaves a chat whose load starts during the warm's turn to that load", async () => {
    const { bot, store, read, adopt, start } = loading(1);
    await start();
    const load = coldLoad(store, bot.threadId);
    await load;
    await new Promise(setImmediate);
    expect({ warms: read.mock.calls.length, adopts: adopt.mock.calls.length, loaded: store.loaded(bot.threadId) }).toEqual({ warms: 0, adopts: 1, loaded: true });
  });

  it.each([
    ["a new chat with no head", 0],
    ["a chat updated past the load's limit", 1],
  ])("warms %s once its load ends without landing it", async (_, rows) => {
    const { bot, store, read, adopt, start } = loading(rows);
    const sync = (text: string) => applySyncedRows(bot.threadId, Array.from({ length: 1025 }, (_, n): Message => ({ id: `sync-${n}`, at: n, role: "user", kind: "text", text })));
    if (rows) sync("original");
    const load = coldLoad(store, bot.threadId);
    await start();
    if (rows) sync("update");
    await load;
    await vi.waitFor(() => expect(store.loaded(bot.threadId)).toBe(true));
    expect(coldLoading(bot.threadId)).toBeUndefined();
    // a chat with no rows gives look nothing to take
    expect({ warms: read.mock.calls.length, adopts: adopt.mock.calls.length }).toEqual({ warms: rows, adopts: 0 });
  });

  it("warms the chats behind one whose load is still reading", async () => {
    const setup = fresh();
    const [a, b] = [setup.createBot({}, { seedMessages: false }), setup.createBot({}, { seedMessages: false })];
    for (const bot of [a!, b!]) setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    const post = Worker.prototype.postMessage;
    let release: (() => void) | undefined;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: { threadId?: string; after?: number }, transfer) {
      if (!release && request.threadId === a!.threadId && request.after === 0) release = () => post.call(this, request, transfer);
      else post.call(this, request, transfer);
    });
    const store = fresh();
    const read = vi.spyOn(store, "look");
    let start!: () => Promise<void>;
    warmChats(store, () => [a!, b!], (begin) => (start = begin));
    const load = coldLoad(store, a!.threadId);
    await start();
    await vi.waitFor(() => expect(store.loaded(b!.threadId)).toBe(true));
    expect(coldLoading(a!.threadId)).toBe(load);
    expect(read.mock.calls.map(([threadId]) => threadId)).toEqual([b!.threadId]);
    release!();
    await load;
    await new Promise(setImmediate);
    expect([store.loaded(a!.threadId), store.loaded(b!.threadId)]).toEqual([true, true]);
    expect(read.mock.calls.map(([threadId]) => threadId)).toEqual([b!.threadId]);
  });
});

setFlagsFromString("--expose-gc");
// SAFETY: with --expose-gc set, a new context gets V8's gc() as a global function.
const gc = runInNewContext("gc") as () => void;
const collect = async () => {
  for (let pass = 0; pass < 5; pass++) {
    await new Promise(setImmediate);
    gc();
  }
};

const unloaded = { loaded: () => false };
const wrote = (path: string): Omit<Message, "id" | "at"> => ({ role: "bot", kind: "activity", tool: { name: "Edit", ok: true, writes: [path] } });
const synced = (message: Message): SyncChange => ({ cursor: 0, kind: "row", rowId: message.id, value: message, conflict: false });
const reads = (post: { mock: { calls: unknown[][] } }) => post.mock.calls.length;

describe("Map's reads of an unloaded chat", () => {
  it("reads again after a synced patch that keeps the chat's newest row", async () => {
    const store = fresh();
    const bot = store.createBot({}, { seedMessages: false });
    const edit = store.appendMessage(bot.threadId, wrote("/a/file.ts"));
    const note = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "[pane 0f0f0f0f] before" });
    const read = async () => ({
      writes: (await coldWriteRows(unloaded, bot.threadId))?.map(row => row.tool?.writes),
      reason: await coldPaneReason(unloaded, bot.threadId, "0f0f0f0f-pane", 0),
    });
    expect(await read()).toEqual({ writes: [["/a/file.ts"]], reason: "before" });
    store.applySyncChanges(bot.id, bot.threadId, [synced({ ...edit, tool: { ...edit.tool!, writes: ["/b/file.ts"] } }), synced({ ...note, text: "[pane 0f0f0f0f] after" })]);
    expect(await read()).toEqual({ writes: [["/b/file.ts"]], reason: "after" });
  });

  it("reads again after another connection commits to the chat", async () => {
    const store = fresh();
    const bot = store.createBot({}, { seedMessages: false });
    const edit = store.appendMessage(bot.threadId, wrote("/a/file.ts"));
    expect((await coldWriteRows(unloaded, bot.threadId))?.map(row => row.tool?.writes)).toEqual([["/a/file.ts"]]);
    const other = new DatabaseSync(messageDbFile());
    other.prepare("UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?").run(JSON.stringify({ ...edit, tool: { ...edit.tool!, writes: ["/b/file.ts"] } }), bot.threadId, edit.id);
    other.close();
    expect((await coldWriteRows(unloaded, bot.threadId))?.map(row => row.tool?.writes)).toEqual([["/b/file.ts"]]);
  });

  it("reads again once a transaction it read inside commits", async () => {
    const store = fresh();
    const bot = store.createBot({}, { seedMessages: false });
    const edit = store.appendMessage(bot.threadId, wrote("/a/file.ts"));
    const writes = async () => (await coldWriteRows(unloaded, bot.threadId))?.map(row => row.tool?.writes);
    messageDatabase().exec("BEGIN IMMEDIATE");
    store.applySyncChanges(bot.id, bot.threadId, [synced({ ...edit, tool: { ...edit.tool!, writes: ["/b/file.ts"] } }), synced({ ...wrote("/c/file.ts"), id: "peer", at: Date.now() })]);
    expect(await writes()).toEqual([["/a/file.ts"]]);
    messageDatabase().exec("COMMIT");
    expect(await writes()).toEqual([["/b/file.ts"], ["/c/file.ts"]]);
  });

  it("keeps a chat's reads while another bot's chat or a room's changes", async () => {
    const store = fresh();
    const bot = store.createBot({}, { seedMessages: false });
    const other = store.createBot({}, { seedMessages: false });
    const room = store.createGroup("Room", [bot.id, other.id]);
    store.appendMessage(bot.threadId, wrote("/a/file.ts"));
    store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "[pane 0f0f0f0f] mine" });
    const theirs = store.appendMessage(other.threadId, { role: "bot", kind: "note", text: "[pane 0f0f0f0f] theirs" });
    const said = store.appendMessage(room.threadId, { role: "bot", kind: "note", text: "[pane 0f0f0f0f] room" });
    expect(await coldPaneReason(unloaded, bot.threadId, "0f0f0f0f-pane", 0)).toBe("mine");
    await coldWriteRows(unloaded, bot.threadId);
    const post = vi.spyOn(Worker.prototype, "postMessage");
    store.applySyncChanges(other.id, other.threadId, [synced({ ...theirs, text: "[pane 0f0f0f0f] theirs again" })]);
    messageDatabase().prepare("UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?").run(JSON.stringify({ ...said, text: "[pane 0f0f0f0f] room again" }), room.threadId, said.id);
    expect(await coldPaneReason(unloaded, bot.threadId, "0f0f0f0f-pane", 0)).toBe("mine");
    expect((await coldWriteRows(unloaded, bot.threadId))?.map(row => row.tool?.writes)).toEqual([["/a/file.ts"]]);
    expect(reads(post)).toBe(0);
  });

  it("frees a deleted task's reads", async () => {
    const store = fresh();
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Doomed")!;
    store.appendMessage(task.threadId, wrote("/a/file.ts"));
    let rows = await coldWriteRows(unloaded, task.threadId);
    const cached = new WeakRef(rows!);
    const control = new WeakRef(structuredClone(rows!));
    rows = null;
    expect(store.deleteTask(bot.id, task.threadId)).not.toBeNull();
    await collect();
    expect({ cached: cached.deref(), control: control.deref() }).toEqual({ cached: undefined, control: undefined });
  });

  it("keeps reads for the two chats read last", async () => {
    const store = fresh();
    const bot = store.createBot({}, { seedMessages: false });
    const chats = [bot.threadId, store.createTask(bot.id)!.threadId, store.createTask(bot.id)!.threadId];
    const cached: WeakRef<Message[]>[] = [];
    for (const threadId of chats) {
      store.appendMessage(threadId, wrote("/a/file.ts"));
      cached.push(new WeakRef((await coldWriteRows(unloaded, threadId))!));
    }
    await collect();
    expect(cached.map(ref => ref.deref() !== undefined)).toEqual([false, true, true]);
  });
});

const LONG = 20_000;

/** A chat of `count` steps, or as many more in `threadId`. */
function longChat(count = LONG, threadId = fresh().createBot({}, { seedMessages: false }).threadId): string {
  const from = lastCursor(threadId);
  const insert = messageDatabase().prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, 1, 'bot', 'text', '', ?)");
  withMessageTransaction(() => {
    for (let n = 0; n < count; n++) insert.run(threadId, `step-${from + n}`, JSON.stringify({ id: `step-${from + n}`, at: 1, role: "bot", kind: "text", text: "" }));
  });
  return threadId;
}

/** As on the first start after the update: no stored send is in sent_lines yet. */
const unnoted = () => messageDatabase().exec("DELETE FROM sent_lines; DELETE FROM sent_lines_unfilled; INSERT INTO sent_lines_unfilled SELECT MAX(rowid) FROM messages");

/** Acts just before the chat's key read is asked for, or just after, when a request of its own stands right behind it in the reader's queue. */
function onKeyRead(threadId: string, { before, after }: { before?: (request: { file: string }) => void; after?: () => void }) {
  const post = Worker.prototype.postMessage;
  let asked = false;
  vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: { threadId?: string; file: string }, transfer) {
    const first = !asked && request.threadId === threadId && "sendIds" in request;
    asked ||= first;
    if (first) before?.(request);
    post.call(this, request, transfer);
    if (first) after?.();
  });
}

it("finds a chat's media when the reader stops at its row count", async () => {
  const bot = fresh().createBot({}, { seedMessages: false });
  fresh().appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
  const post = Worker.prototype.postMessage;
  vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: { cap?: number }, transfer) {
    if (request.cap) this.emit("error", new Error("no reader"));
    else post.call(this, request, transfer);
  });
  expect(await coldMediaPath(fresh(), bot.threadId)).toEqual(fresh().activePath(bot.threadId));
});

describe("loading a chat off the server thread", () => {
  it("reads and scrubs old tool previews off the server thread", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    const row: Message = { id: "old-preview", at: 1, role: "bot", kind: "activity", tool: { name: "Read", detail: { output: ["stored"] } } };
    applySyncedRows(threadId, [row], row.id);
    const text = "x".repeat(200);
    messageDatabase().prepare("UPDATE messages SET json = json_set(json, '$.tool.detail.output[0]', ?) WHERE thread_id = ?").run(text, threadId);
    const store = fresh();
    const parse = vi.spyOn(JSON, "parse");
    await coldLoad(store, threadId);
    expect(store.loaded(threadId)).toBe(true);
    expect(store.messagesFor(threadId)[0]?.tool?.detail?.output).toEqual([text.slice(0, 80)]);
    expect(parse.mock.calls.filter(([json]) => json.includes(text))).toHaveLength(0);
  });

  it("loads what the store would read, with the rows written meanwhile", async () => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    withMessageTransaction(() => {
      for (let n = 0; n < 2_500; n++) setup.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `step ${n}` });
    });
    const [first, second] = setup.messagesFor(bot.threadId);
    const store = fresh();
    const load = coldLoad(store, bot.threadId);
    setup.applySyncChanges(bot.id, bot.threadId, [synced({ ...first, text: "edited" })]);
    messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(bot.threadId, second.id);
    setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "sent during the load" });
    await load;
    expect(store.loaded(bot.threadId)).toBe(true);
    const read = fresh();
    expect(store.messagesFor(bot.threadId)).toEqual(read.messagesFor(bot.threadId));
    expect(store.activeLeaf(bot.threadId)).toBe(read.activeLeaf(bot.threadId));
  });

  it("lets the server answer inside a page of long rows, and takes what changes there", async () => {
    const setup = fresh();
    const { id, threadId } = setup.createBot({}, { seedMessages: false });
    const rows = Array.from({ length: 300 }, (_, n): Message => ({ id: `long-${n}`, at: n, role: "bot", kind: "text", text: "long", parentId: n ? `long-${n - 1}` : null }));
    applySyncedRows(threadId, rows);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 30));
    let taken = 0;
    let most = 0;
    const stamp = cache.stampOf;
    vi.spyOn(cache, "stampOf").mockImplementation(row => {
      if (row.id.startsWith("long-")) most = Math.max(most, ++taken);
      return stamp(row);
    });
    const store = fresh();
    const load = coldLoad(store, threadId).then(() => "loaded");
    let turns = 0;
    while (await Promise.race([load, new Promise((resolve) => setImmediate(resolve))]) !== "loaded") {
      if (taken && ++turns === 100) {
        setup.applySyncChanges(id, threadId, [synced({ ...rows[5]!, text: "edited behind" }), synced({ ...rows[250]!, text: "edited ahead" })]);
        messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = 'long-299'").run(threadId);
      }
      taken = 0;
    }
    expect(most).toBeLessThan(10);
    expect(turns).toBeGreaterThan(100);
    expect(store.messagesFor(threadId)).toEqual(fresh().messagesFor(threadId));
  });

  it("loads the row that took a deleted row's rowid behind the pages read", async () => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    applySyncedRows(bot.threadId, Array.from({ length: 1024 }, (_, n): Message => ({ id: `pad-${n}`, at: n, role: "user", kind: "text", text: "filler" })));
    const note = (id: string, text: string): Message => ({ id, at: Date.now(), role: "bot", kind: "note", text: `[pane a1b2c3d4] ${text}` });
    const first = note("first", "original");
    const notice: Message = { id: "notice", at: Date.now(), role: "bot", kind: "activity", parentId: first.id, tool: { name: "error: sync conflict notice", ok: false } };
    setup.applySyncChanges(bot.id, bot.threadId, [synced(first), synced(notice)]);
    const rowid = (id: string) => Number(messageDatabase().prepare("SELECT rowid FROM messages WHERE thread_id = ? AND id = ?").get(bot.threadId, id)?.rowid);
    const top = rowid(notice.id);
    const store = fresh();
    const incoming = note("incoming", "new peer note");
    const post = Worker.prototype.postMessage;
    let patched = false;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: { threadId?: string; after?: number }, transfer) {
      if (!patched && request.threadId === bot.threadId && request.after === top) {
        patched = true;
        removeRows(store, bot.threadId, [notice.id]);
        store.applySyncChanges(bot.id, bot.threadId, [synced({ ...first, text: "[pane a1b2c3d4] patched" }), synced(incoming), { cursor: 0, kind: "head", rowId: "", value: incoming.id, conflict: false }]);
      }
      post.call(this, request, transfer);
    });
    await coldLoad(store, bot.threadId);
    expect(rowid(incoming.id)).toBe(top);
    expect(store.loaded(bot.threadId)).toBe(true);
    const read = fresh();
    const reason = (from: Store) => paneReason(paneLines(from.messagesFor(bot.threadId).toReversed(), 0, "a1b2c3d4-pane"), "a1b2c3d4-pane", 0);
    expect(store.messagesFor(bot.threadId)).toEqual(read.messagesFor(bot.threadId));
    expect(store.activeLeaf(bot.threadId)).toBe(read.activeLeaf(bot.threadId));
    expect([reason(store), reason(read)]).toEqual(["new peer note", "new peer note"]);
  });

  it("keeps forks and repeated tool labels intact across pages", async () => {
    const { threadId } = fresh().createBot({});
    const rows = Array.from({ length: 1026 }, (_, i): Message => ({
      id: String(i), at: i, role: "bot", kind: "activity",
      parentId: i === 0 ? null : i === 1025 ? "4" : String(i - 1),
      tool: { name: "Read", spoken: "reading", summary: `line ${i % 3}`, detail: { input: "notes.txt" } },
    }));
    applySyncedRows(threadId, rows);
    const store = fresh();
    await coldLoad(store, threadId);
    expect(store.loaded(threadId)).toBe(true);
    const read = fresh();
    expect(store.messagesFor(threadId)).toEqual(read.messagesFor(threadId));
    expect(store.activePath(threadId)).toEqual(read.activePath(threadId));
  });

  it("walks the shown path once, while it loads, without a second index of every row", async () => {
    const { threadId } = fresh().createBot({}, { seedMessages: false });
    // two PCs' lines in one chat: each block's parents are stored after it
    const order = Array.from({ length: 3_000 }, (_, i) => `m${i}`);
    const stored = Array.from({ length: 30 }, (_, block) => order.slice(block * 100, block * 100 + 100)).toReversed().flat();
    applySyncedRows(threadId, stored.map((id): Message => ({ id, at: 1, role: "bot", kind: "text", text: id, parentId: order[order.indexOf(id) - 1] ?? null })));
    const saver = fresh();
    saver.setActiveLeaf(threadId, "m2999");
    let indexed = 0;
    vi.stubGlobal("Map", class<K, V> extends Map<K, V> {
      constructor(entries?: Iterable<readonly [K, V]> | null) {
        super(entries);
        if (this.size === stored.length) indexed++;
      }
    });
    const store = fresh();
    try {
      await coldLoad(store, threadId);
      let read = 0;
      for (const row of store.messagesFor(threadId)) {
        const { parentId } = row;
        Object.defineProperty(row, "parentId", { enumerable: true, get: () => (read++, parentId) });
      }
      expect(store.activePath(threadId).map((row) => row.id)).toEqual(order);
      expect({ read, indexed }).toEqual({ read: 0, indexed: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps each moved row's newest copy when the pages it moved to are read again", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    applySyncedRows(bot.threadId, Array.from({ length: 1024 }, (_, n): Message => ({ id: `pad-${n}`, at: n, role: "user", kind: "text", text: "filler" })));
    const row = (id: string, text: string): Message => ({ id, at: Date.now(), role: "user", kind: "text", text });
    const rowid = (id: string) => Number(messageDatabase().prepare("SELECT rowid FROM messages WHERE thread_id = ? AND id = ?").get(bot.threadId, id)?.rowid);
    const writes = new Map([[rowid("pad-1023"), () => {
      insertMessage(bot.threadId, row("pad-0", "moved"));
      insertMessage(bot.threadId, row("twice", "moves again"));
      insertMessage(bot.threadId, row("last", "deleted later"));
      writes.set(rowid("last"), () => {
        insertMessage(bot.threadId, row("twice", "moved again"));
        writes.set(rowid("twice"), () => {
          messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(bot.threadId, "last");
          insertMessage(bot.threadId, row("next", "after the delete"));
        });
      });
    }]]);
    const post = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: { threadId?: string; after?: number }, transfer) {
      const write = request.threadId === bot.threadId && request.after !== undefined ? writes.get(request.after) : undefined;
      if (write) {
        writes.delete(request.after!);
        write();
      }
      post.call(this, request, transfer);
    });
    const store = fresh();
    await coldLoad(store, bot.threadId);
    expect(writes.size).toBe(0);
    expect(store.loaded(bot.threadId)).toBe(true);
    expect(store.messagesFor(bot.threadId)).toEqual(fresh().messagesFor(bot.threadId));
  });

  it("weighs a chat by the rows it ends with when some are edited, moved or removed during the load", async () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const row = (n: number, text: string): Message => ({ id: `row-${n}`, at: n, role: "user", kind: "text", text });
    applySyncedRows(bot.threadId, Array.from({ length: 1024 }, (_, n) => row(n, "x".repeat(n < 3 ? 5_000 : 1))));
    const post = Worker.prototype.postMessage;
    let written = false;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: { threadId?: string; after?: number }, transfer) {
      if (!written && request.threadId === bot.threadId && request.after) {
        written = true;
        updateMessage(bot.threadId, row(0, "edited"));
        insertMessage(bot.threadId, row(1, "moved"));
        messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(bot.threadId, "row-2");
      }
      post.call(this, request, transfer);
    });
    const store = fresh();
    const adopt = vi.spyOn(store, "adopt");
    await coldLoad(store, bot.threadId);
    expect(written).toBe(true);
    expect(adopt.mock.calls.map(([, read]) => read.chars)).toEqual([readThread(bot.threadId, "").chars]);
  });

  it("takes a send made during the load by key, and loads it with the chat", async () => {
    const setup = fresh();
    const bot = setup.createBot({});
    for (let n = 0; n < 2_500; n++) setup.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `step ${n}` });
    const head = setup.activeLeaf(bot.threadId);
    const store = fresh();
    const load = coldLoad(store, bot.threadId);
    const sent = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "sent right after Map opened" });
    expect(store.loaded(bot.threadId)).toBe(false);
    expect(sent.parentId).toBe(head);
    await load;
    expect(store.loaded(bot.threadId)).toBe(true);
    const read = fresh();
    expect(store.messagesFor(bot.threadId)).toEqual(read.messagesFor(bot.threadId));
    expect(store.messagesFor(bot.threadId).filter((row) => row.id === sent.id)).toHaveLength(1);
    expect(store.activeLeaf(bot.threadId)).toBe(sent.id);
  });

  it("finds a send by Map's key read, or among the rows stored since, without loading the chat", async () => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    const before = setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "sent before", sendId: "sent-before-map-open" });
    for (let n = 0; n < 50; n++) setup.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `step ${n}` });
    const store = fresh();
    unnoted();
    coldSendIds(store, bot.threadId);
    expect(await sentRow(store, bot.threadId, "sent-before-map-open")).toEqual(before);
    const after = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "sent after", sendId: "sent-after-map-open" });
    expect(await sentRow(store, bot.threadId, "sent-after-map-open")).toEqual(after);
    expect(await sentRow(store, bot.threadId, "never-sent-anywhere")).toBeUndefined();
    expect(store.loaded(bot.threadId)).toBe(false);
  });

  it.each([true, false])("finds a send by its id without loading the chat (every key noted: %s)", async (noted) => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    const sent = setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "sent", sendId: "sent-long-ago", at: Date.now() - 90_000 });
    setup.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "from a clock ahead", at: Date.now() + 60_000 });
    if (!noted) unnoted();
    const store = fresh();
    expect(await sentRow(store, bot.threadId, "sent-long-ago")).toEqual(sent);
    expect(await sentRow(store, bot.threadId, "never-sent")).toBeUndefined();
    expect(store.loaded(bot.threadId)).toBe(false);
  });

  it("finds a send that took a deleted row's rowid behind Map's key read", async () => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    for (let n = 0; n < 50; n++) setup.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `step ${n}` });
    const top = setup.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "newest" });
    const store = fresh();
    unnoted();
    coldSendIds(store, bot.threadId);
    expect(await sentRow(store, bot.threadId, "nothing-sent-yet-here")).toBeUndefined();
    const rowid = (id: string) => Number(messageDatabase().prepare("SELECT rowid FROM messages WHERE thread_id = ? AND id = ?").get(bot.threadId, id)?.rowid);
    const cursor = rowid(top.id);
    messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(bot.threadId, top.id);
    const sent = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "sent", sendId: "sent-behind-the-cursor" });
    expect(rowid(sent.id)).toBe(cursor);
    expect(await sentRow(store, bot.threadId, "sent-behind-the-cursor")).toEqual(sent);
  });

  it("answers another chat's page and key check while a long chat's key read runs", async () => {
    const [long, page, sent] = [longChat(), longChat(50), longChat(50)];
    unnoted();
    const store = fresh();
    const answered: string[] = [];
    const note = (name: string) => () => void answered.push(name);
    const others: Promise<void>[] = [];
    onKeyRead(long, { after: () => others.push(chatListPage(store, page, 20).then(note("page")), sentRow(store, sent, "never-sent").then(note("key"))) });
    await sentRow(store, long, "never-sent").then(note("long key"));
    await Promise.all(others);
    expect(answered).toEqual(["page", "key", "long key"]);
    expect([long, page, sent].some((threadId) => store.loaded(threadId))).toBe(false);
  });

  it("finds the first of two sends with one key, and one stored while the keys are read", async () => {
    const threadId = longChat();
    const setup = fresh();
    const first = setup.appendMessage(threadId, { role: "user", kind: "text", text: "first", sendId: "sent-twice" });
    longChat(LONG, threadId);
    setup.appendMessage(threadId, { role: "user", kind: "text", text: "second", sendId: "sent-twice" });
    unnoted();
    const store = fresh();
    let late: Message | undefined;
    onKeyRead(threadId, { after: () => { late = store.appendMessage(threadId, { role: "user", kind: "text", text: "late", sendId: "sent-meanwhile" }); } });
    coldSendIds(store, threadId);
    expect(await sentRow(store, threadId, "sent-twice")).toEqual(first);
    expect(late).toBeDefined();
    expect(await sentRow(store, threadId, "sent-meanwhile")).toEqual(late);
    expect(store.loaded(threadId)).toBe(false);
  });

  it("finds a line stored while the keys are read, though sync brings its key later", async () => {
    const [threadId, other] = [longChat(), longChat(50)];
    unnoted();
    const store = fresh();
    const line: Message = { id: "from-the-other-pc", at: 2, role: "user", kind: "text", text: "sent" };
    // the other chat's page is answered between two parts of the key read
    onKeyRead(threadId, { after: () => void chatListPage(store, other, 20).then(() => applySyncedRows(threadId, [line])) });
    expect(await sentRow(store, threadId, "sent-there")).toBeUndefined();
    expect(rowCursor(threadId, line.id)).toBe(lastCursor(threadId));
    applySyncedRows(threadId, [{ ...line, sendId: "sent-there" }]);
    expect((await sentRow(store, threadId, "sent-there"))?.id).toBe(line.id);
    expect(store.loaded(threadId)).toBe(false);
  });

  it("finds a send that took a deleted row's rowid while the keys are read", async () => {
    const [threadId, other] = [longChat(), longChat(50)];
    const top = fresh().appendMessage(threadId, { role: "bot", kind: "text", text: "newest" });
    unnoted();
    const store = fresh();
    const cursor = lastCursor(threadId);
    let sent: Message | undefined;
    // the other chat's page is answered between two parts of the key read
    onKeyRead(threadId, { after: () => void chatListPage(store, other, 20).then(() => {
      messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(threadId, top.id);
      sent = store.appendMessage(threadId, { role: "user", kind: "text", text: "sent", sendId: "sent-behind-the-read" });
    }) });
    const found = await sentRow(store, threadId, "sent-behind-the-read");
    expect(sent && rowCursor(threadId, sent.id)).toBe(cursor);
    expect(found).toEqual(sent);
  });

  it("goes on with a key read when another request fails beside it", async () => {
    const [threadId, other] = [longChat(), longChat(50)];
    const sent = fresh().appendMessage(threadId, { role: "user", kind: "text", text: "sent", sendId: "sent-last" });
    unnoted();
    const store = fresh();
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    let page: ReturnType<typeof chatListPage> | undefined;
    onKeyRead(threadId, { after: () => {
      const post = Worker.prototype.postMessage;
      vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker, request: object, transfer) { post.call(this, { ...request, file: DATA_DIR }, transfer); });
      page = chatListPage(store, other, 20);
    } });
    expect(await sentRow(store, threadId, "sent-last")).toEqual(sent);
    expect(await page).toBeNull();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(store.loaded(threadId)).toBe(false);
  });

  it("reads the chat when its key read fails", async () => {
    const threadId = longChat(50);
    const sent = fresh().appendMessage(threadId, { role: "user", kind: "text", text: "sent", sendId: "sent-last" });
    unnoted();
    const store = fresh();
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    onKeyRead(threadId, { before: (request) => { request.file = DATA_DIR; } });
    expect(await sentRow(store, threadId, "sent-last")).toEqual(sent);
    expect(failed).toHaveBeenCalledWith(expect.stringContaining("cold sendId read failed"), threadId, expect.anything());
    expect(store.loaded(threadId)).toBe(true);
  });

  it("posts a teammate's reply once by its mail key without loading the chat", () => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "ask your teammate" });
    const reply = (task: string) => ({ role: "bot" as const, kind: "activity" as const, text: "All green", comm: { groupId: "", withBotId: "peer", withName: "Peer", withColor: "", peer: "reply" as const, mailKey: `${task}:reply:${bot.threadId}` } });
    const store = fresh();
    const first = store.appendMessage(bot.threadId, reply("one"));
    const again = fresh();
    expect(again.appendMessage(bot.threadId, reply("one"))).toEqual(first);
    const second = again.appendMessage(bot.threadId, reply("two"));
    expect([store.loaded(bot.threadId), again.loaded(bot.threadId)]).toEqual([false, false]);
    expect(again.taskByThread(bot.id, bot.threadId)?.mailUnread).toEqual([first.id, second.id]);
    expect(fresh().messagesFor(bot.threadId).slice(1)).toEqual([first, second]);
  });

  it("dismisses an unloaded chat's first-run quiz by key when the user sends", () => {
    const bot = fresh().createBot({});
    // older builds seeded this quiz; their chats still hold it
    fresh().appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "What do you mostly want help with?", subtitle: "", options: ["Work & projects"] } });
    expect(fresh().messagesFor(bot.threadId).some((row) => row.kind === "options" && !row.card?.dismissed)).toBe(true);
    const store = fresh();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(store.loaded(bot.threadId)).toBe(false);
    expect(fresh().messagesFor(bot.threadId).filter((row) => row.kind === "options").map((row) => row.card?.dismissed)).toEqual([true]);
  });

  it("looks for a first-run quiz without reading the chat's questions", () => {
    const bot = fresh().createBot({}, { seedMessages: false });
    const setup = fresh();
    for (let n = 0; n < 300; n++) setup.appendMessage(bot.threadId, card(`old ${n}`));
    const quiz = setup.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "What do you mostly want help with?", subtitle: "", options: ["Work & projects"] } });
    setup.flushSaves();
    const store = fresh();
    const count = countRows();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    expect(count.rows).toBeLessThan(60);
    expect(store.loaded(bot.threadId)).toBe(false);
    expect(fresh().messagesFor(bot.threadId).filter((row) => row.card?.dismissed).map((row) => row.id)).toEqual([quiz.id]);
  });

  it("keeps the chat the store loaded first", async () => {
    const setup = fresh();
    const bot = setup.createBot({}, { seedMessages: false });
    for (let n = 0; n < 50; n++) setup.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `step ${n}` });
    const store = fresh();
    const load = coldLoad(store, bot.threadId);
    const own = store.messagesFor(bot.threadId);
    await load;
    expect(store.messagesFor(bot.threadId)).toBe(own);
  });

  it("loads nothing for a chat deleted during the load", async () => {
    const store = fresh();
    const bot = store.createBot({}, { seedMessages: false });
    const task = store.createTask(bot.id, "Doomed")!;
    for (let n = 0; n < 50; n++) store.appendMessage(task.threadId, { role: "bot", kind: "text", text: `step ${n}` });
    const cold = fresh();
    const load = coldLoad(cold, task.threadId);
    store.deleteTask(bot.id, task.threadId);
    await load;
    expect(cold.loaded(task.threadId)).toBe(false);
  });
});
