import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { writeBackup } from "./backup.ts";
import { findInChats, indexChats } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import {
  activePathIdsOn, applySyncedRows, closeMessageDb, deleteThread, insertMessage, messageDatabase, messageDbFile, searchBlockRows, searchMessages, searchMessagesOn,
  searchWiped, setActiveLeaf, stampSearchBlock, storedHeadOn, updateMessage, withMessageTransaction,
} from "./message-db.ts";
import { addSearchBlock, BLOCK_ROWS, openSearchIndex, SearchIndex, searchIndexFile, sweepSearchIndex } from "./search-index.ts";
import { Store, type Message } from "./store.ts";
import { countRows } from "./testing/count-rows.ts";
import { removeTestData } from "./testing/test-home.ts";

const FILE = () => searchIndexFile(messageDbFile());
const line = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text, at: 1_000, ...extra });

function freshHome() {
  closeMessageDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
}

/** Rows to fill whole blocks, so the rows before them are indexed. */
function fill(rows: number, chat = "filler") {
  withMessageTransaction(() => {
    for (let i = 0; i < rows; i++) insertMessage(chat, line(`${chat}-${i}`, `plain ${i}`, { parentId: i ? `${chat}-${i - 1}` : null, at: 10_000 + i }));
  });
}

function reading<T>(read: (db: DatabaseSync, index: SearchIndex) => T): T {
  const db = new DatabaseSync(messageDbFile(), { readOnly: true });
  try {
    const index = new SearchIndex(FILE(), db);
    try {
      return read(db, index);
    } finally {
      index.close();
    }
  } finally {
    db.close();
  }
}

const builtBlocks = () => {
  const db = new DatabaseSync(FILE(), { readOnly: true });
  try {
    return db.prepare("SELECT block FROM blocks ORDER BY block").all().map((row) => row.block);
  } finally {
    db.close();
  }
};

const written = () => new Promise((resolve) => setImmediate(resolve));

/** How SQLite writes a piece's key: 7 bits a byte, the high bit on all but the last. */
function storedKey(piece: string) {
  let left = [...piece].reduce((sum, letter) => sum * 65536n + BigInt(letter.charCodeAt(0)), 0n);
  const bytes = [Number(left & 127n)];
  for (left >>= 7n; left; left >>= 7n) bytes.unshift(Number(left & 127n) | 128);
  return Buffer.from(bytes);
}

afterEach(async () => {
  vi.restoreAllMocks();
  // a search starts a build of its own
  await indexChats();
});

