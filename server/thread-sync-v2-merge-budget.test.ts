import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { messageDatabase, withMessageTransaction } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { testBootReads } from "./testing/boot-rows.ts";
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
    store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "home", folder: () => folder, enabled: () => true,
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
