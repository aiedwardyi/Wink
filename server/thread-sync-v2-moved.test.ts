import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, it, vi, type Mock } from "vitest";

import { DATA_DIR } from "./config.ts";
import { messageDatabase } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { testBootReads } from "./testing/boot-rows.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";

afterEach(() => vi.restoreAllMocks());

/** Lands a pile in which another PC put 126 rows, spread over a chat of `length` rows, in another order and wrote a few more. */
async function land(length: number) {
  const folder = join(DATA_DIR, `folder-${length}`);
  mkdirSync(folder, { recursive: true });
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const target = { botId: bot.id, botSyncId: `bot-${length}` };
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "home", bootReads: testBootReads(DATA_DIR), folder: () => folder, enabled: () => true, target: () => target, bots: () => [target],
    running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const first = store.appendMessage(threadId, { role: "user", kind: "text", text: "row 0" });
  await sync.pull(threadId);
  // most of the chat stands there already, so it is not sent line by line
  const id = (index: number) => index ? `row-${index}` : first.id;
  const rows = Array.from({ length }, (_, i): Message => i ? { id: id(i), parentId: id(i - 1), at: i, role: i % 2 ? "bot" : "user", kind: "text", text: `row ${i}` } : first);
  store.adoptSyncedTask(bot.id, { threadId, title: "Chat", createdAt: 1 }, rows, rows.at(-1)!.id);
  const db = messageDatabase();
  const own = db.prepare("SELECT writer, seq FROM sync_v2_progress WHERE thread = ?").get(threadId)!;
  const moved = Array.from({ length: 42 }, (_, i) => (i + 1) * Math.floor(length / 44)).flatMap((at): Message[] => [
    { ...rows[at + 1]!, parentId: id(at - 1) }, { ...rows[at]!, parentId: id(at + 1) }, { ...rows[at + 2]!, parentId: id(at) },
  ]);
  const added = Array.from({ length: 6 }, (_, i): Message => ({ id: `new-${i}`, parentId: i ? `new-${i - 1}` : rows.at(-1)!.id, at: length + i, role: "bot", kind: "text", text: "new" }));
  [...moved, ...added].forEach((value, i) => {
    const json = JSON.stringify({ seq: i + 1, seen: { peer: i, [String(own.writer)]: own.seq }, kind: "row", rowId: value.id, origin: "peer", baseStamp: null, value });
    db.prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, ?, ?, 0)").run(threadId, i + 1, json, createHash("sha256").update(json).digest("hex"));
  });
  const prepare = db.prepare.bind(db);
  const logPages = () => prepare("PRAGMA wal_autocheckpoint").get()!.wal_autocheckpoint;
  const inCommits: unknown[] = [];
  const reads: Mock[] = [];
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    if (sql.startsWith("UPDATE sync_v2_store SET cursor")) inCommits.push(logPages());
    const statement = prepare(sql);
    if (!/\bFROM messages\b|\bJOIN messages\b/.test(sql)) return statement;
    reads.push(vi.spyOn(statement, "all"), vi.spyOn(statement, "get"));
    return statement;
  });
  await sync.pull(threadId);
  const landed = reads.flatMap((spy) => spy.mock.results).reduce((sum, { value }) => sum + 1 + (Array.isArray(value) ? value.length : 0), 0);
  vi.restoreAllMocks();
  const parents = new Map(db.prepare("SELECT id, json_extract(json, '$.parentId') AS parent FROM messages WHERE thread_id = ?").all(threadId).map((row) => [row.id, row.parent]));
  let shown = 0;
  for (let at: unknown = store.activeLeaf(threadId); at; at = parents.get(String(at))) shown++;
  expect(moved.filter((row) => parents.get(row.id) !== row.parentId)).toEqual([]);
  expect(shown).toBe(length);
  await sync.close();
  return { landed, moved: moved.length, inCommits, after: logPages() };
}

it("reads about as many rows as a page moves, in a chat of any length", async () => {
  const short = await land(20_000);
  const long = await land(100_000);
  expect(short.landed / short.moved).toBeLessThan(20);
  expect(long.landed).toBeLessThan(short.landed * 1.1);
  // the drive is not waited for in any of the commits
  expect(long).toMatchObject({ inCommits: [0, 0], after: 1_000 });
}, 180_000);