describe("the search index against the scan of every row", () => {
  // mulberry32: the same chats every run
  let seed = 353;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const vocabulary = [
    "lantern", "Lantern", "copper", "MEADOW", "harvest", "release", "Release notes", "검색", "배포", "요약", "검색 기능", "배포했어요", "데이터베이스", "한글 띄어쓰기", "가",
    "100%", "a_b", "a%b", "C:\\work\\notes", "say \"hi\"", "null", "[x]", "{y}", "ÉCLAIR", "éclair", "İstanbul", "straße", "😀 smile", "ok", "no", "x", "\t", "line\nbreak", "tool", "--flag", "+1",
  ];
  const words = () => Array.from({ length: 1 + Math.floor(random() * 7) }, () => pick(vocabulary)).join(pick([" ", " ", " ", "\n", ", "]));
  const chats = Array.from({ length: 360 }, (_, i) => `chat-${i}`);
  const queries = new Set<string>(["%", "_", "\"", "\\", "a", "가", "nu", "[", ", ", "zzz", "검", "색 기", "\n", "k\nbr", "\u0000", "\ud83d"]);

  beforeAll(async () => {
    freshHome();
    withMessageTransaction(() => {
      const last = new Map<string, string[]>();
      for (let i = 0; i < 9_600; i++) {
        const chat = i % 5 ? pick(chats) : "chat-0";
        const ids = last.get(chat) ?? [];
        last.set(chat, ids);
        const id = `m${i}`;
        const text = words();
        // most rows follow the one before; some branch off, start over, name nobody (older chats) or a row not here
        const roll = random();
        const parent = roll < 0.03 && ids.length ? { parentId: pick(ids) } : roll < 0.035 ? { parentId: null } : roll < 0.06 ? {} : roll < 0.062 ? { parentId: "gone" } : { parentId: ids.at(-1) ?? null };
        const base = { id, at: 1_000_000 + Math.floor(random() * 5_000), ...parent };
        const kind = random();
        const tool = { name: pick(["Bash", "Read", "검색", "Update"]), ok: random() > 0.1, summary: words(), ...(random() < 0.6 ? { detail: { input: words(), output: [words(), words()], ...(random() < 0.3 ? { diff: [`+${words()}`, `-${words()}`] } : {}) } } : {}) };
        insertMessage(chat, kind < 0.55 ? { ...base, role: random() < 0.5 ? "user" : "bot", kind: "text", text }
          : kind < 0.85 ? { ...base, role: "bot", kind: "activity", tool }
          : kind < 0.93 ? { ...base, role: "bot", kind: "activity", text, tool: { name: "message_bot", ok: true, summary: "to Bea" }, comm: { peer: "ask" } } as unknown as Message
          : { ...base, role: "bot", kind: "note", text });
        ids.push(id);
        if (random() < 0.05) {
          const from = Math.floor(random() * text.length);
          queries.add(text.slice(from, from + 1 + Math.floor(random() * 12)));
        }
      }
      for (const [chat, ids] of last) if (random() < 0.2) setActiveLeaf(chat, pick(ids));
      for (const chat of ["chat-7", "chat-9"]) deleteThread(chat);
    });
    for (const word of vocabulary) for (const query of [word, word.toUpperCase(), word.slice(0, 2), `${word} ${pick(vocabulary)}`]) queries.add(query);
    await indexChats();
  });

  it("gives the same hits, in the same order, with the same text around them", () => {
    expect(builtBlocks()).toEqual([0, 1]);
    const hidden = new Set(["chat-0", "chat-3", "chat-11"]);
    expect(queries.size).toBeGreaterThan(300);
    let found = 0;
    for (const [at, query] of [...queries].entries()) {
      const limit = at % 10 ? 41 : 100_000;
      const skip = at % 2 ? hidden : undefined;
      const scanned = searchMessages(query, limit, undefined, { skip });
      const hits = reading((db, index) => searchMessagesOn(db, query, limit, undefined, { skip, index }));
      expect(hits, JSON.stringify(query)).toEqual(scanned);
      found += hits.length;
    }
    expect(found).toBeGreaterThan(10_000);
  }, 60_000);

  it("marks the same rows as on the visible branch", () => {
    reading((db, index) => {
      let off = 0;
      for (const chat of chats) {
        const head = storedHeadOn(db, chat);
        if (!head) continue;
        const ids = db.prepare("SELECT id FROM messages WHERE thread_id = ?").all(chat).map((row) => String(row.id));
        const path = activePathIdsOn(db, chat, head);
        const on = index.onPath(chat, head, ids)!;
        expect(on.sort(), chat).toEqual(ids.filter((id) => path.has(id)).sort());
        off += ids.length - on.length;
      }
      expect(off).toBeGreaterThan(100);
    });
  });

  it("scans only the rows no block holds", () => {
    const scanned: Array<[number, number]> = [];
    reading((_db, index) => [...index.hits(["lantern"], (from, to) => {
      scanned.push([from, to]);
      return [][Symbol.iterator]();
    }, () => undefined)]);
    expect(scanned).toEqual([[2 * BLOCK_ROWS, Number.MAX_SAFE_INTEGER]]);
  });
});

