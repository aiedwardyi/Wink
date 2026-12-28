import { once } from "node:events";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { lastMessageAt, messageDatabase } from "./message-db.ts";
import { coalescedSave, sendNow } from "./save-defer.ts";
import { readSessionSystem, writeSessionSystem } from "./session-system.ts";
import { _resetSteerQueue, beginSteer, cancelQueuedSends, drainSteeredMessages, initializeSteerQueue, isSendCancelled, queueSteeredMessage } from "./steer-queue.ts";
import { Store } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";

const BOTS = join(DATA_DIR, "bots.json");
const GROUPS = join(DATA_DIR, "groups.json");
const SLOW_MS = 200;
const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const block = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const savedBots = () => JSON.parse(readFileSync(BOTS, "utf8"));

function whileLocked(path: string, run: (store: Store) => void = () => {}) {
  const read = fs.readFileSync;
  const held = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
    if (file === path) throw new Error("held");
    return read(file, options);
  });
  syncBuiltinESMExports();
  try {
    const live = new Store(selection);
    run(live);
    return live;
  } finally {
    held.mockRestore();
    syncBuiltinESMExports();
  }
}

const turn = (store: Store, botId: string, threadId: string) => {
  store.setActivity(botId, "working", threadId);
  store.setResumeCursor(botId, "claude", "session-1", threadId);
  store.markTaskDispatched(botId, threadId, "claude", "claude-sonnet-5");
  settle(store, botId, threadId);
};

const settle = (store: Store, botId: string, threadId: string) => {
  store.addTaskUsage(botId, threadId, { input: 1200, output: 80, cachedInput: 900, costUsd: 0.02 });
  store.recordNativePrompt(botId, threadId, "claude", { first: 1200, last: 1200 }, 200_000);
  store.setActivity(botId, "idle");
  store.patchBot(botId, { unread: true }, { soon: true });
};

const CLIENT = `
const { parentPort, workerData } = require("node:worker_threads");
require("node:http").get({ host: "127.0.0.1", port: workerData }, (res) => {
  res.setEncoding("utf8");
  res.on("data", (text) => parentPort.postMessage({ text, at: Date.now() }));
});
`;

