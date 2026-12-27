import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";

import { chatListPage, coldRoomPage } from "../cold-thread.ts";
import { applySyncedRows, closeMessageDb, messageDatabase } from "../message-db.ts";
import { createRoomThreads } from "../room-thread-sync.ts";
import { Store, type Message, type StoreChange } from "../store.ts";
import { createThreadSyncV2Store } from "../thread-sync-v2-store.ts";

export interface RoomArgs { room?: string; text?: string; at?: number; id?: string; row?: Partial<Message>; rows?: Message[]; on?: boolean; page?: number }
/** A group as this PC keeps and shows it, by the text of its rows. */
export interface RoomView {
  saved: string[];
  opened: string[];
  /** Every page, all from disk. */
  scrolled: string[];
  /** Every page, the first one still from memory. */
  dropped: string[];
  loaded: string[];
  path: string[];
  events: StoreChange[];
}
/** What a group shows by now, and after how many of its events. */
export interface RoomLook { shown: string[]; events: number }
export type RoomResult = RoomView | RoomLook | string | void;

const { dataDir, folder, deviceId, writer, rooms, late } = z.object({
  dataDir: z.string(), folder: z.string(), deviceId: z.string(), writer: z.string(), rooms: z.number(), late: z.boolean(),
}).parse(workerData);
const selection = () => ({ instanceId: "test", model: "test" });
const store = new Store(selection);
if (rooms) {
  const bot = store.createBot({ name: "Atlas" }, { seedMessages: false });
  for (let i = 0; i < rooms; i++) store.createGroup(`Room ${i}`, [bot.id], false, undefined, { completed: true });
  store.flushSaves();
}
const db = messageDatabase();
db.exec("CREATE TABLE IF NOT EXISTS sync_v2_identity (id INTEGER PRIMARY KEY CHECK (id = 1), device TEXT NOT NULL, writer TEXT NOT NULL)");
db.prepare("INSERT OR IGNORE INTO sync_v2_identity VALUES (1, ?, ?)").run(deviceId, writer);

const botMap = Object.fromEntries(store.bots.map((bot) => [bot.id, bot.id]));
const threads = createRoomThreads({ store, botMap: () => botMap, syncId: (botId) => botMap[botId] ??= botId });
let busy = false;
let sync: ReturnType<typeof createThreadSyncV2Store> = null;
const start = () => {
  sync ??= createThreadSyncV2Store({
    store, dataDir, deviceId, folder: () => folder, enabled: () => true,
    target: (threadId) => store.groupByThread(threadId) ? threads.target(threadId) : null,
    bots: () => [], running: () => busy, project: (message) => message, imported: () => {}, maintenance: () => {}, rooms: threads,
  });
};
if (!late) start();

const events = new Map<string, StoreChange[]>();
store.onChange((change) => {
  if (change.type !== "message" && change.type !== "message.patch" && change.type !== "thread") return;
  if (!events.has(change.threadId)) events.set(change.threadId, []);
  events.get(change.threadId)!.push(structuredClone(change));
});

const texts = (rows: Message[]) => rows.map((row) => row.text ?? row.tool?.name ?? "");
// Each read starts with nothing in memory.
const cold = () => new Store(selection);

async function view(threadId: string, page: number): Promise<RoomView> {
  const upFrom = async (first: Message[]) => {
    const rows = [...first];
    for (let more = rows.length > 0; more;) {
      const older = await coldRoomPage(cold(), threadId, page, { before: rows[0]!.id });
      if (!older || older === "missing") throw new Error("no older page");
      rows.unshift(...older.messages);
      more = older.hasMore;
    }
    return texts(rows);
  };
  const opened = (await chatListPage(cold(), threadId, page, undefined, (rows) => rows, "room"))?.messages ?? [];
  const loaded = cold().messagesFor(threadId);
  // SAFETY: This projection selects the stored message JSON.
  const saved = db.prepare("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId).map((row) => JSON.parse(String(row.json)) as Message);
  return {
    saved: texts(saved), opened: texts(opened), scrolled: await upFrom(opened), dropped: await upFrom(loaded.slice(-page)),
    loaded: texts(loaded), path: texts(cold().activePath(threadId)), events: events.get(threadId) ?? [],
  };
}

async function run(method: string, { room, text, at, id, row, rows, on, page = 5 }: RoomArgs): Promise<RoomResult> {
  const group = store.groups.find((candidate) => candidate.name === room) ?? store.groups[0]!;
  const { threadId } = group;
  switch (method) {
    case "say": return store.appendMessage(threadId, { role: "user", kind: "text", text, at, ...row }).id;
    case "patch": store.patchMessage(threadId, id!, row!); return;
    case "old": applySyncedRows(threadId, rows!, id); return;
    case "scope": return join("threads-v2", `room-${group.id}`, threadId);
    case "start": return start();
    case "busy": busy = on!; return;
    case "flush": await sync?.flush(threadId); return;
    case "pull": await sync?.pull(threadId); return;
    case "poll": return sync?.poll();
    case "look": return { shown: texts(cold().messagesFor(threadId)), events: events.get(threadId)?.length ?? 0 };
    case "view": return view(threadId, page);
    case "close": await sync?.close(); return closeMessageDb();
    default: throw new Error(`Unknown test operation: ${method}`);
  }
}

parentPort!.on("message", async ({ id, method, args = {} }: { id: number; method: string; args?: RoomArgs }) => {
  try {
    parentPort!.postMessage({ id, value: await run(method, args) });
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.stack ?? error.message : String(error) });
  }
});
parentPort!.postMessage({ id: 0 });