describe("the search index as chats change", () => {
  beforeEach(freshHome);
  const search = async (query: string) => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const { hits } = await findInChats(store, query, 40, { skip: new Set(), signal: new AbortController().signal });
    return hits.map((hit) => hit.snippet);
  };
  const secret = "쀼뺩쬻";

  it("matches upper and lower case accents in indexed rows and the live tail", async () => {
    insertMessage("old", line("upper", "CAFÉ Äpfel"));
    fill(BLOCK_ROWS);
    await indexChats();
    insertMessage("new", line("lower", "café äpfel"));
    for (const query of ["café", "CAFÉ", "äpfel", "ÄPFEL"]) {
      const hits = reading((db, index) => searchMessagesOn(db, query, 40, undefined, { index }));
      expect(hits.map(hit => hit.messageId)).toEqual(["lower", "upper"]);
    }
  });

  it("reads only the rows that can hold every word of a search", async () => {
    withMessageTransaction(() => {
      for (let i = 0; i < 2_000; i++) insertMessage("old", line(`o${i}`, i % 500 ? `a lanternlight ${i}` : `lanternlight over the moss ${i}`, { at: 1_000 + i }));
    });
    fill(BLOCK_ROWS);
    await indexChats();
    const scanned = searchMessages("moss lanternlight", 40);
    expect(scanned.map((hit) => hit.messageId)).toEqual(["o1500", "o1000", "o500", "o0"]);
    const count = countRows();
    const hits = reading((db, index) => searchMessagesOn(db, "moss lanternlight", 40, undefined, { index }));
    expect(hits).toEqual(scanned);
    expect(count.rows).toBeLessThan(100);
  });

  it("finds a written verdict after indexing its question", async () => {
    const verdict = { decision: "Cook pasta", reason: "The sunbowl is there.", agree: ["b1", "b2"] };
    insertMessage("room", line("question", "@everyone What do we eat?", { role: "user", council: { seats: [], verdict } }));
    fill(BLOCK_ROWS + 10);
    await indexChats();
    expect(builtBlocks()).toEqual([0]);
    for (const query of ["SUNBOWL", "cook pasta"]) {
      const scanned = searchMessages(query, 40);
      expect(scanned.map((hit) => hit.messageId)).toEqual(["question"]);
      expect(reading((db, index) => searchMessagesOn(db, query, 40, undefined, { index }))).toEqual(scanned);
    }
  });

  it("finds a file by its name and nothing by its hidden tag, as the scan does", async () => {
    const tag = (name: string) => `<attached-file path="C:\\Users\\user\\.orbit\\attachments\\b290883e.txt" name="${name}" size="20" type="text/plain" />`;
    insertMessage("picnic", line("basket", `Picnic basket\n\n${tag("cups.txt")}`, { role: "user" }));
    insertMessage("picnic", line("signs", tag("R&amp;D &quot;Q1&quot;.pdf"), { role: "user" }));
    insertMessage("picnic", line("umlaut", tag("Übersicht.pdf"), { role: "user" }));
    insertMessage("picnic", line("korean", tag("회의록.pdf"), { role: "user" }));
    insertMessage("picnic", line("bot", `Write ${tag("plates.txt")}`));
    fill(BLOCK_ROWS);
    await indexChats();
    expect(builtBlocks()).toEqual([0]);
    const finds: Record<string, string[]> = {
      "cups.txt": ["basket"], "r&d": ["signs"], 'd "q1"': ["signs"], "übersicht": ["umlaut"], "ü": ["umlaut"], "회의": ["korean"],
      "b290883e": ["bot"], "attached-file": ["bot"], "&quot;": [], "&amp;": [],
    };
    for (const [query, ids] of Object.entries(finds)) {
      const scanned = searchMessages(query, 40);
      expect(scanned.map((hit) => hit.messageId), query).toEqual(ids);
      expect(reading((db, index) => searchMessagesOn(db, query, 40, undefined, { index })), query).toEqual(scanned);
    }
  });

  it("finds a verdict added after its question was indexed and forgets a replaced verdict", async () => {
    const question = line("question", "@all Choose a route", { role: "user", council: { seats: [] } });
    insertMessage("room", question);
    fill(BLOCK_ROWS);
    await indexChats();
    const decide = (reason: string) => updateMessage("room", { ...question, council: { seats: [], verdict: { decision: "North", reason, agree: [] } } });
    decide("Juniper trail");
    expect(messageDatabase().prepare("SELECT stamp FROM search_blocks WHERE block = 0").get()).toBeUndefined();
    const indexed = (q: string) => reading((db, index) => searchMessagesOn(db, q, 10, undefined, { index }));
    expect(indexed("juniper")).toMatchObject([{ messageId: "question" }]);
    await indexChats();
    decide("Hawthorn trail");
    expect(indexed("juniper")).toEqual([]);
    expect(indexed("hawthorn")).toMatchObject([{ messageId: "question" }]);
  });

  it("repairs only the old blocks with council questions and tracks later changes after restart", async () => {
    const question = line("question", "@all Choose a route", { role: "user", council: { seats: [] } });
    insertMessage("room", question);
    fill(2 * BLOCK_ROWS);
    await indexChats();
    const stamps = () => messageDatabase().prepare("SELECT block, stamp FROM search_blocks ORDER BY block").all();
    const before = stamps();
    expect(before).toHaveLength(2);
    messageDatabase().exec(`DROP TRIGGER search_block_update;
      CREATE TRIGGER search_block_update AFTER UPDATE OF text ON messages WHEN old.text IS NOT new.text BEGIN
        DELETE FROM search_blocks WHERE block = old.rowid >> 12;
      END;`);
    updateMessage("room", { ...question, council: { seats: [], verdict: { decision: "North", reason: "Juniper trail", agree: [] } } });
    expect(stamps()).toEqual(before);
    closeMessageDb();
    expect(stamps()).toEqual([before[1]]);
    await indexChats();
    const repaired = stamps();
    expect(repaired).toHaveLength(2);
    expect(repaired[1]).toEqual(before[1]);
    closeMessageDb();
    expect(stamps()).toEqual(repaired);
    expect(reading((db, index) => searchMessagesOn(db, "juniper", 10, undefined, { index }))).toMatchObject([{ messageId: "question" }]);
    updateMessage("room", question);
    expect(stamps()).toEqual([before[1]]);
  });

  it("invalidates a block when only the summary flag changes", async () => {
    const row = line("reply", "Juniper trail");
    insertMessage("chat", row);
    fill(BLOCK_ROWS);
    await indexChats();
    updateMessage("chat", { ...row, summarized: true });
    expect(messageDatabase().prepare("SELECT stamp FROM search_blocks WHERE block = 0").get()).toBeUndefined();
    expect(await search("juniper")).toEqual([]);
  });

  async function home() {
    insertMessage("secret-chat", line("s1", `the key is ${secret} here`));
    insertMessage("secret-chat", line("s2", "a tool ran", { kind: "activity", tool: { name: "Bash", ok: true, summary: "ls" } } as Partial<Message>));
    fill(BLOCK_ROWS + 10);
    await indexChats();
    expect(builtBlocks()).toEqual([0]);
    const bytes = readFileSync(FILE());
    expect(bytes.includes(storedKey(secret))).toBe(true);
    expect(bytes.includes("secret-chat")).toBe(true);
  }

  const goneFromDisk = async () => {
    await searchWiped();
    const bytes = readFileSync(FILE());
    expect(bytes.includes(storedKey(secret))).toBe(false);
    expect(bytes.includes("secret-chat")).toBe(false);
    expect(readdirSync(DATA_DIR).filter((name) => name.startsWith("search-index"))).toEqual(["search-index.db"]);
  };

  it("clears a deleted chat without dropping any index pages on the server thread", async () => {
    await home();
    const calls = vi.spyOn(DatabaseSync.prototype, "exec");
    deleteThread("secret-chat");
    await goneFromDisk();
    expect(calls.mock.calls.filter(([sql]) => sql.includes("DROP TABLE IF EXISTS b"))).toHaveLength(0);
  });

  it("waits for the outer import to commit before asking the worker to erase", async () => {
    await home();
    const db = messageDatabase();
    const sent = vi.spyOn(Worker.prototype, "postMessage");
    db.exec("BEGIN IMMEDIATE");
    try {
      deleteThread("secret-chat");
      await written();
      expect.soft(sent.mock.calls.filter(([request]) => request.cleanup)).toHaveLength(0);
    } finally {
      db.exec("COMMIT");
    }
    await goneFromDisk();
  });

  it("clears an unstamped block left by a crash before the next deletion", async () => {
    await home();
    const file = messageDbFile();
    closeMessageDb();
    const peer = new DatabaseSync(file);
    try {
      peer.exec("DELETE FROM messages WHERE thread_id = 'filler' AND rowid = 3");
    } finally {
      peer.close();
    }
    expect(builtBlocks()).toEqual([0]);
    deleteThread("secret-chat");
    await goneFromDisk();
  });

  it.each(["bot", "sync", "group"])("publishes a %s deletion and later changes even if cleanup fails", async (kind) => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({}, { seedMessages: false });
    const group = store.createGroup("Team", [bot.id]);
    const threadId = kind === "group" ? group.threadId : bot.threadId;
    store.createGroupTask(group.id);
    store.createTask(bot.id);
    store.appendMessage(threadId, { role: "user", kind: "text", text: secret });
    fill(BLOCK_ROWS);
    await indexChats();
    expect(builtBlocks()).toEqual([0]);
    const send = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
      if (request.cleanup) throw new Error("worker gone");
      send.call(this, request, transfer);
    });
    const notice = vi.fn();
    store.onChange((change) => {
      if (change.type === (kind === "group" ? "group" : "bot")) notice();
    });
    if (kind === "group") store.deleteGroupTask(group.id, threadId);
    else if (kind === "sync") store.removeSyncedTask(bot.id, threadId);
    else store.deleteTask(bot.id, threadId);
    expect.soft(notice).toHaveBeenCalledOnce();
    await expect(searchWiped()).rejects.toThrow("worker gone");
    if (kind === "group") {
      store.patchGroup(group.id, { name: "Renamed" });
      store.patchGroup(group.id, { unread: true });
    } else {
      store.patchBot(bot.id, { name: "Renamed" });
      store.patchBot(bot.id, { unread: true });
    }
    store.flushSaves();
    expect(notice).toHaveBeenCalledTimes(3);
  });

  it("publishes the task removal and the next rename when the index file cannot be cleared", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const bot = store.createBot({ name: "Ada" }, { seedMessages: false });
    const threadId = bot.threadId;
    store.createTask(bot.id);
    store.appendMessage(threadId, { role: "user", kind: "text", text: secret });
    fill(BLOCK_ROWS);
    await indexChats();
    expect(builtBlocks()).toEqual([0]);
    renameSync(FILE(), FILE() + ".aside");
    mkdirSync(FILE());
    const seen: string[] = [];
    store.onChange((change) => {
      if (change.type === "bot") seen.push(change.botId);
    });
    try {
      store.deleteTask(bot.id, threadId);
      await expect(searchWiped()).rejects.toThrow();
      expect(seen).toEqual([bot.id]);
    } finally {
      rmdirSync(FILE());
      renameSync(FILE() + ".aside", FILE());
    }
    store.patchBot(bot.id, { name: "Grace" });
    expect(seen).toEqual([bot.id, bot.id]);
  });

  it("omits deleted words while the cleanup reader has not answered", async () => {
    await home();
    const send = Worker.prototype.postMessage;
    const blocked = new Promise<() => void>((resolve) => {
      vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
        if (request.cleanup) return resolve(() => send.call(this, request, transfer));
        send.call(this, request, transfer);
      });
    });
    deleteThread("secret-chat");
    const release = await blocked;
    try {
      expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(true);
      expect(reading((db, index) => searchMessagesOn(db, secret, 1, undefined, { index }))).toEqual([]);
      expect(await search(secret)).toEqual([]);
    } finally {
      release();
      await searchWiped();
    }
  });

  it("clears a deletion on restart when cleanup never ran", async () => {
    await home();
    const send = Worker.prototype.postMessage;
    const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
      if (request.cleanup) throw new Error("worker gone");
      send.call(this, request, transfer);
    });
    deleteThread("secret-chat");
    await expect(searchWiped()).rejects.toThrow("worker gone");
    post.mockRestore();
    expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(true);
    closeMessageDb();
    messageDatabase();
    await goneFromDisk();
  });

  it("clears a failed block on the next deletion even when its stamp is already gone", async () => {
    insertMessage("other", line("other", "something else"));
    await home();
    const send = Worker.prototype.postMessage;
    const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
      if (request.cleanup) throw new Error("worker gone");
      send.call(this, request, transfer);
    });
    deleteThread("other");
    await expect(searchWiped()).rejects.toThrow("worker gone");
    post.mockRestore();
    deleteThread("secret-chat");
    await goneFromDisk();
  });

  it("finishes a failed sweep when the next deleted chat was empty", async () => {
    await home();
    const send = Worker.prototype.postMessage;
    const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
      if (request.cleanup) throw new Error("worker gone");
      send.call(this, request, transfer);
    });
    deleteThread("secret-chat");
    await expect(searchWiped()).rejects.toThrow("worker gone");
    post.mockRestore();
    deleteThread("empty");
    await goneFromDisk();
  });

  it.each<[string, () => void]>([
    ["a deleted line", () => void messageDatabase().prepare("DELETE FROM messages WHERE id = 's1'").run()],
    ["a deleted chat", () => deleteThread("secret-chat")],
    ["a key taken out of a line", () => updateMessage("secret-chat", line("s1", "the key is [removed] here"))],
    ["a line another PC changed", () => void applySyncedRows("secret-chat", [line("s1", "the key is [removed] here")])],
    ["a line saved again under its id", () => insertMessage("secret-chat", line("s1", "the key is [removed] here"))],
  ])("%s is gone from the file at once", async (_name, change) => {
    await home();
    change();
    await goneFromDisk();
    expect(await search(secret)).toEqual([]);
    await indexChats();
    expect(builtBlocks()).toEqual([0]);
    expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(false);
  });

  it("follows a line saved unchanged across a block boundary and forgets its old words", async () => {
    const middle = line("b", secret, { parentId: "a" });
    applySyncedRows("chat", [line("a", "first", { parentId: null }), middle, line("c", "last", { parentId: "b" })], "c");
    fill(BLOCK_ROWS);
    await indexChats();
    insertMessage("chat", middle);
    const ids = ["a", "b", "c"];
    const path = reading((db, index) => index.onPath("chat", "c", ids) ?? [...activePathIdsOn(db, "chat", "c")]);
    expect.soft(path.sort()).toEqual(ids);
    updateMessage("chat", { ...middle, text: "removed" });
    await searchWiped();
    closeMessageDb();
    await indexChats();
    expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(false);
  });

  it("forgets a deleted chat while another reader still holds the index", async () => {
    await home();
    const reader = new DatabaseSync(FILE(), { readOnly: true });
    try {
      reader.exec("BEGIN; SELECT * FROM blocks");
      deleteThread("secret-chat");
      await vi.waitFor(() => expect(builtBlocks()).toEqual([]));
    } finally {
      reader.close();
    }
    await vi.waitFor(goneFromDisk);
  });

  it("clears a blocked deletion when the search ends with the reader still open", async () => {
    await home();
    const reader = new DatabaseSync(FILE(), { readOnly: true });
    try {
      reader.exec("BEGIN; SELECT * FROM blocks");
      const send = Worker.prototype.postMessage;
      const sweeps: Promise<void>[] = [];
      const blocked = new Promise<void>((resolve) => {
        vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
          if (request.cleanup) sweeps.push(new Promise<void>((done) => this.once("message", () => { done(); resolve(); })));
          if (request.search) this.once("message", () => reader.exec("COMMIT"));
          send.call(this, request, transfer);
        });
      });
      deleteThread("secret-chat");
      deleteThread("filler");
      const said = vi.fn();
      const acknowledged = searchWiped()!.then(said, () => false);
      await blocked;
      expect(said).not.toHaveBeenCalled();
      expect(builtBlocks()).toEqual([]);
      expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(true);
      expect(await search(secret)).toEqual([]);
      expect(sweeps).toHaveLength(2);
      await sweeps[1];
      await acknowledged;
      expect(said).toHaveBeenCalledOnce();
      expect(searchWiped()).toBeUndefined();
      expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(false);
      expect(readFileSync(FILE()).includes("secret-chat")).toBe(false);
      const wal = `${FILE()}-wal`;
      expect(existsSync(wal) && readFileSync(wal).length > 0).toBe(false);
    } finally {
      reader.close();
    }
  });

  it.each(["ended", "failed"])("waits for a deletion's second sweep when the first has %s", async (first) => {
    await home();
    const send = Worker.prototype.postMessage;
    const sweeps: Array<(result?: string) => Promise<void>> = [];
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request, transfer) {
      if (!request.cleanup) return send.call(this, request, transfer);
      sweeps.push((result) => new Promise((answered) => {
        this.on("message", ({ id }) => { if (id === request.id) answered(); });
        if (result === "failed") this.emit("message", { id: request.id, error: "database is locked" });
        else send.call(this, request, transfer);
      }));
    });
    deleteThread("secret-chat");
    await vi.waitFor(() => expect(sweeps).toHaveLength(1));
    deleteThread("filler");
    await vi.waitFor(() => expect(sweeps).toHaveLength(2));
    const said = vi.fn();
    const wiped = searchWiped()!.then(said, said);
    await sweeps[0]!(first);
    await written();
    expect(said).not.toHaveBeenCalled();
    await sweeps[1]!();
    await wiped;
    expect(searchWiped()).toBeUndefined();
  });

  it("clears a deleted chat after an index writer releases the file without another search", async () => {
    await home();
    const writer = new DatabaseSync(FILE());
    try {
      writer.exec("BEGIN IMMEDIATE");
      deleteThread("secret-chat");
      await written();
      expect(reading((db, index) => searchMessagesOn(db, secret, 1, undefined, { index }))).toEqual([]);
    } finally {
      writer.close();
    }
    await vi.waitFor(goneFromDisk);
  });

  it("sends a search to a different worker from the one filling a block", async () => {
    const sent = vi.spyOn(Worker.prototype, "postMessage");
    await home();
    expect(await search(secret)).toHaveLength(1);
    const worker = (kind: string) => sent.mock.contexts[sent.mock.calls.findIndex(([request]) => kind in request)];
    expect(worker("index")).toBeDefined();
    expect(worker("search")).toBeDefined();
    expect(worker("search")).not.toBe(worker("index"));
  });

  it("keeps an indexed block when another PC sends the same page again", async () => {
    await home();
    expect(applySyncedRows("secret-chat", [line("s1", `the key is ${secret} here`)])).toBe(0);
    await written();
    expect(builtBlocks()).toEqual([0]);
  });

  it("keeps a block when a change touches nothing a search reads", async () => {
    await home();
    updateMessage("secret-chat", { ...line("s1", `the key is ${secret} here`), reactions: ["👍"] } as unknown as Message);
    insertMessage("other", line("new", "a new line"));
    await written();
    expect(builtBlocks()).toEqual([0]);
    expect(await search(secret)).toEqual([`the key is ${secret} here`]);
    expect(await search("a new line")).toEqual(["a new line"]);
  });

  it("does not keep a block whose row changed while it was read", async () => {
    insertMessage("secret-chat", line("s1", `the key is ${secret} here`));
    fill(BLOCK_ROWS + 10);
    const index = openSearchIndex(FILE());
    try {
      stampSearchBlock(0, "one");
      const rows = searchBlockRows(messageDatabase(), 0);
      deleteThread("secret-chat");
      addSearchBlock(index, 0, "one", rows);
      expect(sweepSearchIndex(index, messageDatabase())).toEqual([0]);
    } finally {
      index.close();
    }
    expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(false);
  });

  it("forgets what an older version changed, which knows no index", async () => {
    await home();
    closeMessageDb();
    // its own handle has no function of ours: the triggers must work without one
    const older = new DatabaseSync(messageDbFile());
    older.prepare("DELETE FROM messages WHERE id = 's1'").run();
    older.prepare("INSERT OR REPLACE INTO messages (thread_id, id, at, role, kind, text, json) VALUES ('older', 'o1', 5, 'bot', 'text', 'from before', '{\"id\":\"o1\"}')").run();
    older.close();
    expect(await search(secret)).toEqual([]);
    expect(await search("from before")).toEqual(["from before"]);
    await indexChats();
    expect(readFileSync(FILE()).includes(storedKey(secret))).toBe(false);
    expect(builtBlocks()).toEqual([0]);
  });

  it.each<[string, () => void]>([
    ["deleted", () => rmSync(FILE())],
    ["not a database", () => writeFileSync(FILE(), "nonsense".repeat(4_000))],
    ["cut short", () => truncateSync(FILE(), 3 * 4096)],
    ["overwritten inside", () => {
      const bytes = readFileSync(FILE());
      writeFileSync(FILE(), bytes.fill(0xa5, 4096));
    }],
    ["of another format", () => {
      const db = new DatabaseSync(FILE());
      db.exec("PRAGMA user_version = 99");
      db.close();
    }],
  ])("searches and builds again when its file is %s", async (_name, harm) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await home();
    harm();
    expect(await search(secret)).toEqual([`the key is ${secret} here`]);
    // the search started this one
    await indexChats();
    expect(builtBlocks()).toEqual([0]);
    expect(await search(secret)).toEqual([`the key is ${secret} here`]);
  });

  it("stays out of the backups", async () => {
    await home();
    const dir = join(DATA_DIR, "..", "search-index-backups");
    removeTestData(dir);
    try {
      await writeBackup({ dataDir: DATA_DIR, dir, syncFolders: [], maxBytes: 1e9, pauseMs: 0 });
      const files = readdirSync(dir, { recursive: true }).map(String);
      expect(files.some((name) => name.endsWith(".jsonl.gz"))).toBe(true);
      expect(files.filter((name) => name.includes("search-index"))).toEqual([]);
    } finally {
      removeTestData(dir);
    }
  });

  it("makes no file for chats of less than a block", async () => {
    insertMessage("small", line("one", "a short chat"));
    expect(await search("short")).toEqual(["a short chat"]);
    await indexChats();
    expect(existsSync(FILE())).toBe(false);
  });
});
