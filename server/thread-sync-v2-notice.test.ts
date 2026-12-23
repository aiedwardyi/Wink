import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { messageDatabase } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { testBootReads } from "./testing/boot-rows.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { ThreadSyncV2, type SyncSeen } from "./thread-sync-v2.ts";
import { CONFLICT_NOTICE_V2 } from "./thread-sync.ts";

const HOME = "8d000000-0000-4000-8000-000000000000";
const LAPTOP = "ba000000-0000-4000-8000-000000000000";
const threadId = "thread";
const roots: string[] = [];
let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  if (existsSync(DATA_DIR)) removeTestData(DATA_DIR);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close?.();
  close = undefined;
  await Promise.all(roots.splice(0).map(removeTempDir));
});

type Caller = "worker" | "no worker" | "boot";

/** This PC's chat, holding one row that two other PCs edited long ago and nothing settled; its notice is off the visible line. */
async function chatWithOldClash(caller: Caller) {
  const folder = caller === "worker" ? mkdtempSync(join(testHome(), "sync-notice-")) : null;
  if (folder) roots.push(folder);
  let running = false;
  let turnFollows = false;
  const landed = () => !messageDatabase().prepare("SELECT 1 FROM sync_v2_packets WHERE applied = 0").get();
  const open = () => {
    const store = new Store(() => ({ instanceId: "test", model: "test" }));
    const bot = store.botByThread(threadId) ?? store.createBot({}, { seedMessages: false });
    if (!store.taskByThread(bot.id, threadId)) store.adoptSyncedTask(bot.id, { threadId, title: "Chat", createdAt: 1 }, [], null, true);
    const target = { botId: bot.id, botSyncId: "bot" };
    const sync = createThreadSyncV2Store({
      store, dataDir: DATA_DIR, deviceId: "this-pc", bootReads: testBootReads(DATA_DIR), folder: () => folder, enabled: () => true,
      target: (id) => id === threadId ? target : null, bots: () => [target], running: () => running || (turnFollows && landed()),
      project: (message) => message, imported: () => {}, maintenance: () => {},
    })!;
    return { store, sync };
  };
  let pc = open();
  close = () => pc.sync.close();
  const last: SyncSeen = { [HOME]: 0, [LAPTOP]: 0 };
  const send = async (writerId: string, seen: SyncSeen, change: { row: Message } | { head: string } | { deletedAt: number }) => {
    const seq = ++last[writerId];
    const row = "row" in change ? change.row : undefined;
    const bytes = Buffer.from(JSON.stringify({
      seq, seen: { ...seen, ...(seq > 1 && { [writerId]: seq - 1 }) }, kind: row ? "row" : "head" in change ? "head" : "delete", rowId: row?.id ?? "", baseStamp: null,
      value: row ?? ("head" in change ? change.head : change), ...(row && { origin: writerId }),
    }));
    const result = await pc.sync.ingestLivePackets({ botSyncId: "bot", threadId, writerId, packets: [{ seq, hash: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.toString("base64") }] });
    expect(result).toMatchObject({ staged: 1, rejected: 0, quarantined: 0 });
  };
  const seen = () => Object.fromEntries(Object.entries(last).filter(([, seq]) => seq));
  const say = async (id: string, parentId: string | null) => {
    await send(HOME, seen(), { row: message(id, parentId) });
    await send(HOME, seen(), { head: id });
  };
  const clash = async (id: string, parentId: string | null) => {
    const base = seen();
    await send(LAPTOP, base, { row: message(id, parentId, "edited on the Laptop") });
    await send(HOME, base, { row: message(id, parentId, "edited on Home") });
  };
  const message = (id: string, parentId: string | null, text = id): Message => ({ id, parentId, at: Date.now(), role: "bot", kind: "text", text });

  await say("old", null);
  await say("task", "old");
  await clash("old", null);
  await say("next", "task");
  const chat = {
    say, clash,
    /** The Laptop deletes the chat without having seen what Home writes. */
    async deleteAgainst(order: "delete first" | "row first") {
      const base = seen();
      const remove = () => send(LAPTOP, base, { deletedAt: Date.now() });
      const write = () => send(HOME, base, { row: message("late", "next") });
      for (const step of order === "delete first" ? [remove, write] : [write, remove]) await step();
    },
    /** Both other PCs delete the chat, and neither has seen the other do it. */
    async deleteTwice() {
      const base = seen();
      await send(LAPTOP, base, { deletedAt: 1 });
      await send(HOME, base, { deletedAt: 2 });
    },
    settle: (id: string, parentId: string | null) => send(HOME, seen(), { row: message(id, parentId, "settled") }),
    notices: () => pc.store.messagesFor(threadId).filter((row) => row.tool?.name === `error: ${CONFLICT_NOTICE_V2}`).length,
    onPath: () => pc.store.activePath(threadId).map((row) => row.id),
    text: (id: string) => pc.store.row(threadId, id)?.text,
    /** Takes in at once what the other PCs send while a turn runs, through the check `caller` names. */
    async during(work: () => Promise<void>) {
      running = true;
      await work();
      running = false;
      if (caller === "boot") {
        // the next turn begins as the rows land, and Wink restarts before it ends: the check is left to boot
        turnFollows = true;
        await pc.sync.flush(threadId);
        await pc.sync.close();
        turnFollows = false;
        pc = open();
      }
      // boot's check lands before the first flush
      await pc.sync.flush(threadId);
    },
  };
  expect(chat.notices()).toBe(1);
  expect(chat.onPath()).toEqual(["old", "task", "next"]);
  return chat;
}

describe.each<Caller>(["worker", "no worker", "boot"])("conflict notice in a chat with an old unsettled row, checked by: %s", (caller) => {
  it("stays quiet when the rows that just clashed are settled", async () => {
    const workerChecks = vi.spyOn(ThreadSyncV2.prototype, "notices");
    const chat = await chatWithOldClash(caller);
    workerChecks.mockClear();
    await chat.during(async () => {
      await chat.clash("task", "old");
      await chat.settle("task", "old");
    });
    expect(workerChecks).toHaveBeenCalledTimes(caller === "worker" ? 1 : 0);
    expect(chat.text("task")).toBe("settled");
    expect(chat.notices()).toBe(1);
  });

  it.each(["delete first", "row first"] as const)("shows one notice when another PC deletes the chat a row is written in: %s", async (order) => {
    const chat = await chatWithOldClash(caller);
    await chat.during(() => chat.deleteAgainst(order));
    expect(chat.text("late")).toBe("late");
    expect(chat.notices()).toBe(2);
  });

  it("leaves a chat deleted that two other PCs deleted at once", async () => {
    const chat = await chatWithOldClash(caller);
    await chat.during(() => chat.deleteTwice());
    expect([chat.onPath(), chat.notices()]).toEqual([[], 0]);
  });

  it("shows one notice for a row that really clashed, and does not repeat it", async () => {
    const chat = await chatWithOldClash(caller);
    await chat.during(() => chat.clash("task", "old"));
    expect(chat.notices()).toBe(2);
    await chat.during(() => chat.say("later", "next"));
    expect(chat.onPath()).toEqual(["old", "task", "next", "later"]);
    await chat.during(async () => {
      await chat.clash("next", "task");
      await chat.settle("next", "task");
    });
    expect(chat.notices()).toBe(2);
  });
});
