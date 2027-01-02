import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { readThread, replaceThread } from "./message-db.ts";
import { paneWakeChats } from "./pane-wake.ts";
import { Store, type Message } from "./store.ts";
import { rowPlaces } from "./thread-cache.ts";
import type { SyncChange } from "./thread-sync-v2.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { countRows } from "./testing/count-rows.ts";
import { removeTestData } from "./testing/test-home.ts";

const selection = () => ({ instanceId: "claude", model: "opus" });
const size = (threadId: string) => readThread(threadId, "").chars;

/** Chats of `rows` rows each, written by one store; the store under test reads them cold. */
function chats(count: number, rows: number, text = (index: number) => `row ${index}`): string[] {
  const setup = new Store(selection);
  return Array.from({ length: count }, () => {
    const { threadId } = setup.createBot({}, { seedMessages: false });
    for (let index = 0; index < rows; index++) setup.appendMessage(threadId, { role: "user", kind: "text", text: text(index) });
    return threadId;
  });
}

describe("thread cache", () => {
  beforeEach(() => removeTestData(DATA_DIR));
  afterEach(() => vi.restoreAllMocks());

  it("drops the old row index when a shorter transcript replaces the same array", () => {
    const store = new Store(selection);
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const task = { threadId, title: "Chat", createdAt: 1 };
    const rows = Array.from({ length: 200 }, (_, i): Message => ({ id: `r${i}`, role: "bot", kind: "text", at: i }));
    store.adoptSyncedTask(id, task, rows, "r199");
    const loaded = store.messagesFor(threadId);
    store.linesUp(threadId, "r100", 1, loaded.length);
    expect(rowPlaces.get(loaded)?.places.size).toBe(1);
    store.linesUp(threadId, "r0", 1, loaded.length);
    expect(rowPlaces.has(loaded)).toBe(true);
    store.adoptSyncedTask(id, task, rows.slice(0, 1), "r0");
    expect(store.messagesFor(threadId)).toBe(loaded);
    expect(rowPlaces.has(loaded)).toBe(false);
  });

  it("refreshes the projection after appends, forks, head changes and sync imports", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const { threadId } = bot;
    const first = store.appendMessage(threadId, { role: "user", kind: "text", text: "first" });
    const original = store.activePath(threadId);
    expect(store.activePath(threadId)).toBe(original);

    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "reply" });
    expect(original).toEqual([first]);
    expect(store.activePath(threadId)).toEqual([first, reply]);
    const fork = store.branchMessage(threadId, first.id, "fork")!;
    expect(store.activePath(threadId)).toEqual([fork]);
    store.setActiveLeaf(threadId, first.id);
    expect(store.activePath(threadId)).toEqual([first, reply]);

    const imported = { ...first, text: "imported" };
    store.applySyncChanges(bot.id, threadId, [{ cursor: 1, kind: "row", rowId: first.id, value: imported, conflict: false }]);
    expect(store.activePath(threadId)).toEqual([imported, reply]);
    store.applySyncChanges(bot.id, threadId, [{ cursor: 2, kind: "head", rowId: "head", value: fork.id, conflict: false }]);
    expect(store.activePath(threadId)).toEqual([fork]);

    const replacement = { ...fork, text: "replaced by snapshot" };
    store.adoptSyncedTask(bot.id, { threadId, title: "Imported", createdAt: 1 }, [replacement], fork.id);
    expect(store.activePath(threadId)).toEqual([replacement]);
  });

  it("lands synced lines without reading and rewriting the other bots", () => {
    const store = new Store(selection);
    const other = store.createBot({}, { seedMessages: false });
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    let reads = 0;
    const description = other.description;
    Object.defineProperty(other, "description", { enumerable: true, get: () => { reads++; return description; } });
    const line: Message = { id: "new", parentId: null, role: "bot", kind: "text", text: "ready", at: 42 };
    store.applySyncChanges(id, threadId, [
      { cursor: 1, kind: "row", rowId: line.id, value: line, conflict: false },
      { cursor: 2, kind: "head", rowId: "", value: line.id, conflict: false },
    ]);
    expect(store.activePath(threadId)).toEqual([line]);
    expect(new Store(selection).activePath(threadId)).toEqual([line]);
    expect(reads).toBe(0);
    store.applySyncChanges(id, threadId, [{ cursor: 3, kind: "metadata", rowId: "", value: { title: "New", createdAt: 12 }, conflict: false }]);
    expect(new Store(selection).taskByThread(id, threadId)?.title).toBe("New");
  });

  it("keeps task order and flushes pending saves when only the synced head changes", () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot({}, { seedMessages: false });
    const { threadId } = bot;
    const other = store.createTask(bot.id, "Other", false)!;
    other.createdAt = 1;
    const head: SyncChange = { cursor: 1, kind: "head", rowId: "", value: null, conflict: false };
    store.applySyncChanges(bot.id, threadId, [head], false);
    expect(new Store(selection).bot(bot.id)?.tasks?.[0]?.threadId).toBe(threadId);
    store.markShortened(bot.id, threadId, "inst", "last");
    store.applySyncChanges(bot.id, threadId, [head], false);
    expect(new Store(selection).taskByThread(bot.id, threadId)?.shortened).toEqual({ inst: "last" });
  });

  it("keeps the first title of a legacy chat after a sync edit and restart", () => {
    const setup = new Store(selection);
    const bot = setup.createBot({}, { seedMessages: false });
    const { id, threadId } = bot;
    const line = setup.appendMessage(threadId, { role: "user", kind: "text", text: "First" });
    delete bot.tasks;
    setup.saveBots();
    const store = new Store(selection);
    expect(store.taskByThread(id, threadId)?.title).toBe("First");
    const changed = { ...line, text: "Edited" };
    store.applySyncChanges(id, threadId, [{ cursor: 1, kind: "row", rowId: line.id, value: changed, conflict: false }], false);
    expect(new Store(selection).activePath(threadId)).toEqual([changed]);
    expect(new Store(selection).taskByThread(id, threadId)?.title).toBe("First");
  });

  it("finds a synced ancestor that lands after its child's path was read", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const { threadId } = bot;
    const first = store.appendMessage(threadId, { role: "user", kind: "text", text: "first" });
    const parent: Message = { id: "synced-parent", parentId: first.id, at: first.at + 1, role: "bot", kind: "text", text: "parent" };
    const child: Message = { id: "synced-child", parentId: parent.id, at: first.at + 2, role: "user", kind: "text", text: "child" };
    const row = (message: Message): SyncChange => ({ cursor: 0, kind: "row", rowId: message.id, value: message, conflict: false });
    store.applySyncChanges(bot.id, threadId, [row(child), { cursor: 0, kind: "head", rowId: "head", value: child.id, conflict: false }]);
    expect(store.activePath(threadId)).toEqual([child]);
    store.applySyncChanges(bot.id, threadId, [row(parent)]);
    expect(store.activePath(threadId)).toEqual([first, parent, child]);
  });

  it("drops the least recently used chats once their size passes the budget", () => {
    const [a, b, c, d] = chats(4, 4);
    const store = new Store(selection, { threadCacheChars: size(a!) * 2.5 });
    for (const threadId of [a!, b!, c!]) store.messagesFor(threadId);
    expect([a, b, c].map((threadId) => store.loaded(threadId!))).toEqual([false, true, true]);
    store.messagesFor(b!);
    store.messagesFor(d!);
    expect([a, b, c, d].map((threadId) => store.loaded(threadId!))).toEqual([false, true, false, true]);
  });

  it("keeps the two newest chats even when one alone is over the budget", () => {
    const [a, b] = chats(2, 4);
    const store = new Store(selection, { threadCacheChars: size(a!) / 2 });
    store.messagesFor(a!);
    store.messagesFor(b!);
    expect([store.loaded(a!), store.loaded(b!)]).toEqual([true, true]);
  });

  it("keeps a chat bigger than the whole budget when two other chats are read after it", () => {
    const [big] = chats(1, 8, (index) => `${index}${"x".repeat(32_768)}`);
    const [b, c] = chats(2, 1);
    const store = new Store(selection, { threadCacheChars: size(big!) / 2 });
    for (const threadId of [big!, b!, c!]) store.messagesFor(threadId);
    // dropping it frees nothing that can stay, and its next read re-reads every row on the server loop
    expect(store.loaded(big!)).toBe(true);
  });

  it("keeps only the newest chat bigger than the whole budget once it goes idle", () => {
    const bigs = chats(8, 2, (index) => `${index}${"x".repeat(32_768)}`);
    const [b, c] = chats(2, 1);
    const store = new Store(selection, { threadCacheChars: size(bigs[0]!) / 2 });
    for (const threadId of [...bigs, b!, c!]) store.messagesFor(threadId);
    expect(bigs.map((threadId) => store.loaded(threadId))).toEqual([...Array(7).fill(false), true]);
  });

  it("keeps small chats that fit beside a chat bigger than the whole budget", () => {
    const [big] = chats(1, 2, (index) => `${index}${"x".repeat(32_768)}`);
    const small = chats(3, 1);
    const store = new Store(selection, { threadCacheChars: size(big!) / 2 });
    for (const threadId of [big!, ...small]) store.messagesFor(threadId);
    let misses = 0;
    for (let round = 0; round < 4; round++) {
      for (const threadId of small) {
        if (!store.loaded(threadId)) misses++;
        store.messagesFor(threadId);
      }
    }
    expect(misses).toBe(0);
    expect(store.loaded(big!)).toBe(true);
  });

  it("weighs a chat by its rows' size, not their count", () => {
    const [long, b, c] = chats(3, 2, (index) => `${index}${"x".repeat(32_768)}`);
    const store = new Store(selection, { threadCacheChars: size(long!) * 2.5 });
    for (const threadId of [long!, b!, c!]) store.messagesFor(threadId);
    expect([long, b, c].map((threadId) => store.loaded(threadId!))).toEqual([false, true, true]);
  });

  it("drops an idle chat once a patch grows the loaded ones past the budget", () => {
    const [a, b, c] = chats(3, 1);
    const store = new Store(selection, { threadCacheChars: size(a!) * 3.5 });
    for (const threadId of [a!, b!, c!]) store.messagesFor(threadId);
    expect(store.loaded(a!)).toBe(true);
    store.patchMessage(c!, store.activeLeaf(c!)!, { text: "x".repeat(size(a!) * 2) });
    expect([a, b, c].map((threadId) => store.loaded(threadId!))).toEqual([false, true, true]);
  });

  it("drops an idle chat once synced rows grow the loaded ones past the budget", () => {
    const setup = new Store(selection);
    const bots = Array.from({ length: 3 }, () => setup.createBot({}, { seedMessages: false }));
    for (const bot of bots) setup.appendMessage(bot.threadId, { role: "user", kind: "text", text: "hi" });
    const [a, b, c] = bots.map((bot) => bot.threadId);
    const store = new Store(selection, { threadCacheChars: size(a!) * 3.5 });
    for (const threadId of [a!, b!, c!]) store.messagesFor(threadId);
    let parent = store.activeLeaf(c!);
    const changes: SyncChange[] = Array.from({ length: 10 }, (_, index) => {
      const message: Message = { id: `synced-${index}`, parentId: parent, at: index + 1, role: "bot", kind: "text", text: `synced ${index}` };
      parent = message.id;
      return { cursor: 0, kind: "row", rowId: message.id, value: message, conflict: false };
    });
    store.applySyncChanges(bots[2]!.id, c!, changes);
    expect(store.loaded(a!)).toBe(false);
    expect(store.messagesFor(c!).map((message) => message.id)).toContain("synced-9");
  });

  it("never drops a chat a turn is running in", () => {
    const setup = new Store(selection);
    const busy = setup.createBot({}, { seedMessages: false });
    setup.appendMessage(busy.threadId, { role: "user", kind: "text", text: "go" });
    const others = chats(3, 4);
    const store = new Store(selection, { threadCacheChars: size(others[0]!) * 1.5 });
    store.setActivity(busy.id, "working");
    store.messagesFor(busy.threadId);
    for (const threadId of others) store.messagesFor(threadId);
    expect(store.loaded(busy.threadId)).toBe(true);
    expect(store.loaded(others[0]!)).toBe(false);
  });

  it("finishes a turn without reading its chat back after other chats filled the cache", () => {
    const [held, ...others] = chats(4, 50);
    const store = new Store(selection, { threadCacheChars: size(held!) * 1.5 });
    const bot = store.bots.find((item) => item.threadId === held)!;
    store.setActivity(bot.id, "working");
    store.messagesFor(held!);
    for (const id of others) store.messagesFor(id);
    const count = countRows();
    store.setActivity(bot.id, "idle");
    expect(store.activePath(held!)).toHaveLength(50);
    expect(count.rows).toBeLessThan(10);
  });

  it("keeps a chat its driver still owns after Stop marked the bot idle", () => {
    const [held, ...others] = chats(4, 4);
    const store = new Store(selection, { threadCacheChars: size(held!) * 1.5 });
    store.holdThreads(() => [held!]);
    for (const threadId of [held!, ...others]) store.messagesFor(threadId);
    expect(store.loaded(held!)).toBe(true);
    expect(store.loaded(others[0]!)).toBe(false);
  });

  it("evicts eligible chats when turns settle without another cache write", () => {
    const ids = chats(4, 4);
    const store = new Store(selection, { threadCacheChars: size(ids[0]!) * 2.5 });
    const bots = ids.map((id) => store.botByThread(id)!);
    const held = new Set(ids);
    store.holdThreads(() => held);
    for (const bot of bots) {
      store.setActivity(bot.id, "working");
      store.messagesFor(bot.threadId);
    }
    expect(ids.map((id) => store.loaded(id))).toEqual([true, true, true, true]);
    for (const bot of bots) {
      held.delete(bot.threadId);
      store.setActivity(bot.id, "idle");
    }
    expect(ids.map((id) => store.loaded(id))).toEqual([false, false, true, true]);
  });

  it("evicts a stopped chat only after the driver releases it", () => {
    const [held, b, c] = chats(3, 4);
    const store = new Store(selection, { threadCacheChars: size(b!) + size(c!) });
    const bot = store.botByThread(held!)!;
    const driverThreads = new Set([held!]);
    store.holdThreads(() => driverThreads);
    store.setActivity(bot.id, "working");
    for (const id of [held!, b!, c!]) store.messagesFor(id);
    store.setActivity(bot.id, "idle");
    expect(store.loaded(held!)).toBe(true);
    driverThreads.delete(held!);
    store.trimThreadCache();
    expect([held, b, c].map((id) => store.loaded(id!))).toEqual([false, true, true]);
  });

  it("finds a pending pane wake after evicting legacy rows with a stored head", () => {
    const [legacy, b, c] = chats(3, 4);
    replaceThread(legacy!, [
      { id: "user", at: 1, role: "user", kind: "text", text: "Watch the worker" },
      { id: "note", at: 2, role: "bot", kind: "note", text: "Worker finished", origin: "home" },
      { id: "activity", at: 3, role: "bot", kind: "activity", text: "Reviewing" },
    ], "activity");
    const store = new Store(selection, { threadCacheChars: size(b!) + size(c!) });
    const bot = store.botByThread(legacy!)!;
    store.markPaneNotesDelivered(bot.id, bot.threadId, undefined);
    const wake = { botId: bot.id, threadId: bot.threadId };
    const wakes = () => bootRowsNow([], DATA_DIR, Date.now(), [], { chats: paneWakeChats(store), deviceId: "home" }).paneWakes;
    store.messagesFor(legacy!);
    expect(wakes()).toEqual([wake]);
    store.messagesFor(b!);
    store.messagesFor(c!);
    expect(store.loaded(legacy!)).toBe(false);
    expect(wakes()).toEqual([wake]);
    expect(store.loaded(legacy!)).toBe(false);
  });

  it("warms a chat only into spare room, and drops it before the chats in use", () => {
    const [open, other, warmed, fits, later] = chats(5, 4);
    const store = new Store(selection, { threadCacheChars: size(open!) * 2.5 });
    store.messagesFor(open!);
    store.messagesFor(other!);
    store.warm(warmed!);
    expect([store.loaded(open!), store.loaded(other!), store.loaded(warmed!)]).toEqual([true, true, false]);
    store.messagesFor(other!);
    const roomy = new Store(selection, { threadCacheChars: size(open!) * 3.5 });
    roomy.messagesFor(open!);
    roomy.warm(fits!);
    roomy.messagesFor(other!);
    roomy.messagesFor(later!);
    expect([open, fits, other, later].map((threadId) => roomy.loaded(threadId!))).toEqual([true, false, true, true]);
  });

  it("a dropped chat reads back whole and takes new rows on its branch", () => {
    const [a, b, c] = chats(3, 4);
    const store = new Store(selection, { threadCacheChars: size(a!) * 2.5 });
    const before = store.messagesFor(a!).map((message) => message.id);
    store.messagesFor(b!);
    store.messagesFor(c!);
    expect(store.loaded(a!)).toBe(false);
    const added = store.appendMessage(a!, { role: "user", kind: "text", text: "after" });
    expect(added.parentId).toBe(before.at(-1));
    expect(store.messagesFor(a!).map((message) => message.id)).toEqual([...before, added.id]);
    expect(new Store(selection).activePath(a!).map((message) => message.id)).toEqual([...before, added.id]);
  });
});