/** The reader runs on its own thread: this one is blocked while a save runs, so it cannot time an arrival. */
async function openStream() {
  let opened!: (res: ServerResponse) => void;
  const ready = new Promise<ServerResponse>((resolve) => { opened = resolve; });
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: hello\n\n");
    opened(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: a server listening on a TCP port reports an AddressInfo.
  const client = new Worker(CLIENT, { eval: true, workerData: (server.address() as AddressInfo).port });
  const arrival = async (): Promise<{ text: string; at: number }> => (await once(client, "message"))[0];
  const hello = arrival();
  const res = await ready;
  await hello;
  return {
    res,
    arrival,
    async close() {
      await client.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("saves off the reply path", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  describe.each(["bots", "groups"] as const)("interrupted %s save", (kind) => {
    const file = kind === "bots" ? BOTS : GROUPS;
    const next = file + ".next";
    function prepare() {
      const store = new Store(selection);
      const bot = store.createBot({ name: "First" }, { seedMessages: false });
      const group = store.createGroup("First", [bot.id]);
      const before = readFileSync(file, "utf8");
      atomic.stageList(file, before.replace("First", "Saved"));
      const failed = vi.spyOn(console, "error").mockImplementation(() => {});
      const edit = (live: Store) => kind === "bots" ? live.patchBot(bot.id, { pinned: true }) : live.patchGroup(group.id, { pinned: true });
      return { before, failed, edit };
    }

    it.each(["publish", "remove", "set aside", "migrate"])("starts when it cannot %s", (step) => {
      const { before, failed, edit } = prepare();
      const rename = fs.renameSync;
      const unlink = fs.unlinkSync;
      const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
      if (step === "set aside") writeFileSync(file, before.replace("First", "Other"));
      if (step === "migrate") {
        fs.unlinkSync(next);
        const list = JSON.parse(before);
        if (kind === "bots") list[0].busy = true;
        else delete list[0].defaultResponder;
        writeFileSync(file, JSON.stringify(list));
      }
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === file || from === next) throw full;
        rename(from, to);
      });
      vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
        if (path === next) throw full;
        unlink(path);
      });
      if (step === "remove") vi.mocked(fs.renameSync).mockRestore();
      syncBuiltinESMExports();
      const live = new Store(selection);
      const name = step === "set aside" ? "Other" : step === "migrate" ? "First" : "Saved";
      expect(live[kind][0]?.name).toBe(name);
      expect(failed).toHaveBeenCalledWith("store: save failed, the next one retries", full);
      if (step === "publish") expect(readFileSync(file, "utf8")).toBe(before);
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      edit(live);
      expect(fs.existsSync(next)).toBe(false);
      expect(new Store(selection)[kind][0]).toMatchObject({ name, pinned: true });
      if (step === "set aside") expect(fs.readdirSync(DATA_DIR).some((name) => name.startsWith(kind + ".json.bad-"))).toBe(true);
    });

    it.each(["save", "flush"])("keeps a change it could not read until the next %s", (when) => {
      const { before, failed, edit } = prepare();
      const read = fs.readFileSync;
      const locked = Object.assign(new Error("held"), { code: "EBUSY" });
      const held = vi.spyOn(fs, "readFileSync").mockImplementation((path, options) => {
        if (path === next) throw locked;
        return read(path, options);
      });
      syncBuiltinESMExports();
      const live = new Store(selection);
      expect(live[kind][0]?.name).toBe("First");
      expect(failed).toHaveBeenCalledWith("store: save failed, the next one retries", locked);
      expect(read(file, "utf8")).toBe(before);
      held.mockRestore();
      syncBuiltinESMExports();
      if (when === "flush") live.flushSaves();
      edit(live);
      expect(live[kind][0]).toMatchObject({ name: "Saved", pinned: true });
      expect(fs.existsSync(next)).toBe(false);
      expect(new Store(selection)[kind][0]).toMatchObject({ name: "Saved", pinned: true });
    });

    it("keeps a folder in the way intact", () => {
      const { edit, failed } = prepare();
      fs.unlinkSync(next);
      fs.mkdirSync(next);
      writeFileSync(join(next, "inside"), "keep");
      const live = new Store(selection);
      expect(failed).toHaveBeenCalledOnce();
      expect(live[kind][0]?.name).toBe("First");
      edit(live);
      expect(fs.existsSync(next)).toBe(false);
      const kept = fs.readdirSync(DATA_DIR).find((name) => name.startsWith(kind + ".json.bad-"));
      expect(readFileSync(join(DATA_DIR, kept!, "inside"), "utf8")).toBe("keep");
      expect(new Store(selection)[kind][0]).toMatchObject({ name: "First", pinned: true });
    });

    it("keeps edits to earlier chats when the first new save adds a chat", () => {
      const { before } = prepare();
      const list = JSON.parse(before);
      list[0].tasks[0].title = "Recovered";
      const fields = kind === "bots" ? { resumeCursors: { first: "previous" } } : { pinnedMessageId: "previous" };
      Object.assign(list[0], fields);
      Object.assign(list[0].tasks[0], fields);
      atomic.stageList(file, JSON.stringify(list));
      const live = whileLocked(next);
      if (kind === "bots") live.createTask(list[0].id, "Another");
      else live.createGroupTask(list[0].id, "Another");
      if (kind === "bots") expect(live.bots[0]?.resumeCursors).toEqual({});
      else expect(live.groups[0]?.pinnedMessageId).toBeUndefined();
      expect(new Store(selection)[kind][0]?.tasks?.map((task) => task.title)).toEqual(["Another", "Recovered"]);
    });

    it("keeps hidden chats when the older list predates tasks", () => {
      const { before, edit } = prepare();
      const list = JSON.parse(before);
      const old = JSON.parse(before);
      delete old[0].tasks;
      writeFileSync(file, JSON.stringify(old));
      atomic.recoverList(file, () => {});
      list[0].tasks[0].title = "Saved";
      list[0].tasks.unshift({ threadId: "new", title: "Hidden", createdAt: 1, resumeCursors: {} });
      list[0].threadId = "new";
      atomic.stageList(file, JSON.stringify(list));
      const live = whileLocked(next);
      edit(live);
      expect(new Store(selection)[kind][0]?.tasks?.map((task) => task.title)).toEqual(["Hidden", "Saved"]);
    });

    it("picks up a newer list that arrives during the startup flush", () => {
      const { before, edit } = prepare();
      const newer = readFileSync(next);
      atomic.stageList(file, before.replace("First", "Earlier"));
      const sync = fs.fsyncSync;
      vi.spyOn(fs, "fsyncSync").mockImplementationOnce((fd) => {
        sync(fd);
        writeFileSync(next, newer);
      });
      syncBuiltinESMExports();
      const live = new Store(selection);
      expect(live[kind][0]?.name).toBe("Saved");
      edit(live);
      expect(new Store(selection)[kind][0]).toMatchObject({ name: "Saved", pinned: true });
      expect(fs.existsSync(next)).toBe(false);
    });

    it("leaves the pending list in place while a folder hides the main file", () => {
      const { edit } = prepare();
      fs.renameSync(file, file + ".held");
      fs.mkdirSync(file);
      const live = new Store(selection);
      live.flushSaves();
      expect(fs.existsSync(next)).toBe(true);
      fs.rmdirSync(file);
      fs.renameSync(file + ".held", file);
      live.flushSaves();
      edit(live);
      expect(new Store(selection)[kind][0]).toMatchObject({ name: "Saved", pinned: true });
    });

    it("flushes the last edit even if it was made before the lock was released", () => {
      const { edit } = prepare();
      const live = whileLocked(next, (store) => expect(() => edit(store)).toThrow("held"));
      live.flushSaves();
      expect(fs.existsSync(next)).toBe(false);
      expect(new Store(selection)[kind][0]).toMatchObject({ name: "Saved", pinned: true });
    });

    it("keeps the original when a signed list has no usable records", () => {
      const { before } = prepare();
      atomic.stageList(file, "[null]");
      expect(new Store(selection)[kind][0]?.name).toBe("First");
      expect(readFileSync(file, "utf8")).toBe(before);
    });

    it("applies the new order without bringing a crashed turn back", () => {
      prepare();
      const original = new Store(selection);
      const bot = original.createBot({ name: "Second" }, { seedMessages: false });
      original.createGroup("Second", [bot.id]);
      const list = JSON.parse(readFileSync(file, "utf8"));
      list[0].name = "Recovered";
      if (kind === "bots") Object.assign(list[0], { busy: true, activity: "working", activeThreadId: bot.threadId, pendingModelSelection: { ...selection(), model: "next" } });
      atomic.stageList(file, JSON.stringify(list));
      const live = whileLocked(next);
      const ids = live[kind].map((row) => row.id).reverse();
      if (kind === "bots") live.reorderBots(ids);
      else live.reorderGroups(ids);
      expect(live[kind].map((row) => row.id)).toEqual(ids);
      expect(new Store(selection)[kind].map((row) => row.name)).toEqual(["Saved", "Recovered"]);
      if (kind === "bots") {
        expect(live.bot(bot.id)).toMatchObject({ busy: false, activity: "idle", modelSelection: { model: "next" } });
        expect(live.bot(bot.id)?.activeThreadId).toBeUndefined();
      }
    });

    it("returns to one ordinary write after the failed save lands", () => {
      const { edit } = prepare();
      const rename = fs.renameSync;
      const held = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === file) throw new Error("held");
        rename(from, to);
      });
      syncBuiltinESMExports();
      const live = new Store(selection);
      held.mockRestore();
      syncBuiltinESMExports();
      edit(live);
      const stage = vi.spyOn(atomic, "stageList");
      edit(live);
      expect(stage).not.toHaveBeenCalled();
    });
  });

  it("keeps the later failed save due when an earlier flush finishes", async () => {
    const first = Promise.resolve();
    const change = coalescedSave((background) => {
      if (background) return first;
      throw new Error("held");
    });
    change.start();
    expect(() => change.now()).toThrow("held");
    await first;
    expect(change.pending).toBe(true);
  });

  it("keeps both sessions and their saved context after a locked start", () => {
    const bot = new Store(selection).createBot({}, { seedMessages: false });
    const list = savedBots();
    list[0].resumeCursors = list[0].tasks[0].resumeCursors = { first: "previous" };
    atomic.stageList(BOTS, JSON.stringify(list));
    writeSessionSystem("first", "previous", "keep");
    const live = whileLocked(BOTS + ".next");
    live.setResumeCursor(bot.id, "second", "new", bot.threadId);
    expect(readSessionSystem("first", "previous")).toBe("keep");
    const saved = new Store(selection);
    expect(saved.bots[0]?.resumeCursors).toEqual({ first: "previous", second: "new" });
    expect(saved.activeTask(bot.id)?.resumeCursors).toEqual({ first: "previous", second: "new" });
  });

  it("keeps a waiting send for a chat only the locked list knows about", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const threadId = "waiting";
    const file = join(DATA_DIR, "queued-sends.json");
    const items = [{ messageId: "one", seq: 1, text: "First", prompt: "First", waited: true }];
    writeFileSync(file, JSON.stringify([{ botId: bot.id, threadId, items }]));
    const list = savedBots();
    list[0].tasks.push({ threadId, title: "Hidden", createdAt: 1, resumeCursors: {} });
    atomic.stageList(BOTS, JSON.stringify(list));
    try {
      const live = whileLocked(BOTS + ".next", initializeSteerQueue);
      expect(JSON.parse(readFileSync(file, "utf8"))[0]?.items).toEqual(items);
      live.patchBot(bot.id, { pinned: true });
      expect(live.botsFile).toBe("loaded");
      expect(live.taskByThread(bot.id, threadId)?.title).toBe("Hidden");
      expect(cancelQueuedSends(bot.id, threadId, live)).toMatchObject([{ text: "First" }]);
      _resetSteerQueue();
      initializeSteerQueue(new Store(selection));
      const send = vi.fn();
      drainSteeredMessages(live, send);
      expect(send).not.toHaveBeenCalled();
    } finally {
      _resetSteerQueue();
    }
  });

  it.each(["held", "broken"])("holds sends when the stop record is %s", (fault) => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const file = join(DATA_DIR, "stopped-sends.json");
    const sendId = "a-stopped-question";
    try {
      queueSteeredMessage(bot.id, bot.threadId, "First", { sendId });
      _resetSteerQueue();
      const stopped = JSON.stringify([sendId]);
      writeFileSync(file, fault === "held" ? stopped : "[");
      const live = fault === "held" ? whileLocked(file, initializeSteerQueue) : new Store(selection);
      if (fault === "broken") initializeSteerQueue(live);
      const send = vi.fn();
      drainSteeredMessages(live, send);
      expect(send).not.toHaveBeenCalled();
      queueSteeredMessage(bot.id, bot.threadId, "Second", { sendId: "another-question" });
      expect(readFileSync(file, "utf8")).toBe(fault === "held" ? stopped : "[");
      if (fault === "broken") writeFileSync(file, stopped);
      _resetSteerQueue();
      initializeSteerQueue(live);
      drainSteeredMessages(live, send);
      expect(isSendCancelled(sendId)).toBe(true);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[2]).toBe("Second");
    } finally {
      _resetSteerQueue();
    }
  });

  it("keeps an interrupted handoff until the chat accepts its row", () => {
    const store = new Store(selection);
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const sendId = "an-interrupted-handoff";
    try {
      beginSteer(id, threadId, undefined, { sendId, text: "Ready?" }).take();
      _resetSteerQueue();
      const blocked = new Store(selection);
      vi.spyOn(blocked, "appendMessage").mockImplementation(() => { throw new Error("full"); });
      initializeSteerQueue(blocked);
      _resetSteerQueue();
      const live = new Store(selection);
      initializeSteerQueue(live);
      const send = vi.fn();
      drainSteeredMessages(live, send);
      expect(send).not.toHaveBeenCalled();
      expect(live.activePath(threadId).filter(row => row.sendId === sendId)).toMatchObject([{ stopped: true }]);
    } finally {
      _resetSteerQueue();
    }
  });

  it("applies a synced task as soon as its bot becomes readable", () => {
    const bot = new Store(selection).createBot({}, { seedMessages: false });
    atomic.stageList(BOTS, readFileSync(BOTS, "utf8"));
    const db = messageDatabase();
    db.prepare("INSERT INTO pending_sync_tasks(bot, thread, update_json) VALUES (?, ?, ?)").run(bot.id, bot.threadId, JSON.stringify({
      metadata: { title: "Arrived", createdAt: 1 }, moved: false, mail: [],
    }));
    const live = whileLocked(BOTS);
    live.createBot({}, { seedMessages: false });
    expect(live.taskByThread(bot.id, bot.threadId)?.title).toBe("Arrived");
    live.renameTask(bot.id, bot.threadId, "Renamed");
    expect(new Store(selection).taskByThread(bot.id, bot.threadId)?.title).toBe("Renamed");
  });

  it("keeps a synced task until its bot list can be saved", () => {
    const bot = new Store(selection).createBot({}, { seedMessages: false });
    const db = messageDatabase();
    db.prepare("INSERT INTO pending_sync_tasks(bot, thread, update_json) VALUES (?, ?, ?)").run(bot.id, "synced", JSON.stringify({
      metadata: { title: "Arrived", createdAt: 1 }, moved: false, mail: [],
    }));
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
    const live = new Store(selection);
    expect(live.taskByThread(bot.id, "synced")?.title).toBe("Arrived");
    expect(db.prepare("SELECT * FROM pending_sync_tasks").all()).toHaveLength(1);
    write.mockRestore();
    live.renameTask(bot.id, "synced", "Renamed");
    expect(new Store(selection).taskByThread(bot.id, "synced")?.title).toBe("Renamed");
    expect(db.prepare("SELECT * FROM pending_sync_tasks").all()).toHaveLength(0);
  });

  function interruptedUnread() {
    const store = new Store(selection);
    const ada = store.createBot({ name: "Ada" }, { seedMessages: false });
    const old = store.createBot({ name: "Old" }, { seedMessages: false });
    store.patchBot(ada.id, { unread: true });
    const before = readFileSync(BOTS);
    const pending = readFileSync(BOTS + ".next");
    store.flushSaves();
    writeFileSync(BOTS, before);
    writeFileSync(BOTS + ".next", pending);
    return { ada, old };
  }

  it("keeps a rename and deletion saved by 1.0.357 after an interrupted unread mark", () => {
    const { ada, old } = interruptedUnread();
    const saved = savedBots().filter((bot: { id: string }) => bot.id !== old.id);
    saved.find((bot: { id: string }) => bot.id === ada.id).name = "Grace";
    writeFileSync(BOTS, JSON.stringify(saved, null, 2));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const back = new Store(selection);
    expect(back.bot(ada.id)?.name).toBe("Grace");
    expect(back.bot(old.id)).toBeNull();
    expect(savedBots()).toEqual(saved);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("restores an interrupted unread mark when the saved list has not changed", () => {
    const { ada } = interruptedUnread();
    expect(new Store(selection).bot(ada.id)?.unread).toBe(true);
  });

  it("sets aside an older unmarked list when another version has added a bot", () => {
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    const old = readFileSync(BOTS, "utf8");
    store.createBot({ name: "Made in 1.0.357" }, { seedMessages: false });
    const names = store.bots.map((bot) => bot.name);
    writeFileSync(BOTS + ".next", old);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(new Store(selection).bots.map((bot) => bot.name)).toEqual(names);
    expect(warn).toHaveBeenCalledOnce();
    const saved = fs.readdirSync(DATA_DIR).find((file) => file.startsWith("bots.json.bad-"));
    expect(readFileSync(join(DATA_DIR, saved!), "utf8")).toBe(old);
  });

  it.each(["bots", "groups"])("keeps a restored %s list with the same size and an older date", (kind) => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "First" }, { seedMessages: false });
    const group = store.createGroup("First", [bot.id]);
    const path = kind === "bots" ? BOTS : GROUPS;
    const changed = readFileSync(path, "utf8").replace("First", "Saved");
    if (kind === "bots") store.patchBot(bot.id, { unread: true });
    else store.patchGroup(group.id, { unread: true });
    const pending = readFileSync(path + ".next");
    writeFileSync(path, changed);
    fs.utimesSync(path, 1, 1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fresh = new Store(selection);
    expect(kind === "bots" ? fresh.bot(bot.id)?.name : fresh.group(group.id)?.name).toBe("Saved");
    expect(warn).toHaveBeenCalledOnce();
    const saved = fs.readdirSync(DATA_DIR).find((file) => file.startsWith(kind + ".json.bad-"));
    expect(readFileSync(join(DATA_DIR, saved!))).toEqual(pending);
    store.flushSaves();
  });

  it("recovers both lists when only the dates changed", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("Team", [bot.id]);
    store.patchBot(bot.id, { unread: true });
    store.patchGroup(group.id, { unread: true });
    fs.utimesSync(BOTS, 1, 1);
    fs.utimesSync(GROUPS, 1, 1);
    const fresh = new Store(selection);
    expect(fresh.bot(bot.id)?.unread).toBe(true);
    expect(fresh.group(group.id)?.unread).toBe(true);
    store.flushSaves();
  });

  it("leaves a restore made during the background flush in place", async () => {
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    const saved = readFileSync(BOTS, "utf8").replace("First", "Saved");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    atomic.stageList(BOTS, "[]");
    const flushing = atomic.flushList(BOTS);
    writeFileSync(BOTS, saved);
    await flushing;
    expect(readFileSync(BOTS, "utf8")).toBe(saved);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each(["bots", "groups"])("keeps the last good %s when the pending bytes still parse as an array", (kind) => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "First" }, { seedMessages: false });
    const group = store.createGroup("Team", [bot.id]);
    const path = kind === "bots" ? BOTS : GROUPS;
    if (kind === "bots") store.patchBot(bot.id, { unread: true });
    else store.patchGroup(group.id, { unread: true });
    const pending = readFileSync(path + ".next", "utf8");
    const damaged = kind === "bots" ? pending.replace('"id"', '"xd"') : pending.slice(0, pending.indexOf("\n") + 1) + "[null]";
    writeFileSync(path + ".next", damaged);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fresh = new Store(selection);
      expect(fresh.bot(bot.id)?.name).toBe("First");
      expect(fresh.group(group.id)?.name).toBe("Team");
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      store.flushSaves();
    }
  });

  it.each(["bot", "group", "synced"])("records a deleted %s chat before the notice without waiting for the disk flush", async (kind) => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("Team", [bot.id]);
    const chat = kind === "group" ? store.createGroupTask(group.id) : store.createTask(bot.id);
    const thread = chat!.threadId;
    const file = kind === "group" ? GROUPS : BOTS;
    const flush = vi.spyOn(atomic, "flushList");
    const sync = vi.spyOn(fs, "fsyncSync");
    syncBuiltinESMExports();
    let visible = "";
    store.onChange((change) => {
      if (change.type === (kind === "group" ? "group" : "bot")) visible = readFileSync(file, "utf8");
    });
    if (kind === "group") store.deleteGroupTask(group.id, thread);
    else if (kind === "synced") store.removeSyncedTask(bot.id, thread);
    else store.deleteTask(bot.id, thread);
    try {
      expect(sync).not.toHaveBeenCalled();
      expect(visible).toContain(kind === "group" ? group.id : bot.id);
      expect(visible).not.toContain(thread);
      const restarted = new Store(selection);
      expect(restarted.taskByThread(bot.id, thread)).toBeUndefined();
      expect(restarted.groupTaskByThread(group.id, thread)).toBeUndefined();
      expect(readFileSync(file, "utf8")).not.toContain(thread);
    } finally {
      store.flushSaves();
      await Promise.all(flush.mock.results.map((result) => result.value));
    }
  });

  /** Another program keeps the list from being replaced. */
  function whileKept(file: string, run: () => void) {
    const rename = fs.renameSync;
    const held = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file) throw new Error("held");
      rename(from, to);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    syncBuiltinESMExports();
    try {
      run();
    } finally {
      held.mockRestore();
      syncBuiltinESMExports();
    }
  }

  it.each(["bot", "group", "synced", "synced group"])("deletes a %s chat with its lines while its list cannot be replaced", (kind) => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("Team", [bot.id]);
    const inGroup = kind.endsWith("group");
    const { threadId } = (inGroup ? store.createGroupTask(group.id) : store.createTask(bot.id))!;
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Private" });
    const file = inGroup ? GROUPS : BOTS;
    const shown = vi.fn();
    store.onChange((change) => shown(change.type));
    whileKept(file, () => {
      if (kind === "synced group") store.deleteGroupTask(group.id, threadId, true);
      else if (inGroup) store.deleteGroupTask(group.id, threadId);
      else if (kind === "bot") store.deleteTask(bot.id, threadId);
      else store.applySyncChanges(bot.id, threadId, [{ cursor: 1, kind: "delete", rowId: "", value: { deletedAt: 1 }, conflict: false }]);
    });
    expect(shown).toHaveBeenCalledWith(inGroup ? "group" : "bot");
    expect(store.loaded(threadId)).toBe(false);
    if (kind !== "synced group") expect(lastMessageAt(threadId)).toBeNull();
    const restarted = new Store(selection);
    expect(restarted.taskByThread(bot.id, threadId) ?? restarted.groupTaskByThread(group.id, threadId)).toBeUndefined();
    if (inGroup) store.patchGroup(group.id, { pinned: true });
    else store.patchBot(bot.id, { pinned: true });
    expect(fs.existsSync(file + ".next")).toBe(false);
    expect(readFileSync(file, "utf8")).not.toContain(threadId);
    expect(new Store(selection)[inGroup ? "groups" : "bots"][0]?.pinned).toBe(true);
  });

  it.each([true, false])("shows a page from another PC and keeps it while the bot list cannot be replaced (coalesced %s)", (coalesceSaves) => {
    const store = new Store(selection, { coalesceSaves });
    const bot = store.createBot({}, { seedMessages: false });
    const own = bot.threadId;
    const first = store.appendMessage(own, { role: "user", kind: "text", text: "Typed here" });
    store.setResumeCursor(bot.id, "claude", "session-1", own);
    store.flushSaves();
    const shown = vi.fn();
    store.onChange((change) => { if (change.type === "message") shown(change.message.text); });
    const line = (id: string, parentId: string | null, text: string) => ({ cursor: 1, kind: "row" as const, rowId: id, value: { id, parentId, role: "user", kind: "text", text, at: 1 }, conflict: false });
    const head = (value: string) => ({ cursor: 1, kind: "head" as const, rowId: "", value, conflict: false });
    whileKept(BOTS, () => {
      store.applySyncChanges(bot.id, "other", [{ cursor: 1, kind: "metadata", rowId: "", value: { title: "Trip", createdAt: 1 }, conflict: false }, line("o1", null, "New chat"), head("o1")]);
      store.applySyncChanges(bot.id, own, [line("o2", first.id, "Typed there"), head("o2")], true);
    });
    expect(shown.mock.calls.flat()).toEqual(["New chat", "Typed there"]);
    const check = (at: Store) => {
      expect(at.taskByThread(bot.id, "other")?.title).toBe("Trip");
      expect(at.taskByThread(bot.id, own)?.resumeCursors).toEqual({});
      expect(at.activePath(own).at(-1)?.text).toBe("Typed there");
    };
    check(store);
    check(new Store(selection));
    store.patchBot(bot.id, { pinned: true });
    check(new Store(selection));
    expect(savedBots()[0]).toMatchObject({ pinned: true, tasks: expect.arrayContaining([expect.objectContaining({ threadId: "other", title: "Trip" })]) });
    expect(messageDatabase().prepare("SELECT * FROM pending_sync_tasks").all()).toHaveLength(0);
  });

  it.each(["delete", "read"])("retires a recovered chat update after the next %s", async (action) => {
    const bot = new Store(selection).createBot({}, { seedMessages: false });
    const db = messageDatabase();
    db.prepare("INSERT INTO pending_sync_tasks(bot, thread, update_json) VALUES (?, ?, ?)").run(bot.id, "synced", JSON.stringify({
      metadata: { title: "Arrived", createdAt: 1 }, moved: false, mail: [],
    }));
    const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("held"); });
    const live = new Store(selection, { coalesceSaves: true });
    write.mockRestore();
    const flush = vi.spyOn(atomic, "flushList");
    if (action === "delete") expect(live.deleteTask(bot.id, "synced")).toBeTruthy();
    else {
      live.patchBot(bot.id, { unread: true });
      await tick();
    }
    await Promise.all(flush.mock.results.map((result) => result.value));
    expect(db.prepare("SELECT * FROM pending_sync_tasks").all()).toHaveLength(0);
    const fresh = new Store(selection);
    expect(fresh.taskByThread(bot.id, "synced")?.title).toBe(action === "delete" ? undefined : "Arrived");
  });

  it("keeps a list another program saved while a newer edit overtook the flush", async () => {
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    const before = readFileSync(BOTS, "utf8");
    atomic.stageList(BOTS, before.replace("First", "Older"));
    const flushing = atomic.flushList(BOTS);
    atomic.stageList(BOTS, before.replace("First", "Newer"));
    writeFileSync(BOTS, before.replace("First", "Saved"));
    await flushing;
    atomic.stageList(BOTS, before.replace("First", "Third"));
    atomic.commitList(BOTS);
    expect(new Store(selection).bots[0]?.name).toBe("Saved");
  });

  it("keeps the same predecessor throughout a run of unread changes", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "First" }, { seedMessages: false });
    store.patchBot(bot.id, { unread: true });
    writeFileSync(BOTS, readFileSync(BOTS, "utf8").replace("First", "Saved"));
    store.patchBot(bot.id, { unread: false });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fresh = new Store(selection);
    store.flushSaves();
    expect(fresh.bot(bot.id)?.name).toBe("Saved");
    expect(warn).toHaveBeenCalledOnce();
  });

  it("never publishes over a different pending file during a flush", async () => {
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    const before = readFileSync(BOTS, "utf8");
    atomic.stageList(BOTS, before.replace("First", "Saved"));
    const newer = readFileSync(BOTS + ".next");
    atomic.stageList(BOTS, before.replace("First", "Older"));
    const flushing = atomic.flushList(BOTS);
    writeFileSync(BOTS + ".next", newer);
    await flushing;
    expect(new Store(selection).bots[0]?.name).toBe("Saved");
  });

  it.each(["list", "pending"])("preserves a replaced %s during a shutdown flush", (kind) => {
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    const before = readFileSync(BOTS, "utf8");
    const saved = before.replace("First", "Saved");
    atomic.stageList(BOTS, saved);
    const newer = readFileSync(BOTS + ".next");
    atomic.stageList(BOTS, before.replace("First", "Older"));
    const sync = fs.fsyncSync;
    const changed = vi.spyOn(fs, "fsyncSync").mockImplementationOnce((fd) => {
      sync(fd);
      if (kind === "list") writeFileSync(BOTS, saved);
      else writeFileSync(BOTS + ".next", newer);
    });
    syncBuiltinESMExports();
    try {
      atomic.commitList(BOTS);
    } finally {
      changed.mockRestore();
      syncBuiltinESMExports();
    }
    expect(new Store(selection).bots[0]?.name).toBe("Saved");
  });

  it.each([BOTS, GROUPS])("keeps the next edit to %s after cleanup fails", (path) => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot({ name: "First" }, { seedMessages: false });
    const group = store.createGroup("First", [bot.id]);
    const edit = (patch: { unread?: boolean; name?: string }) => {
      if (path === BOTS) store.patchBot(bot.id, patch);
      else store.patchGroup(group.id, patch);
      store.flushSaves();
    };
    const unlink = fs.unlinkSync;
    const held = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (file === path + ".next") throw Object.assign(new Error("busy"), { code: "EBUSY" });
      unlink(file);
    });
    syncBuiltinESMExports();
    try {
      edit({ unread: true });
      expect(held).toHaveBeenCalledWith(path + ".next");
    } finally {
      held.mockRestore();
      syncBuiltinESMExports();
    }
    edit({ name: "Second" });
    const reopened = new Store(selection);
    expect(path === BOTS ? reopened.bot(bot.id)?.name : reopened.group(group.id)?.name).toBe("Second");
  });

  it("keeps the predecessor after a failed flush", async () => {
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    const before = readFileSync(BOTS, "utf8");
    atomic.stageList(BOTS, before.replace("First", "Other"));
    const failed = vi.spyOn(fs, "fsync").mockImplementationOnce((_fd, done) => done(new Error("disk full")));
    syncBuiltinESMExports();
    try {
      await expect(atomic.flushList(BOTS)).rejects.toThrow("disk full");
    } finally {
      failed.mockRestore();
      syncBuiltinESMExports();
    }
    writeFileSync(BOTS, before.replace("First", "Saved"));
    atomic.stageList(BOTS, before);
    expect(new Store(selection).bots[0]?.name).toBe("Saved");
  });

  it("protects a restore while Windows holds the list open", () => {
    const store = new Store(selection);
    store.createBot({ name: "First" }, { seedMessages: false });
    const before = readFileSync(BOTS, "utf8");
    atomic.stageList(BOTS, before.replace("First", "Other"));
    const held = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      writeFileSync(BOTS, before.replace("First", "Saved"));
      throw Object.assign(new Error("busy"), { code: "EPERM" });
    });
    syncBuiltinESMExports();
    try {
      atomic.commitList(BOTS);
    } finally {
      held.mockRestore();
      syncBuiltinESMExports();
    }
    expect(new Store(selection).bots[0]?.name).toBe("Saved");
  });

  it("sends a turn's last frame before its bookkeeping is saved", async () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot();
    store.setActivity(bot.id, "working", bot.threadId);
    store.setResumeCursor(bot.id, "claude", "session-1", bot.threadId);
    await tick();
    const stream = await openStream();
    const write = atomic.stageList;
    const saved: number[] = [];
    let botsSaved!: () => void;
    const savedOnce = new Promise<void>((resolve) => { botsSaved = resolve; });
    vi.spyOn(atomic, "stageList").mockImplementation((path, data, commit) => {
      block(SLOW_MS);
      write(path, data, commit);
      if (path !== BOTS) return;
      saved.push(Date.now());
      botsSaved();
    });
    try {
      const arrived = stream.arrival();
      stream.res.write("data: turn.completed\n\n");
      settle(store, bot.id, bot.threadId);
      // The frame can land before the deferred save has even started
      const [frame] = await Promise.all([arrived, savedOnce]);
      expect(frame.text).toContain("turn.completed");
      expect(frame.at).toBeLessThan(saved[0]!);
      expect(saved).toHaveLength(1);
    } finally {
      await stream.close();
    }
  });

  it("puts a held frame on the wire before the caller's next line", async () => {
    const stream = await openStream();
    try {
      const arrived = stream.arrival();
      stream.res.write("data: turn.completed\n\n");
      sendNow(stream.res);
      block(SLOW_MS);
      const unblocked = Date.now();
      expect((await arrived).at).toBeLessThan(unblocked);
    } finally {
      await stream.close();
    }
  });

  it("writes bots.json once for a tick of bookkeeping", async () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot();
    const write = vi.spyOn(atomic, "writeFileAtomic");
    const stage = vi.spyOn(atomic, "stageList");
    const flush = vi.spyOn(atomic, "flushList");
    turn(store, bot.id, bot.threadId);
    expect(write).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    await tick();
    expect(stage).toHaveBeenCalledExactlyOnceWith(BOTS, JSON.stringify(store.bots, null, 2), false);
    expect(flush).toHaveBeenCalledExactlyOnceWith(BOTS);
    await flush.mock.results[0]!.value;
    expect(readFileSync(BOTS, "utf8")).toBe(JSON.stringify(store.bots, null, 2));
    store.flushSaves();
    expect(stage).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it("writes the same bots.json after a flush as saving every change at once", () => {
    const bot = new Store(selection).createBot();
    const before = readFileSync(BOTS, "utf8");
    turn(new Store(selection), bot.id, bot.threadId);
    const atOnce = readFileSync(BOTS, "utf8");
    expect(atOnce).not.toBe(before);

    writeFileSync(BOTS, before);
    const store = new Store(selection, { coalesceSaves: true });
    turn(store, bot.id, bot.threadId);
    expect(readFileSync(BOTS, "utf8")).toBe(before);
    store.flushSaves();
    expect(readFileSync(BOTS, "utf8")).toBe(atOnce);
  });

  it("flushes bot and group changes off the server thread without publishing an older save", async () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot({ name: "First" });
    const group = store.createGroup("Team", [bot.id]);
    const sync = fs.fsync;
    const releases: Array<() => Promise<void>> = [];
    const direct = vi.spyOn(fs, "fsyncSync");
    const writes = vi.spyOn(atomic, "flushList");
    const pending = vi.spyOn(fs, "fsync").mockImplementation((fd, done) => {
      releases.push(() => new Promise<void>((resolve) => sync(fd, (error) => {
        done(error);
        resolve();
      })));
    });
    syncBuiltinESMExports();
    try {
      store.setActivity(bot.id, "working", bot.threadId);
      store.patchGroup(group.id, { unread: true });
      await tick();
      expect(direct).not.toHaveBeenCalled();
      expect(releases).toHaveLength(2);
      store.setActivity(bot.id, "idle");
      store.patchGroup(group.id, { unread: false });
      await tick();
      expect(direct).not.toHaveBeenCalled();
      expect(releases).toHaveLength(4);
      await Promise.all(releases.splice(2).map((finish) => finish()));
      await Promise.all(writes.mock.results.slice(2).map((call) => call.value));
      expect(savedBots()[0].activity).toBe("idle");
      store.patchBot(bot.id, { name: "Ada" });
      await Promise.all(releases.splice(0).map((finish) => finish()));
      await Promise.all(writes.mock.results.slice(0, 2).map((call) => call.value));
      const fresh = new Store(selection);
      expect(fresh.bot(bot.id)?.name).toBe("Ada");
      expect(fresh.group(group.id)?.unread).toBe(false);
    } finally {
      await Promise.all(releases.map((finish) => finish()));
      pending.mockRestore();
      direct.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("carries what a tick owes in a save made at once", async () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot();
    const write = vi.spyOn(atomic, "writeFileAtomic");
    store.setActivity(bot.id, "working", bot.threadId);
    store.patchBot(bot.id, { name: "Ada" });
    expect(savedBots()[0]).toMatchObject({ name: "Ada", activity: "working" });
    await tick();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("keeps a newer rename after a missing file check during the shared flush", async () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot({ name: "First" });
    const group = store.createGroup("Team", [bot.id]);
    const flush = vi.spyOn(atomic, "flushList");
    const stat = fs.lstatSync;
    const missing = vi.spyOn(fs, "lstatSync").mockImplementation((path, options) => {
      if (String(path).endsWith(".json.next")) return undefined;
      return stat(path, options);
    });
    syncBuiltinESMExports();
    try {
      store.patchBot(bot.id, { unread: true });
      store.patchGroup(group.id, { unread: true });
      await tick();
      expect(flush).toHaveBeenCalledTimes(2);
      await Promise.all(flush.mock.results.map((call) => call.value));
    } finally {
      missing.mockRestore();
      syncBuiltinESMExports();
    }
    store.patchBot(bot.id, { name: "Ada" });
    store.patchGroup(group.id, { name: "New" });
    const fresh = new Store(selection);
    expect([fresh.bot(bot.id)?.name, fresh.group(group.id)?.name]).toEqual(["Ada", "New"]);
  });

  it("keeps a save that failed for the flush", async () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(atomic, "stageList").mockImplementationOnce(() => { throw new Error("disk full"); });
    store.setActivity(bot.id, "working", bot.threadId);
    await tick();
    expect(error).toHaveBeenCalledTimes(1);
    expect(savedBots()[0].activity).toBeUndefined();
    store.flushSaves();
    expect(savedBots()[0].activity).toBe("working");
  });

  it("finishes a failed background flush on shutdown", async () => {
    const store = new Store(selection, { coalesceSaves: true });
    const bot = store.createBot();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = vi.spyOn(fs, "fsync").mockImplementationOnce((_fd, done) => done(new Error("disk full")));
    syncBuiltinESMExports();
    try {
      store.setActivity(bot.id, "working", bot.threadId);
      await tick();
      expect(error).toHaveBeenCalledTimes(1);
      expect(savedBots()[0].activity).toBeUndefined();
      store.flushSaves();
      expect(savedBots()[0].activity).toBe("working");
    } finally {
      failed.mockRestore();
      syncBuiltinESMExports();
    }
  });
});
