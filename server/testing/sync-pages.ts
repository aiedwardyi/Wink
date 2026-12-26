// Run twice by thread-sync-v2-reads.test.ts: with a row count it writes the chat, then without one it lands synced pages in that unread chat and marks each in the spy's log.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { closeMessageDb, messageDatabase, withMessageTransaction } from "../message-db.ts";
import { validateSyncFolder } from "../profile-sync.ts";
import { Store, type Message } from "../store.ts";
import { createThreadSyncV2Store } from "../thread-sync-v2-store.ts";
import type { SyncKind } from "../thread-sync-v2.ts";

const dataDir = process.env.OMB_DATA_DIR!;
const folder = join(dataDir, "folder");
mkdirSync(folder, { recursive: true });
const picture = join(dataDir, "attachments", "cat.png");
const store = new Store(() => ({ instanceId: "test", model: "test" }));
const length = Number(process.argv[2] ?? 0);
const bot = length ? store.createBot({}, { seedMessages: false }) : store.bots[0]!;
const { threadId } = bot;
const target = { botId: bot.id, botSyncId: "bot" };
const sync = createThreadSyncV2Store({
  store, dataDir, deviceId: "home", folder: () => folder, enabled: () => true, target: () => target, bots: () => [target],
  running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
})!;
withMessageTransaction(() => {
  for (let i = 0; i < length; i++) store.appendMessage(threadId, { role: i % 2 ? "bot" : "user", kind: "text", text: i === 10 ? `<attached-file path="${picture}" />` : `row ${i}` });
});
if (length) {
  await sync.close();
  closeMessageDb();
  process.exit(0);
}
const path = messageDatabase().prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId).map((stored) => String(stored.id));
const tip = path.at(-1)!;
const row = (id: string, parentId: string | null, text: string): Message => ({ id, parentId, at: Date.now(), role: "bot", kind: "text", text });
const edit = (index: number) => row(path[index]!, index ? path[index - 1]! : null, `edited ${index}`);

let seq = 0;
/** `blind`: the other PC wrote it without having seen this PC's rows. */
function send(versions: Array<{ kind: SyncKind; value: Message | string }>, blind = false): void {
  const db = messageDatabase();
  const own = db.prepare("SELECT writer, seq FROM sync_v2_progress WHERE thread = ? AND writer != 'peer'").get(threadId)!;
  for (const { kind, value } of versions) {
    seq++;
    const seen = blind ? { peer: seq - 1 } : { peer: seq - 1, [String(own.writer)]: own.seq };
    const named = value instanceof Object ? { rowId: value.id, origin: "peer" } : { rowId: "" };
    const json = JSON.stringify({ seq, seen, kind, ...named, baseStamp: null, value });
    db.prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, ?, ?, 0)").run(threadId, seq, json, createHash("sha256").update(json).digest("hex"));
  }
}
const rows = (messages: Message[]) => messages.map((value) => ({ kind: "row" as const, value }));
async function land(page: string, put: () => void, take = () => sync.pull(threadId)): Promise<void> {
  store.setResumeCursor(bot.id, "test", "cursor", threadId);
  put();
  appendFileSync(process.env.WINK_SQL_SPY!, `${JSON.stringify({ page })}\n`);
  await take();
  appendFileSync(process.env.WINK_SQL_SPY!, `${JSON.stringify({ page: null, resumable: Object.keys(store.taskByThread(bot.id, threadId)!.resumeCursors).length, leaf: store.activeLeaf(threadId) === tip ? "tip" : "moved" })}\n`);
}

if (store.loaded(threadId)) throw new Error("the pages must land in a chat that is not in memory");
await land("side rows", () => send(rows(Array.from({ length: 8 }, (_, i) => row(`child-${i}`, `late-${i}`, "child")))));
await land("edits off the path", () => send(rows(Array.from({ length: 8 }, (_, i) => row(`child-${i}`, `late-${i}`, "edited child")))));
await land("rows with children", () => send(rows(Array.from({ length: 8 }, (_, i) => row(`late-${i}`, path[i]!, "late")))));
await land("edits deep on the path", () => send(rows([edit(2), edit(3)])));
await land("edits near the newest row", () => send(rows([edit(path.length - 3), edit(path.length - 2)])));
await land("conflict", () => send(rows([edit(path.length - 5)]), true));
await land("two heads", () => send(Array.from({ length: 12 }, (_, i) => [
  ...rows([row(`fork-${i}`, i ? `fork-${i - 1}` : path.at(-6)!, "fork")]), { kind: "head" as const, value: `fork-${i}` }]).flat(), true));
const noted = (key: string) => {
  const mirror = createHash("sha256").update(validateSyncFolder(folder)).digest("hex").slice(0, 32);
  writeFileSync(join(dataDir, "picture-sync.json"), JSON.stringify({ pictures: {}, scanned: [`${mirror}:${key}`] }));
};
mkdirSync(join(dataDir, "attachments"));
writeFileSync(picture, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
noted(`files:${threadId}`);
await sync.poll();
const sent = join(folder, "pictures", "cat.png");
await land("look back for pictures", () => noted(threadId), async () => {
  await sync.poll();
  for (let i = 0; i < 1_000 && !existsSync(sent); i++) await delay(10);
});
if (!existsSync(sent)) throw new Error("the picture did not reach the folder");
await sync.close();
closeMessageDb();
process.exit(0);
