import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, it, vi, type Mock } from "vitest";

import { DATA_DIR } from "./config.ts";
import { messageDatabase, withMessageTransaction } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { ThreadSyncV2, type SyncVersion } from "./thread-sync-v2.ts";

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
    store, dataDir: DATA_DIR, deviceId: "home", folder: () => folder, enabled: () => true, target: () => target, bots: () => [target],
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
  expect(long).toMatchObject({ inCommits: [0, 0], after: 40_000 });
}, 180_000);

async function crossedReplies(writeDuringLook: boolean) {
  const folder = join(DATA_DIR, "folder");
  mkdirSync(folder, { recursive: true });
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const target = { botId: bot.id, botSyncId: "bot" };
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "home", folder: () => folder, enabled: () => true, target: () => target, bots: () => [target],
    running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const worker = new ThreadSyncV2({ dataDir: DATA_DIR, deviceId: "home", folder, staged: true });
  const db = messageDatabase();
  const expected: string[] = [];
  const moves: SyncVersion[] = [];
  const home = sync.writerId;
  const turn = () => Number(db.prepare("SELECT seq FROM sync_v2_progress WHERE thread = ? AND writer = ?").get(threadId, home)!.seq);
  const packet = db.prepare("INSERT INTO sync_v2_packets VALUES (?, ?, ?, ?, ?, ?)");
  const add = (writer: string, version: SyncVersion, applied = 1) => {
    const json = JSON.stringify(version);
    packet.run(threadId, writer, version.seq, json, createHash("sha256").update(json).digest("hex"), applied);
  };
  try {
    await worker.pull({ botSyncId: "bot", threadId: "warm" });
    withMessageTransaction(() => {
      const text = "old tool output ".repeat(256);
      const old = writeDuringLook ? 0 : 12_000;
      for (let seq = 1; seq <= old; seq++) {
        const value = { id: "old-" + seq, at: seq, role: "bot", kind: "text", text };
        add("old", { seq, seen: { old: seq - 1 }, kind: "row", rowId: value.id, value, baseStamp: null, origin: "old" });
      }
      let seq = 0;
      for (let i = 0; i < (writeDuringLook ? 1 : 32); i++) {
        const at = Date.now() + i * 4;
        const root = store.appendMessage(threadId, { at, role: "user", kind: "text", text: "question" });
        const fork = turn();
        const left = store.appendMessage(threadId, { at: at + 1, role: "bot", kind: "text", text: "home" });
        const right: Message = { id: "right-" + i, at: at + 2, parentId: root.id, role: "bot", kind: "text", text: "laptop" };
        const last = store.appendMessage(threadId, { at: at + 3, role: "bot", kind: "text", text: "continued" });
        expected.push(root.id, left.id, right.id, last.id);
        const answer: SyncVersion = { seq: ++seq, seen: { [home]: fork, peer: seq - 1 }, kind: "row", rowId: right.id, value: right, baseStamp: null, origin: "peer" };
        add("peer", answer);
        add("peer", { seq: ++seq, seen: { [home]: fork, peer: seq - 1 }, kind: "head", rowId: "", value: right.id, baseStamp: fork + ":" + home });
        db.prepare("INSERT INTO sync_v2_frontier VALUES (?, 'row', ?, 'peer', ?, ?)").run(threadId, right.id, answer.seq, JSON.stringify(answer));
        store.saveBeside(threadId, [right]);
        moves.push({ seq: 0, seen: {}, kind: "row", rowId: last.id, value: { ...last, parentId: right.id }, baseStamp: (turn() - 1) + ":" + home, origin: "home" });
      }
      db.prepare("INSERT INTO sync_v2_progress VALUES (?, 'peer', ?)").run(threadId, seq);
      for (const move of moves) add("peer", { ...move, seen: { [home]: turn(), peer: seq }, seq: ++seq }, 0);
    });
    let pull: Promise<unknown> | undefined;
    db.function("pull_beside", () => {
      pull ??= worker.pull({ botSyncId: "bot", threadId: "other" }).catch((error: Error) => error.message);
      return null;
    });
    db.exec("CREATE TEMP TRIGGER pull_beside BEFORE UPDATE ON messages BEGIN SELECT pull_beside(); END");
    if (writeDuringLook) {
      const compare = ThreadSyncV2.prototype.alongside;
      vi.spyOn(ThreadSyncV2.prototype, "alongside").mockImplementationOnce(async function(this: ThreadSyncV2, ...args) {
        expect(db.isTransaction).toBe(false);
        const plan = await compare.apply(this, args);
        const latest = store.appendMessage(threadId, { role: "user", kind: "text", text: "one more thing" });
        expected.push(latest.id);
        return plan;
      });
    }
    const exec = db.exec.bind(db);
    let start = 0, longest = 0;
    vi.spyOn(db, "exec").mockImplementation((sql) => {
      exec(sql);
      if (sql === "BEGIN IMMEDIATE") start = performance.now();
      if (sql === "COMMIT") longest = Math.max(longest, performance.now() - start);
    });
    const reads = vi.spyOn(db, "prepare");
    await sync.pull(threadId);
    if (writeDuringLook) expect(vi.mocked(ThreadSyncV2.prototype.alongside).mock.calls.length).toBeGreaterThan(1);
    const scans = reads.mock.calls.filter(([sql]) => /FROM sync_v2_packets WHERE thread = \? AND json_extract/.test(sql));
    expect.soft(scans.length, `Longest write held the server for ${Math.round(longest)} ms`).toBe(0);
    expect(await pull).toMatchObject({ rejected: 0 });
    expect(store.activePath(threadId).map(row => row.id)).toEqual(expected);
  } finally {
    await worker.close();
    await sync.close();
  }
}

it("keeps a pull free to write while placing replies below two PCs' answers", () => crossedReplies(false), 60_000);

it("checks the order again when a local question lands during the comparison", () => crossedReplies(true), 60_000);
