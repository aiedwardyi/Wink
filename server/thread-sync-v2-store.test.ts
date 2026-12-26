import { cpSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { setSafeTimers } from "vitest/internal/browser";
import type { BotRecord, Message, TaskRecord } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { ThreadSyncV2 } from "./thread-sync-v2.ts";
import { writeDeviceRecord } from "./device-sync.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";
import type { Snapshot } from "./testing/thread-sync-v2-pc.ts";
import { bootRowsNow, testBootReads } from "./testing/boot-rows.ts";
import { CONFLICT_NOTICE_V2, isConflictNotice, temp, pc, LOW, MID, HIGH, isolated, share, heads, tip, path, behind, RAN, ranHere, exchange, shown } from "./testing/thread-sync-v2-store-pcs.ts";

describe("store delta sync", { timeout: 60_000 }, () => {
  it("shows a message a bot left from a group once on the owner's other PC", async () => {
    const { Store } = await import("./store.ts");
    const { createOwnerPosts } = await import("./owner-post.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const target = { botId: bot.id, botSyncId: "bot" };
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "a", folder: () => folder, enabled: () => true,
      target: id => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
      running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    try {
      const { threadId } = bot;
      store.appendMessage(threadId, { role: "user", kind: "text", text: "hi" });
      createOwnerPosts({ store, sideThreads: () => new Set(), writing: () => false }).post({ botId: bot.id, group: { id: "g1", name: "Crew" }, text: "It is live." });
      await sync.flush(threadId);
      const b = pc(folder, "b");
      await b.call("poll");
      await b.call("open", { threadId });
      await b.call("poll");
      await b.call("poll");
      const shown = (await b.call<Snapshot>("snapshot", { threadId })).rows.filter((row) => row.kind === "text").map((row) => row.text);
      expect(shown).toEqual(["hi", "Crew: It is live."]);
      await sync.poll();
      expect(store.messagesFor(threadId).filter((row) => row.text?.includes("It is live."))).toHaveLength(2);
    } finally {
      await sync.close();
    }
  });

  it("keeps a message a bot left from a group while the owner's other PC was writing a reply", async () => {
    const { Store } = await import("./store.ts");
    const { createOwnerPosts } = await import("./owner-post.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const target = { botId: bot.id, botSyncId: "bot" };
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "a", folder: () => folder, enabled: () => true,
      target: id => store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
      running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    try {
      const { threadId } = bot;
      store.appendMessage(threadId, { role: "user", kind: "text", text: "hi" });
      await sync.flush(threadId);
      const b = pc(folder, "b");
      await b.call("poll");
      await b.call("open", { threadId });
      await b.call("pull", { threadId });
      await b.call("live", { value: true });
      await b.call("append", { threadId, text: "question" });
      createOwnerPosts({ store, sideThreads: () => new Set(), writing: () => false }).post({ botId: bot.id, group: { id: "g1", name: "Crew" }, text: "It is live." });
      await sync.flush(threadId);
      await b.call("append", { threadId, role: "bot", text: "answer" });
      await b.call("live", { value: false });
      await b.call("settle", { threadId });
      for (let round = 0; round < 2; round++) {
        await b.call("flush", { threadId });
        await sync.pull(threadId);
        await sync.flush(threadId);
        await b.call("pull", { threadId });
      }
      const snapshot = await b.call<Snapshot>("snapshot", { threadId });
      const there = path(snapshot).map((id) => snapshot.rows.find((row) => row.id === id)!);
      for (const rows of [store.activePath(threadId), there]) {
        expect(rows.filter((row) => row.kind === "text").map((row) => row.text).sort()).toEqual(["Crew: It is live.", "answer", "hi", "question"]);
      }
    } finally {
      await sync.close();
    }
  });

  it("receives a reply to a webhook chat and all six chats started after it", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const folder = temp();
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const target = { botId: bot.id, botSyncId: "bot" };
    const runs = new Set<string>();
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "a", folder: () => folder, enabled: () => true,
      target: id => !runs.has(id) && store.taskByThread(bot.id, id) ? target : null, bots: () => [target],
      running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    try {
      const { threadId } = store.createTask(bot.id, "Webhook", true)!;
      runs.add(threadId);
      store.appendMessage(threadId, { role: "bot", kind: "text", text: "Run complete" });
      await sync.flush(threadId);
      const b = pc(folder, "b");
      await b.call("poll");
      const copy = await b.call<Snapshot>("snapshot", { threadId });
      expect(copy.tasks).toContainEqual(expect.objectContaining({ threadId, title: "Webhook" }));
      expect(copy.rows).toEqual([]);
      await b.call("open", { threadId });
      await b.call("append", { threadId, text: "Follow up" });
      await b.call("flush", { threadId });
      const chats = ["-first", "new-2", "new-3", "new-4", "new-5", "new-6"];
      for (const id of chats) {
        await b.call("seed", { threadId: id });
        await b.call("append", { threadId: id, text: id });
        await b.call("flush", { threadId: id });
      }
      await expect.soft(sync.poll()).resolves.toBeUndefined();
      expect.soft(chats.flatMap(id => store.messagesFor(id).map(row => row.text))).toEqual(chats);
      expect(store.messagesFor(threadId).map(row => row.text)).toEqual(["Run complete", "Follow up"]);
      await sync.poll();
      expect(store.messagesFor(threadId)).toHaveLength(2);
    } finally { await sync.close(); }
  });

  it.each(["in the folder", "live", "after the run left the list"])("keeps a routine's chat when another PC deletes the empty copy of it (%s)", async (how) => {
    const folder = temp();
    const a = await ranHere(folder);
    try {
      const { threadId } = a;
      const b = pc(folder, "b");
      await b.call("poll");
      const listed = async () => (await b.snapshot()).tasks.some((task) => task.threadId === threadId);
      expect(await listed()).toBe(true);
      await b.call("delete", { threadId });
      if (how === "after the run left the list") a.runs.clear();
      if (how === "live") await a.ingest(await b.call<LivePacketBatch>("packets", { threadId }));
      await b.call("flush", { threadId });
      for (const step of ["arrived", "again", "restarted"]) {
        if (step === "restarted") await a.restart();
        await a.poll();
        expect(a.has(), step).toBe(true);
        expect(a.rows(), step).toEqual(RAN);
        expect(a.shown(), step).toEqual(RAN);
      }
      await b.call("poll");
      expect(await listed()).toBe(false);
    } finally { await a.close(); }
  });

  it.each([1, 2])("keeps a routine's own lines shown when %i other PCs type into the empty copy of it", async (count) => {
    const folder = temp();
    const a = await ranHere(folder);
    try {
      const { threadId } = a;
      const others = Array.from({ length: count }, (_, i) => pc(folder, `other${i}`));
      for (const other of others) await other.call("poll");
      const typed = others.map((_, i) => `Typed on ${i}`);
      for (const [i, other] of others.entries()) await other.call("append", { threadId, text: typed[i] });
      for (const other of others) await other.call("flush", { threadId });
      for (const step of ["arrived", "again", "restarted"]) {
        if (step === "restarted") await a.restart();
        await a.poll();
        expect(a.shown(), step).toEqual(RAN);
        expect(a.rows().sort(), step).toEqual([...RAN, ...typed].sort());
      }
      for (const other of others) {
        await other.call("poll");
        expect((await other.call<Snapshot>("snapshot", { threadId })).rows.map((row) => row.text)).toEqual(expect.arrayContaining(typed));
      }
      await others[0].call("delete", { threadId });
      await others[0].call("flush", { threadId });
      await a.poll();
      expect(a.shown()).toEqual(RAN);
    } finally { await a.close(); }
  });

  it.each(["reply", "repeat"])("keeps a question open when its only %s is on a discarded branch", async kind => {
    const folder = temp();
    const a = pc(folder, "a");
    const card: Message["card"] = { title: "Choose", subtitle: "Deploy?", options: ["Yes", "No"], askUser: true, staysOpen: true };
    const ask = await a.call<Message>("append", { role: "bot", patch: { kind: "options", card } });
    const line = await a.call<Message>("append", { text: kind === "reply" ? "Yes" : "Later" });
    if (kind === "repeat") await a.call("append", { role: "bot", patch: { kind: "options", card } });
    await a.call("branch", { id: line.id, text: "Wait" });
    await a.call("batch", { count: 65 });
    await a.call("patch", { id: ask.id, patch: { card: { ...card, title: "Choose one" } } });
    await a.call("flush");
    const client = "../src/lib/open-question.ts";
    const { askUserStatus }: { askUserStatus(rows: Message[], ask: Message, leaf: string | null): { state: string } } = await import(client);
    const status = ({ rows, leaf }: Snapshot) => askUserStatus(rows, rows.find(row => row.id === ask.id)!, leaf).state;
    const original = await a.snapshot();
    expect(status(original)).toBe("waiting");
    const b = pc(folder, "b");
    await b.call("pull");
    const first = await b.snapshot();
    expect.soft(status(first)).toBe("waiting");
    for (const event of first.events) {
      if ("message" in event && event.message.id === ask.id) {
        expect.soft(event.message.card).not.toHaveProperty("answered");
        expect.soft(event.message.card).not.toHaveProperty("dismissed");
      }
    }
    await b.call("restart");
    const reopened = await b.snapshot();
    expect(status(reopened)).toBe("waiting");
    expect(reopened.disk).toEqual(original.disk);
  });

  it.each(["existing", "new", "still running"])("shows a line received during a turn after restart without a folder copy (%s)", async kind => {
    const a = pc(temp(), "a");
    const b = pc(temp(), "b");
    const threadId = kind === "new" ? (await a.call<TaskRecord>("create")).threadId : "thread";
    const line = await a.call<Message>("append", { threadId, text: "Across the desk" });
    const batch = await a.call<LivePacketBatch>("packets", { threadId });
    await b.call("live", { value: true });
    expect(await b.call("ingest", { batch })).toMatchObject({ staged: batch.packets.length, deferred: true });
    await b.call("live", { value: kind === "still running" });
    await b.call("restart");
    await b.call("poll");
    if (kind === "still running") {
      expect((await b.snapshot()).rows).toEqual([]);
      await b.call("live", { value: false });
      await b.call("settle");
    }
    const shown = await b.call<Snapshot>("snapshot", { threadId });
    expect(shown.rows.map(row => row.id)).toEqual([line.id]);
    expect(shown.pending).toBe(0);
  });

  it("does not turn an empty pull into a chat at restart and still imports it when it arrives", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const folder = temp();
    const target = { botId: bot.id, botSyncId: "bot" };
    const boot = () => createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => target, bots: () => [target], running: () => false, project: message => message, imported: () => {}, maintenance: () => {},
    })!;
    const first = boot();
    try {
      await first.pull("thread");
      expect(store.taskByThread(bot.id, "thread")).toBeUndefined();
    } finally { await first.close(); }
    const again = boot();
    try {
      expect(store.taskByThread(bot.id, "thread")).toBeUndefined();
      const remote = pc(folder, "peer");
      await remote.call("append", { text: "arrived" });
      await remote.call("flush");
      await again.pull("thread");
      expect(store.taskByThread(bot.id, "thread")).toBeDefined();
      expect(store.messagesFor("thread").map(row => row.text)).toContain("arrived");
    } finally { await again.close(); }
  });

  it("reads boot state through an index, never a scan of every message", async () => {
    const { Store } = await import("./store.ts");
    const { messageDatabase } = await import("./message-db.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    const prepare = DatabaseSync.prototype.prepare;
    const prepared: string[] = [];
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      prepared.push(sql);
      return prepare.call(this, sql);
    });
    await createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => temp(), enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
    })!.close();
    vi.restoreAllMocks();
    const plans = prepared.filter((sql) => /^\s*SELECT/i.test(sql) && /\bmessages\b/.test(sql))
      .flatMap((sql) => messageDatabase().prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)));
    expect(plans.filter((detail) => /^SCAN (m|messages)$/.test(detail))).toEqual([]);
  });

  it("flushes without counting the chat's outbox", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    const folder = temp();
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
    })!;
    const prepare = DatabaseSync.prototype.prepare;
    const prepared: string[] = [];
    try {
      vi.useFakeTimers();
      // A reintroduced waitFor must use this clock to expose its deadline.
      setSafeTimers();
      const flush = ThreadSyncV2.prototype.flush;
      vi.spyOn(ThreadSyncV2.prototype, "flush").mockImplementationOnce(async function (this: ThreadSyncV2, ...args) {
        await vi.advanceTimersByTimeAsync(1_000);
        return flush.apply(this, args);
      });
      store.appendMessage("thread", { role: "user", kind: "text", text: "local" });
      vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
        prepared.push(sql);
        return prepare.call(this, sql);
      });
      expect(await sync.flush("thread")).toBe("written");
    } finally {
      vi.restoreAllMocks();
      try {
        await sync.close();
      } finally {
        vi.useRealTimers();
        setSafeTimers();
      }
    }
    expect(prepared.filter((sql) => /COUNT\(\*\)[\s\S]*sync_v2_packets/.test(sql))).toEqual([]);
  });

  it("flushes a task saved at boot as soon as its notice cleanup lands", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    const folder = temp();
    const options = {
      store, dataDir: DATA_DIR, deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message: Message) => message, imported: () => {}, maintenance: () => {},
    };
    const first = createThreadSyncV2Store({ ...options, bootReads: testBootReads(DATA_DIR) })!;
    store.appendMessage("thread", { role: "user", kind: "text", text: "local" });
    expect(await first.flush("thread")).toBe("written");
    await first.close();
    let release!: () => void;
    const rows = new Promise<void>((resolve) => { release = resolve; }).then(() => bootRowsNow([], DATA_DIR));
    const sync = createThreadSyncV2Store({ ...options, bootReads: () => rows })!;
    try {
      store.appendMessage("thread", { role: "user", kind: "text", text: "after restart" });
      const flushed = sync.flush("thread");
      release();
      expect(await flushed).toBe("written");
    } finally {
      await sync.close();
    }
  });

  it("drops a flush still waiting on boot cleanup when the store closes", async () => {
    const { Store } = await import("./store.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    const folder = temp();
    const options = {
      store, dataDir: DATA_DIR, deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message: Message) => message, imported: () => {}, maintenance: () => {},
    };
    const first = createThreadSyncV2Store({ ...options, bootReads: testBootReads(DATA_DIR) })!;
    store.appendMessage("thread", { role: "user", kind: "text", text: "local" });
    expect(await first.flush("thread")).toBe("written");
    await first.close();
    let release!: () => void;
    const rows = new Promise<void>((resolve) => { release = resolve; }).then(() => bootRowsNow([], DATA_DIR));
    const sync = createThreadSyncV2Store({ ...options, bootReads: () => rows })!;
    store.appendMessage("thread", { role: "user", kind: "text", text: "after restart" });
    const flushed = sync.flush("thread");
    const closed = sync.close();
    release();
    expect(await flushed).toBe("skipped");
    await closed;
  });

  it("does not note a pulled head after the folder switches while adoption awaits", async () => {
    const { Store } = await import("./store.ts");
    const { syncHold } = await import("./sync-hold.ts");
    const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
    const original = temp();
    const replacement = temp();
    const a = pc(original, "a");
    await a.call("append", { text: "remote" });
    await a.call("flush");
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.createBot({}, { seedMessages: false });
    store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
    let folder = original;
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
      target: () => ({ botId: bot.id, botSyncId: "bot" }), bots: () => [{ botId: bot.id, botSyncId: "bot" }],
      running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
    })!;
    const apply = store.applySyncChanges.bind(store);
    let scheduled = false;
    vi.spyOn(store, "applySyncChanges").mockImplementation((...args) => {
      apply(...args);
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => { folder = replacement; });
      }
    });
    const pulled = vi.spyOn(syncHold, "pulled");
    try {
      await sync.pull("thread");
      expect(scheduled).toBe(true);
      expect(folder).toBe(replacement);
      expect(pulled).not.toHaveBeenCalled();
    } finally {
      await sync.close();
      syncHold.reset();
      vi.restoreAllMocks();
    }
  });

  it("prefers main history after a stale PC sees a newer conflict branch first", async () => {
    const main = temp();
    const stale = temp();
    const row = (id: string, parentId: string | null, at: number): Message => ({ id, parentId, at, role: "user", kind: "text", text: id });
    const base = row("base", null, 1);
    const parked = row("parked", "base", 1000);
    const current = row("current", "base", 2);
    for (const folder of [main, stale]) {
      const dir = join(folder, "threads", "bot");
      mkdirSync(dir, { recursive: true });
      const file = { format: "orbit.thread-sync", version: 1, revision: 1, writerDeviceId: "old", updatedAt: 1,
        task: { threadId: "thread", title: "Chat", createdAt: 1 } };
      writeFileSync(join(dir, "thread.json"), JSON.stringify({ ...file, messages: folder === main ? [base, current] : [base], activeLeafId: folder === main ? current.id : base.id }));
      writeFileSync(join(dir, "thread.conflict-old.json"), JSON.stringify({ ...file, messages: [base, parked], activeLeafId: parked.id }));
    }
    const a = pc(main, "a", true, false, true);
    const b = pc(main, "b", true, false, true);
    const c = pc(stale, "c", true, false, true);
    for (const [peer, messages] of [[a, [base, current]], [b, [base, current]], [c, [base]]] as const) {
      await peer.call("seed", { rows: [...messages], leaf: messages.at(-1)!.id });
      await peer.call("poll");
      await peer.call("flush");
    }
    expect((await c.snapshot()).rows.some((message) => message.id === parked.id)).toBe(true);
    cpSync(join(main, "threads-v2"), join(stale, "threads-v2 (1)"), { recursive: true });
    for (const peer of [a, b, c]) {
      await peer.call("poll");
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(current.id);
      expect(snapshot.rows.map((message) => message.id).sort()).toEqual(["base", "current", "parked"]);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
      await peer.call("restart");
      await peer.call("poll");
      expect((await peer.snapshot()).leaf).toBe(current.id);
    }
  });

  it("removes a migration notice on restart and reconnects later messages", async () => {
    const a = pc(temp(), "a", true, true);
    await a.call("poll");
    const before = await a.snapshot();
    await a.call("migrationNotice");
    const child = await a.call<Message>("append", { text: "after migration" });
    expect((await a.snapshot()).rows.filter(isConflictNotice)).toHaveLength(1);
    await a.call("restart");
    const after = await a.snapshot();
    expect(after.rows.filter(isConflictNotice)).toHaveLength(0);
    expect(bootRowsNow([], a.dataDir).migration).toEqual([]);
    expect(after.rows.find((row) => row.id === child.id)?.parentId).toBe(before.leaf);
    expect(after.leaf).toBe(child.id);
    expect(after.disk).toEqual(after.rows);
    await a.call("restart");
    expect((await a.snapshot()).rows).toEqual(after.rows);
    await a.call("migrationNotice", { at: 0 });
    await a.call("restart");
    expect((await a.snapshot()).rows.some((message) => message.id === "migration-notice")).toBe(true);
  });

  it("retains an old notice when native edits really conflicted, even after resolution", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("patch", { id: row.id, patch: { text: "a" } });
    await b.call("patch", { id: row.id, patch: { text: "b" } });
    await a.call("flush");
    await b.call("pull");
    expect((await b.snapshot()).rows.some((message) => message.tool?.name === `error: ${CONFLICT_NOTICE_V2}`)).toBe(true);
    await b.call("migrationNotice");
    await b.call("patch", { id: row.id, patch: { text: "resolved" } });
    await b.call("restart");
    expect((await b.snapshot()).rows.some((message) => message.id === "migration-notice")).toBe(true);
  });

  it("removes a migration notice when only the branch heads forked", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    await a.call("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("append", { text: "a" });
    await b.call("append", { text: "b" });
    await a.call("flush");
    await b.call("pull");
    await b.call("migrationNotice");
    await b.call("restart");
    expect((await b.snapshot()).rows.some((message) => message.id === "migration-notice")).toBe(false);
  });

  it("heals two current PCs and a stale laptop after simultaneous migration into split roots", async () => {
    const folders = [temp(), temp(), temp()];
    const rows: Message[] = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, parentId: i ? `m${i - 1}` : null, at: i, role: "user", kind: "text", text: `row ${i}` }));
    for (const [i, folder] of folders.entries()) {
      const messages = i === 2 ? rows.slice(0, 30) : rows;
      const dir = join(folder, "threads", "bot");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "thread.json"), JSON.stringify({ format: "orbit.thread-sync", version: 1, revision: 1, writerDeviceId: "old", updatedAt: 1,
        task: { threadId: "thread", title: "Chat", createdAt: 1 }, messages, activeLeafId: messages.at(-1)!.id }));
    }
    const all = folders.map((folder, i) => pc(folder, `pc${i}`, true, false, true));
    for (const [i, peer] of all.entries()) {
      const messages = i === 2 ? rows.slice(0, 30) : rows;
      await peer.call("seed", { rows: messages, leaf: messages.at(-1)!.id });
    }
    for (const peer of all) { await peer.call("poll"); await peer.call("flush"); }
    for (const [i, folder] of folders.entries()) {
      for (const [j, source] of folders.entries()) {
        if (i !== j) cpSync(join(source, "threads-v2"), join(folder, `threads-v2 (${j + 1})`), { recursive: true });
      }
    }
    for (const peer of all) {
      await peer.call("poll");
      const after = await peer.snapshot();
      expect(after.rows.map((row) => row.id).sort()).toEqual(rows.map((row) => row.id).sort());
      expect(after.leaf).toBe("m299");
      expect(after.disk).toEqual(after.rows);
      await peer.call("poll");
      await peer.call("poll");
      expect((await peer.snapshot()).headChecks).toBe(after.headChecks);
      await peer.call("restart");
      await peer.call("poll");
      expect((await peer.snapshot()).leaf).toBe("m299");
    }
  });

  it("retries a failed scheduled publication without another local edit", async () => {
    const folder = temp();
    const blocked = join(folder, "threads-v2");
    writeFileSync(blocked, "unavailable");
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "retry me" });
    await delay(3_300);
    unlinkSync(blocked);
    await a.call("poll");
    await vi.waitFor(async () => {
      await b.call("pull");
      expect((await b.snapshot()).rows).toMatchObject([{ id: row.id, text: "retry me" }]);
    }, { timeout: 15_000, interval: 250 });
  });

  it("does not recount migrated history on idle polls", async () => {
    const a = pc(temp(), "a", true, true);
    await a.call("poll");
    await a.call("flush");
    const other = await a.call<TaskRecord>("create");
    await a.call("append", { threadId: other.threadId, text: "other task" });
    await a.call("flush", { threadId: other.threadId });
    await a.call("poll");
    const first = await a.snapshot();
    await a.call("poll");
    await a.call("poll");
    expect((await a.snapshot()).historyScans).toBe(first.historyScans);
  });

  it("polls the most recently opened thread first, once per poll", async () => {
    const a = pc(temp(), "a");
    await a.call("clock");
    for (const threadId of ["a-other", "z-open"]) {
      await a.call("seed", { threadId });
      await a.call("append", { threadId, text: threadId });
      await a.call("flush", { threadId });
    }
    await a.call("open", { threadId: "a-other" });
    await a.call("open", { threadId: "z-open" });
    await a.snapshot();
    for (let round = 0; round < 2; round++) {
      await a.call("poll");
      expect((await a.snapshot()).pulls).toEqual(["z-open", "a-other"]);
    }
  });

  it("checks the active path once per new conflict and keeps one notice", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("patch", { id: row.id, patch: { text: "a" } });
    await b.call("patch", { id: row.id, patch: { text: "b" } });
    await a.call("flush");
    await b.call("pull");
    const first = await b.snapshot();
    expect(first.noticeChecks).toBe(1);
    await b.call("poll");
    await b.call("poll");
    expect((await b.snapshot()).noticeChecks).toBe(first.noticeChecks);
    await a.call("patch", { id: row.id, patch: { text: "a again" } });
    await a.call("flush");
    await b.call("pull");
    const second = await b.snapshot();
    expect(second.noticeChecks).toBe(first.noticeChecks + 1);
    expect(second.rows.filter(isConflictNotice)).toHaveLength(1);
    await b.call("restart");
    await b.call("poll");
    expect((await b.snapshot()).noticeChecks).toBe(second.noticeChecks);
  });

  it("adds no notice for an old unsettled mail mark when another PC writes during a turn", async () => {
    const pcs = isolated(["8d000000-0000-4000-8000-000000000000", "ba000000-0000-4000-8000-000000000000", "bf000000-0000-4000-8000-000000000000", "ec000000-0000-4000-8000-000000000000"]);
    const [home, laptop, work, main] = pcs;
    let at = Date.now() - 3_600_000;
    const say = (on: typeof home, text: string, patch?: Partial<Message>) => on.peer.call<Message>("append", { role: "bot", text, at: at += 1_000, patch });
    const comm: NonNullable<Message["comm"]> = { groupId: "dm", withBotId: "wink", withName: "Wink", withColor: "white" };
    const mailComm: NonNullable<Message["comm"]> = { ...comm, peer: "reply", state: "done", mailKey: "mail" };
    const mail = await say(home, "mail", { kind: "activity", comm: mailComm });
    await home.peer.call("flush");
    share([laptop], [home]);
    await laptop.peer.call("pull");
    // Two PCs each mark the mail read, and nothing ever settles it.
    for (const on of [home, laptop]) {
      await on.peer.call("patch", { id: mail.id, patch: { comm: { ...mailComm, read: { state: "read", via: "fold", turnId: on.writer, upto: 4, part: 1, at: at += 1_000 } } } });
      await on.peer.call("flush");
    }
    share(pcs, [home, laptop]);
    for (const on of [home, work, main]) await on.peer.call("pull");
    await say(home, "next row");
    await home.peer.call("flush");
    share([work, main], [home]);
    for (const on of [work, main]) await on.peer.call("pull");
    const before = await main.peer.snapshot();
    expect(before.rows.filter(isConflictNotice)).toHaveLength(1);
    expect(before.rows.filter((row) => path(before).includes(row.id) && isConflictNotice(row))).toHaveLength(0);

    // The chat is used only here; what arrives waits for the turn to end.
    const stream = async () => {
      await main.peer.call("live", { value: false });
      await main.peer.call("flush");
      await main.peer.call("live", { value: true });
      share([home, work], [main]);
      for (const [on, other] of [[home, work], [work, home]]) {
        await on.peer.call("pull");
        await on.peer.call("flush");
        share([other], [on]);
      }
    };
    await main.peer.call("append", { text: "question", at: at += 1_000 });
    await say(main, "tool 1", { kind: "activity", tool: { name: "cmd 1", ok: true } });
    await stream();
    await say(home, "message from Wink", { kind: "activity", tool: { name: "Message from Wink" }, comm: { ...comm, peer: "from" } });
    await home.peer.call("flush");
    // Home moves this row under its own while the turn finishes it here.
    const racing = await say(main, "tool 2", { kind: "activity", tool: { name: "cmd 2" } });
    await stream();
    await main.peer.call("patch", { id: racing.id, patch: { tool: { name: "cmd 2", ok: true } } });
    await stream();
    await say(main, "final reply");
    await main.peer.call("live", { value: false });
    await main.peer.call("flush");
    share([main], [home, work]);
    await main.peer.call("pull");

    const after = await main.peer.snapshot();
    expect(after.memo).toBeGreaterThan(before.memo!);
    expect(path(after).map((id) => after.rows.find((row) => row.id === id)!).filter((row) => !isConflictNotice(row)).map((row) => row.text))
      .toEqual(["mail", "next row", "question", "tool 1", "message from Wink", "tool 2", "final reply"]);
    expect(after.rows.filter(isConflictNotice)).toHaveLength(1);
  });

  it("keeps a checked conflict's memo through migration cleanup and never rescans it on boot", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const row = await a.call<Message>("append", { text: "base" });
    await a.call("flush");
    await b.call("pull");
    await a.call("patch", { id: row.id, patch: { text: "a" } });
    await b.call("patch", { id: row.id, patch: { text: "b" } });
    await a.call("flush");
    await b.call("pull");
    const checked = await b.snapshot();
    expect(checked.memo).toBeGreaterThan(0);
    writeFileSync(join(b.dataDir, "thread-sync-v2-cutover.json"), JSON.stringify({ version: 2, cutoverAt: 1 }));
    for (const _ of [1, 2]) {
      await b.call("restart");
      await b.call("poll");
    }
    const booted = await b.snapshot();
    expect({ conflictScans: booted.conflictScans, memo: booted.memo }).toEqual({ conflictScans: checked.conflictScans, memo: checked.memo });
  });

  it("keeps v1 working until both fresh PCs update, then migrates once", async () => {
    const folder = temp();
    const now = Date.now();
    const record = (deviceId: string) => ({ deviceId, name: deviceId, host: `${deviceId}.example.com` });
    writeDeviceRecord(folder, { ...record("a"), chatSync: 2 }, now);
    writeDeviceRecord(folder, record("b"), now);
    writeDeviceRecord(folder, record("c"), now - 4 * 86400_000);
    const a = pc(folder, "a", true, true, true);
    const b = pc(folder, "b", true, true, true);
    const before = [(await a.snapshot()).rows[0].id, (await b.snapshot()).rows[0].id];
    await a.call("poll");
    await b.call("poll");
    expect((await a.snapshot()).hasSync).toBe(false);
    expect((await b.snapshot()).hasSync).toBe(false);
    const dir = join(folder, "threads", "bot");
    const frozen = readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf8")]);
    writeDeviceRecord(folder, { ...record("b"), chatSync: 2 }, now);
    await a.call("poll");
    await a.call("flush");
    await b.call("poll");
    await b.call("flush");
    await a.call("poll");
    writeDeviceRecord(folder, record("old"), now);
    await a.call("restart");
    await a.call("poll");
    for (const peer of [a, b]) {
      const state = await peer.snapshot();
      expect(state.hasSync).toBe(true);
      const ids = state.rows.filter((row) => row.kind === "text").map((row) => row.id);
      expect(ids.sort()).toEqual(before.sort());
    }
    expect(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf8")])).toEqual(frozen);
  });

  for (const [order, home, laptop] of [["higher", "8d89407d-0000-4000-8000-000000000000", "8d98ea7a-0000-4000-8000-000000000000"],
    ["lower", "8d98ea7a-0000-4000-8000-000000000000", "8d89407d-0000-4000-8000-000000000000"]]) {
    it(`keeps a stale PC's edit above the main conversation on every PC when its writer id sorts ${order}`, async () => {
      const folder = temp();
      const a = pc(folder, "a", true, false, false, home);
      const b = pc(folder, "b");
      const c = pc(folder, "c", true, false, false, laptop);
      const base = await a.call<Message>("append", { text: "base" });
      await a.call("flush");
      await c.call("pull");
      await a.call("batch", { count: 50 });
      await a.call("flush");
      const main = path(await a.snapshot()).slice(1);
      await c.call("branch", { id: base.id, text: "edited" });
      await c.call("batch", { count: 3 });
      const stale = (await c.snapshot()).rows.slice(1);
      await c.call("pull");
      await c.call("flush");
      for (const peer of [a, b]) await peer.call("pull");
      for (const peer of [a, b, c]) {
        const snapshot = await peer.snapshot();
        expect(path(snapshot)).toEqual([stale[0]!.id, ...main, ...stale.slice(1).map((row) => row.id)]);
        expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
        await peer.call("restart");
        await peer.call("poll");
        expect(path(await peer.snapshot())).toEqual(path(snapshot));
      }
      expect(await b.call("head", { id: base.id })).toBe(base.id);
    });
  }

  it("joins a stale PC's send and reply onto the main branch on every PC", async () => {
    const { a, c, main } = await behind();
    const typed = await c.call<Message>("append", { text: "typed while stale" });
    const reply = await c.call<Message>("append", { text: "reply", role: "bot" });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(reply.id);
      expect(snapshot.rows.find((message) => message.id === typed.id)?.parentId).toBe(main);
      expect(path(snapshot)).toHaveLength(snapshot.rows.length);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
      expect(heads(peer.dataDir).map((head) => head.value)).toEqual([reply.id]);
      await peer.call("restart");
      await peer.call("poll");
      expect(path(await peer.snapshot())).toEqual(path(snapshot));
    }
  });

  for (const scenario of ["duplicate interrupted turn", "duplicate completed turn", "distinct interrupted turn"]) {
    it(`R11 shows a ${scenario} once above the home final`, async () => {
      const folder = temp();
      const a = pc(folder, "home", true, false, false, LOW);
      const c = pc(folder, "laptop", true, false, false, HIGH);
      const base = await a.call<Message>("append", { text: "base" });
      await a.call("flush");
      await c.call("pull");
      const request = "Check the video KB, slides and comments";
      const sent = await c.call<Message>("append", { text: scenario.startsWith("duplicate") ? request : "Check another video" });
      await c.call("append", { role: "bot", text: "I'll check the video, slides and comments." });
      for (const ok of [false, false, true]) {
        await c.call("append", { role: "bot", patch: { kind: "activity", tool: { name: "Read", ok } } });
      }
      if (scenario === "duplicate completed turn") await c.call("append", { role: "bot", text: "Laptop final" });
      const laptop = path(await c.snapshot());
      await a.call("append", { text: request });
      for (let i = 0; i < 6; i++) await a.call("append", { role: "bot", patch: { kind: "activity", tool: { name: "Read", ok: true } } });
      const final = await a.call<Message>("append", { role: "bot", text: "Home final: checked the video, slides and comments." });
      await a.call("flush");
      await exchange(a, c);
      for (const peer of [a, c]) {
        const snapshot = await peer.snapshot();
        expect(tip(snapshot)).toBe(final.id);
        expect(path(snapshot).slice(0, laptop.length)).toEqual(laptop);
        expect(path(snapshot)).toHaveLength(snapshot.rows.length);
        expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(base.id);
        expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
        expect(heads(peer.dataDir).map((head) => head.value)).toEqual([final.id]);
        await peer.call("restart");
        await peer.call("poll");
        expect(tip(await peer.snapshot())).toBe(final.id);
      }
    });
  }

  it("R12 keeps resume state when another PC imports off-path rows", async () => {
    const { a, c } = await behind();
    const main = (await a.call<Message>("append", { role: "bot", text: "note", patch: { kind: "note" } })).id;
    await a.call("flush");
    await a.call("continuity");
    const before = (await a.snapshot()).tasks.find((task) => task.threadId === "thread")!;
    await c.call("branch", { id: (await c.snapshot()).rows[0].id, text: "edited" });
    await c.call("batch", { count: 3 });
    const stale = (await c.snapshot()).rows.slice(1);
    await exchange(a, c);
    const after = await a.snapshot();
    expect(after.leaf).toBe(main);
    expect(stale.every((row) => after.rows.some((message) => message.id === row.id))).toBe(true);
    expect(after.tasks.find((task) => task.threadId === "thread")).toEqual(before);
    expect((await a.call<BotRecord>("bot")).resumeCursors).toEqual({ test: "cursor" });
    await a.call("restart");
    expect((await a.snapshot()).tasks.find((task) => task.threadId === "thread")).toEqual(before);
  });

  it("R13 joins a short stale send that was not answered elsewhere", async () => {
    const { a, c, main } = await behind();
    const sent = await c.call<Message>("append", { text: "A new request typed while stale" });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(sent.id);
      expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(main);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
    }
  });

  it("joins completed Claude narration, tools and final without changing output", async () => {
    const { a, c, main } = await behind();
    const sent = await c.call<Message>("append", { text: "A distinct request" });
    const narration = await c.call<Message>("append", { role: "bot", text: "Checking the file", patch: { summarized: true } });
    const tool = await c.call<Message>("append", { role: "bot", patch: { kind: "activity", tool: { name: "Read", ok: true } } });
    const final = await c.call<Message>("append", { role: "bot", text: "Claude final: the file is correct." });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(final.id);
      expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(main);
      expect(snapshot.rows.filter((row) => [narration.id, tool.id, final.id].includes(row.id))).toEqual([narration, tool, final]);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
    }
  });

  for (const change of ["metadata", "equal head", "equal row", "off-path edit", "active ancestor edit", "active ancestor reparent", "head switch"]) {
    it(`keeps resume state only while the active path stays unchanged (${change})`, async () => {
      const folder = temp();
      const a = pc(folder, "a");
      const b = pc(folder, "b");
      const base = await a.call<Message>("append", { text: "base" });
      const ancestor = await a.call<Message>("append", { text: "active request" });
      const final = await a.call<Message>("append", { role: "bot", text: "active final" });
      await a.call("flush");
      await b.call("pull");
      const side: Message = { id: "side", parentId: base.id, at: Date.now(), role: "user", kind: "text", text: "off path" };
      await b.call("import", { rows: [side] });
      await b.call("continuity");
      const before = (await b.snapshot()).tasks.find((task) => task.threadId === "thread")!;
      if (change === "metadata") {
        await a.call("rename", { title: "Renamed" });
        await a.call("flush");
        await b.call("pull");
      } else if (change === "equal head") await b.call("import", { leaf: final.id });
      else if (change === "equal row") await b.call("import", { rows: [ancestor] });
      else if (change === "off-path edit") await b.call("import", { rows: [{ ...side, text: "edited off path" }], leaf: final.id });
      else if (change === "active ancestor edit") await b.call("import", { rows: [{ ...ancestor, text: "changed context" }] });
      else if (change === "active ancestor reparent") await b.call("import", { rows: [{ ...ancestor, parentId: side.id }] });
      else await b.call("import", { leaf: side.id });
      const after = (await b.snapshot()).tasks.find((task) => task.threadId === "thread")!;
      if (change.startsWith("active ancestor") || change === "head switch") {
        expect(after.resumeCursors).toEqual({});
        expect(after.lastInstanceId).toBeUndefined();
        expect(after.providerSessionBoundId).toBeUndefined();
        expect(after.resumeSeed).toBeUndefined();
        expect((await b.call<BotRecord>("bot")).resumeCursors).toEqual({});
      } else {
        expect(after).toEqual({ ...before, title: change === "metadata" ? "Renamed" : before.title });
        expect((await b.call<BotRecord>("bot")).resumeCursors).toEqual({ test: "cursor" });
      }
    });
  }

  for (const [setup, lines] of [["4 user turns", ["row 0", "row 1", "row 2", "row 3"]], ["outside wake window", ["typed late"]], ["edit of the stale send", ["edited"]],
    ["edit of a row both PCs had", undefined], ["switch back to the stale send", ["typed while stale"]], ["another writer", ["from another PC", "typed while stale"]],
    ["edit, switch back, send again", ["typed while stale", "sent again"]], ["compaction in the stale rows", ["old work", "recent work"]]] as const) {
    it(lines ? `joins a stale send by time (${setup})` : `keeps a stale send split with a notice and a log line (${setup})`, async () => {
      const folder = temp();
      const a = pc(folder, "a", true, false, false, LOW);
      const c = pc(folder, "c", true, false, false, HIGH);
      const base = await a.call<Message>("append", { text: "base" });
      await a.call("flush");
      if (setup === "another writer") {
        const b = pc(folder, "b", true, false, false, MID);
        await b.call("pull");
        await b.call("append", { text: "from another PC" });
        await b.call("flush");
      }
      await c.call("pull");
      await a.call("batch", { count: 50 });
      if (setup === "edit of a row both PCs had") await a.call("append", { role: "bot", text: "note", patch: { kind: "note" } });
      await a.call("flush");
      const main = (await a.snapshot()).leaf;
      if (setup === "4 user turns") await c.call("batch", { count: 4 });
      else if (setup === "outside wake window") await c.call("append", { text: "typed late", at: Date.now() + 11 * 60_000 });
      else if (setup === "edit of a row both PCs had") await c.call("branch", { id: base.id, text: "edited" });
      else if (setup === "compaction in the stale rows") {
        const covered = await c.call<Message>("append", { text: "old work" });
        const kept = await c.call<Message>("append", { text: "recent work" });
        await c.call("compaction", { compaction: {
          v: 1,
          coveredThroughId: covered.id,
          firstKeptId: kept.id,
          contextWindow: 200_000,
          estimatedTokensBefore: 900,
          sourceMessageCount: 1,
          summary: "old work summary",
        } });
      } else {
        const sent = await c.call<Message>("append", { text: "typed while stale" });
        if (setup !== "another writer") await c.call("branch", { id: sent.id, text: "edited" });
        if (setup === "switch back to the stale send" || setup === "edit, switch back, send again") await c.call("head", { id: sent.id });
        if (setup === "edit, switch back, send again") await c.call("append", { text: "sent again" });
      }
      const stale = (await c.snapshot()).rows.slice(1);
      const before = path(await a.snapshot());
      await exchange(a, c);
      for (const peer of [a, c]) {
        const snapshot = await peer.snapshot();
        expect(stale.every((row) => snapshot.rows.some((message) => message.id === row.id))).toBe(true);
        expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(!lines && peer === c ? 1 : 0);
        if (!lines) {
          expect(tip(snapshot)).toBe(main);
          continue;
        }
        const on = path(snapshot);
        expect(on.filter((id) => before.includes(id))).toEqual(before);
        expect(shown(snapshot).filter((_text, i) => !before.includes(on[i]!))).toEqual(lines);
        const summary = snapshot.rows.find((row) => row.kind === "compaction");
        // the summary was written without them, so the bot still reads them
        if (summary) expect(summary).toMatchObject({ compaction: { uncoveredIds: before.slice(1) } });
      }
      if (!lines) expect((await c.snapshot()).logs).toContain("chat sync v2: kept thread split (edit or regenerate)");
    });
  }

  it("joins a stale send when only the main PC wrote another version at the fork", async () => {
    const { a, c, main } = await behind();
    await a.call("branch", { id: (await a.snapshot()).rows[1].id, text: "edited on main" });
    await a.call("head", { id: main! });
    await a.call("flush");
    const sent = await c.call<Message>("append", { text: "typed while stale" });
    await exchange(a, c);
    for (const peer of [a, c]) {
      const snapshot = await peer.snapshot();
      expect(snapshot.leaf).toBe(sent.id);
      expect(snapshot.rows.find((row) => row.id === sent.id)?.parentId).toBe(main);
      expect(snapshot.rows.filter(isConflictNotice)).toHaveLength(0);
    }
  });
});
