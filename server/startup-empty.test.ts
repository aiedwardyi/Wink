import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb, messageDatabase } from "./message-db.ts";
import { createOwnerPosts } from "./owner-post.ts";
import { recoverQuickAsks } from "./quick-ask.ts";
import { closeRoomsDb } from "./rooms/db.ts";
import { closeJoinedDb, joinedRooms, myBotJobs, myRoomBotThreads, myYeses, roomTaskThreads, saveJoined, saveMyRoomBot, setMyRoomBotTurn, takenEchoes } from "./rooms/joined.ts";
import { endInterruptedHostJobs, linkShortAnswers } from "./rooms/multiplayer.ts";
import { sweepSide } from "./side-chat.ts";
import { Store } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { removeTestData } from "./testing/test-home.ts";

beforeEach(() => mkdirSync(DATA_DIR, { recursive: true }));
afterEach(() => {
  vi.restoreAllMocks();
  closeRoomsDb();
  closeJoinedDb();
  closeMessageDb();
  removeTestData(DATA_DIR);
});

const fresh = () => new Store(() => ({ instanceId: "inst", model: "m" }));

it("checks for unfinished host jobs without opening a room database on a PC that never hosted", () => {
  const store = fresh();
  const count = countRows();
  linkShortAnswers(store);
  expect(endInterruptedHostJobs(store)).toEqual([]);
  expect(count.statements).toBe(0);
});

it("skips empty room reads at startup and sees the first join right away", () => {
  const count = countRows();
  expect(roomTaskThreads().size).toBe(0);
  expect(myYeses()).toEqual([]);
  expect(myBotJobs()).toEqual([]);
  expect(takenEchoes()).toEqual([]);
  expect(joinedRooms()).toEqual([]);
  expect(myRoomBotThreads().size).toBe(0);
  expect(count.statements).toBe(0);
  saveJoined("room", "test.wink.test", { id: "me", name: "Me" }, "key");
  saveMyRoomBot("room", "shared", "bot");
  setMyRoomBotTurn("room", "shared", "thread", 1);
  expect(joinedRooms()).toHaveLength(1);
  expect(roomTaskThreads()).toEqual(new Set(["thread"]));
  expect(myRoomBotThreads()).toEqual(new Set(["thread"]));
});

it("leaves the held post table for the first post", () => {
  const store = fresh();
  const posts = createOwnerPosts({ store, sideThreads: () => new Set(), writing: () => false });
  const db = messageDatabase();
  const prepare = vi.spyOn(db, "prepare");
  posts.deliver();
  expect(prepare.mock.calls.filter(([sql]) => sql.includes("FROM owner_posts"))).toHaveLength(0);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'owner_posts'").all()).toEqual([]);
});

it("writes the list of live helpers only when a finished helper comes off it", () => {
  const writes = vi.spyOn(atomic, "writeFileAtomic");
  sweepSide();
  expect(writes).toHaveBeenCalledTimes(0);
  mkdirSync(join(DATA_DIR, "side-chat"), { recursive: true });
  const file = join(DATA_DIR, "side-chat", "live.json");
  const own = { pid: process.pid, tempDir: join(DATA_DIR, "running") };
  writeFileSync(file, JSON.stringify([own, { pid: 0, tempDir: join(DATA_DIR, "finished") }]));
  sweepSide();
  sweepSide();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([own]);
});

it("writes the quick ask index only when there is an entry to clear or keep", async () => {
  const file = join(DATA_DIR, "quick-asks.json");
  const writes = vi.spyOn(atomic, "writeFileAtomic");
  const boot = async () => {
    await recoverQuickAsks(fresh(), Promise.resolve([]));
    await setImmediate();
    return writes.mock.calls.filter(([path]) => path === file).length;
  };
  expect(await boot()).toBe(0);
  writeFileSync(file, JSON.stringify([{ botId: "gone", threadId: "gone" }]));
  expect(await boot()).toBe(1);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
  expect(await boot()).toBe(1);
});
