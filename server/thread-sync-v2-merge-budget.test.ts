import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import * as mdb from "./message-db.ts";
import { messageDatabase, withMessageTransaction } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { ThreadSyncV2, type SyncMutation } from "./thread-sync-v2.ts";

it("yields between merge writes without searching the loaded transcript for each parent", async () => {
  const folder = mkdtempSync(join(DATA_DIR, "folder-"));
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const target = { botId: bot.id, botSyncId: "bot" };
  const scope = { threadId, botSyncId: target.botSyncId };
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "home", folder: () => folder, enabled: () => true,
    target: (id) => id === threadId ? target : null, bots: () => [target], running: () => false,
    project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const peer = new ThreadSyncV2({ dataDir: mkdtempSync(join(DATA_DIR, "other-")), folder, deviceId: "other" });
  const original = ThreadSyncV2.prototype.merge;
  let changed = 0;
  let writesPerTurn: number[] = [];
  const writes = () => Number(messageDatabase().prepare("SELECT COUNT(*) AS n FROM sync_v2_merges WHERE thread = ?").get(threadId)?.n);
  const lookups = vi.spyOn(store, "row");
  const hook = vi.spyOn(ThreadSyncV2.prototype, "merge").mockImplementation(async function(this: ThreadSyncV2, ...args) {
    const result = await original.apply(this, args);
    changed = result?.rows.length ?? 0;
    lookups.mockClear();
    writesPerTurn = [];
    let previous = writes();
    const end = previous + changed;
    const sample = () => {
      const total = writes();
      writesPerTurn.push(total - previous);
      previous = total;
      if (total < end) next = setImmediate(sample);
    };
    next = setImmediate(sample);
    return result;
  });
  let next: NodeJS.Immediate | undefined;
  try {
    let t = Date.now() - 86_400_000;
    const history: Message[] = [];
    let tip: string | null = null;
    for (let i = 0; i < 10_000; ++i) {
      const row: Message = { id: "old-" + i, at: t++, role: i % 2 ? "bot" : "user", kind: "text", text: "old message " + i, parentId: tip };
      if (i % 20 === 10) history.push({ ...row, id: "version-" + i, text: "older version" });
      history.push(row);
      tip = row.id;
    }
    store.adoptSyncedTask(bot.id, { threadId, title: "Chat", createdAt: 1 }, history, tip, true);
    expect(store.messagesFor(threadId)).toHaveLength(10_500);
    expect(store.loaded(threadId)).toBe(true);
    let expected = 10_000;
    for (const count of [2, 64, 300]) {
      const root = store.appendMessage(threadId, { role: "user", kind: "text", text: "start", at: t++ });
      await sync.flush(threadId);
      await peer.pull(scope);
      const ops: SyncMutation[] = [];
      let parentId = root.id;
      withMessageTransaction(() => {
        for (let i = 0; i < count; i++) {
          store.appendMessage(threadId, { role: "bot", kind: "text", text: "local " + i, at: t++ });
          const row: Message = { id: "remote-" + count + "-" + i, role: "bot", kind: "text", text: "remote " + i, parentId, at: t++ };
          ops.push({ kind: "row", value: row }, { kind: "head", value: row.id });
          parentId = row.id;
        }
      });
      for (let index = 0; index < ops.length; index += 128) await peer.commit(scope, ops.slice(index, index + 128));
      await peer.flush(scope);
      hook.mockClear();
      await sync.pull(threadId);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expected += 1 + count * 2;
      expect(store.activePath(threadId).length).toBe(expected);
      expect(hook).toHaveBeenCalledOnce();
      expect(changed).toBe(count * 2 - 1);
      expect(writesPerTurn.reduce((sum, n) => sum + n, 0)).toBe(changed);
      expect.soft(Math.max(...writesPerTurn)).toBeLessThanOrEqual(24);
      expect.soft(lookups).not.toHaveBeenCalled();
      await sync.pull(threadId);
      expect(hook).toHaveBeenCalledOnce();
    }
  } finally {
    clearImmediate(next);
    lookups.mockRestore();
    hook.mockRestore();
    await peer.close();
    await sync.close();
  }
}, 120_000);

it.each(["bin", "reply", "mail", "rejected"])("gives other chats a turn and shows the whole chat at once after a %s restore", async (how) => {
  const folder = mkdtempSync(join(DATA_DIR, "folder-"));
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const target = { botId: bot.id, botSyncId: "bot" };
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "home", folder: () => folder, enabled: () => true,
    target: (id) => id === threadId ? target : null, bots: () => [target], running: () => false,
    project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const spare = store.createTask(bot.id, "Other")!;
  store.removeSyncedTask(bot.id, threadId, true);
  const db = messageDatabase();
  const size = 300;
  const shown = new Set<number>();
  let wrote = 0;
  let during = 0;
  const lookups = vi.spyOn(mdb, "readMessage");
  const read = () => {
    if (store.taskByThread(bot.id, threadId)) shown.add(store.activePath(threadId).length);
  };
  const off = store.onChange(read);
  try {
    withMessageTransaction(() => {
      const keep = db.prepare("INSERT INTO sync_v2_frontier VALUES (?, ?, ?, 'other', ?, ?)");
      const record = (seq: number, kind: string, rowId: string, value: unknown) => keep.run(threadId, kind, rowId, seq,
        JSON.stringify({ seq, seen: { other: seq - 1 }, kind, rowId, baseStamp: null, value }));
      record(1, "metadata", "", { title: "Saved", createdAt: 1 });
      for (let i = 1; i <= size; i++) {
        const id = "m" + i;
        const comm = how === "mail" ? { groupId: "dm", withBotId: "peer", withName: "Peer", withColor: "blue", peer: "reply", taskId: id, mailKey: id, state: "done" } : undefined;
        record(i + 1, "row", id, { id, parentId: i === 1 ? null : "m" + (i - 1), role: "bot", kind: comm ? "activity" : "text", text: id, at: i, comm });
      }
      record(size + 2, "head", "", "m" + size);
      if (how === "reply" || how === "rejected") {
        db.prepare("UPDATE sync_v2_store SET deleted = 1 WHERE threadId = ?").run(threadId);
        db.prepare("INSERT INTO sync_v2_changes(thread, kind, row_id, json, conflict) VALUES (?, 'head', '', ?, 0)").run(threadId, JSON.stringify("m" + size));
      }
    });
    db.function("wrote_row", () => {
      if (++wrote === 1) setImmediate(() => {
        during = wrote;
        store.appendMessage(spare.threadId, { role: "user", kind: "text", text: "Here" });
        read();
      });
      if (wrote === size) lookups.mockClear();
      return null;
    });
    db.exec("CREATE TEMP TRIGGER count_restore AFTER INSERT ON messages WHEN new.id LIKE 'm%' BEGIN SELECT wrote_row(); END");
    if (how === "rejected") {
      db.exec("CREATE TEMP TRIGGER reject_cursor BEFORE UPDATE OF cursor ON sync_v2_store WHEN NEW.cursor > OLD.cursor BEGIN SELECT RAISE(ABORT, 'cursor rejected'); END");
      await expect(sync.pull(threadId)).rejects.toThrow("cursor rejected");
      expect(wrote).toBe(size);
      expect(shown.size).toBe(0);
      expect(db.prepare("SELECT id FROM messages WHERE thread_id = ?").all(threadId)).toEqual([]);
      expect(store.activePath(spare.threadId).at(-1)?.text).toBe("Here");
      return;
    }
    if (how === "reply") await sync.pull(threadId);
    else await sync.rebuild(bot.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    read();
    expect(wrote).toBe(size);
    expect.soft(during).toBeGreaterThan(0);
    expect.soft(during).toBeLessThan(size);
    expect([...shown]).toEqual([size]);
    expect(store.activeLeaf(threadId)).toBe("m" + size);
    if (how === "mail") {
      expect(store.taskByThread(bot.id, threadId)?.mailUnread).toHaveLength(size);
      expect(lookups.mock.calls.length).toBeLessThan(size);
    }
  } finally {
    lookups.mockRestore();
    off();
    db.exec("DROP TRIGGER IF EXISTS reject_cursor");
    db.exec("DROP TRIGGER IF EXISTS count_restore");
    await sync.close();
    store.flushSaves();
  }
});
