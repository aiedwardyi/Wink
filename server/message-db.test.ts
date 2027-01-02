// SQLite message-store contract: per-mutation persistence, one-time legacy
// import, deletion, and the LIKE search used by /api/search.
import { once } from "node:events";
import fs, { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue, StatementSync } from "node:sqlite";
import threads, { Worker } from "node:worker_threads";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import {
  applySyncedRows,
  ASK_BATCH,
  closeMessageDb,
  deleteThread,
  insertMessage,
  lastMessageAt,
  listRowsOn,
  messageDatabase,
  messageDbFile,
  notesBack,
  notesSinceOn,
  readThread,
  replaceThread,
  roomAskRows,
  roomSlotOn,
  roomSlotTail,
  scanThreadRows,
  searchBlockRows,
  searchHaystack,
  searchMessages,
  searchMessagesOn,
  searchWiped,
  sentFileIdsOn,
  setActiveLeaf,
  stampSearchBlock,
  onStoredPath,
  storedWindow,
  threadVersion,
  updateMessage,
  withMessageTransaction,
} from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import type { ModelSelection } from "./contracts.ts";
import { removeTestData } from "./testing/test-home.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const legacy = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);
const msg = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id,
  role: "user",
  kind: "text",
  text,
  at: Date.now(),
  ...extra,
});

describe("message-db", () => {
  beforeEach(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("batches plain replies and steps and reads the same slots as a fresh list between batches", () => {
    const db = messageDatabase();
    const keys = () => db.prepare("SELECT thread_id, key, position FROM lookup_rows ORDER BY position, key").all();
    const check = () => {
      const actual = keys();
      db.exec("SAVEPOINT rebuild; DELETE FROM lookup_rows");
      try {
        const last = Number(db.prepare("SELECT max(rowid) AS n FROM messages").get()!.n);
        const { rows } = listRowsOn(db, { fill: "lookup_rows", last });
        db.prepare("INSERT INTO lookup_rows SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)").run(rows);
        const completed = last - last % ASK_BATCH;
        const expected = keys().filter((row) => row.key !== "slot:" || Number(row.position) <= completed);
        expect(actual.filter((row) => row.key !== "slot:" || Number(row.position) <= completed)).toEqual(expected);
      } finally {
        db.exec("ROLLBACK TO rebuild; RELEASE rebuild");
      }
      for (const chat of ["a", "b"]) {
        for (const slot of [chat, "room-reply-side"]) expect(roomSlotTail(chat, slot)).toEqual(roomSlotOn(db, chat, slot));
      }
    };
    const add = (i: number) => insertMessage(i % 2 ? "a" : "b", msg(String(i), "plain", { role: "bot", kind: i % 3 ? "text" : "activity" }));
    for (let i = 1; i < ASK_BATCH; i++) add(i);
    expect(keys()).toEqual([]);
    check();
    add(ASK_BATCH);
    expect(keys()).toHaveLength(ASK_BATCH);
    check();
    insertMessage("a", msg("reply", "aside", { role: "bot", roomReplyId: "side" }));
    insertMessage("a", msg("file", "[file](x)", { role: "bot", roomEntryId: "entry" }));
    expect(keys().slice(-3).map((row) => row.key)).toEqual(["entry", "link", "slot:"]);
    add(ASK_BATCH + 3);
    check();
    updateMessage("a", msg("file", "edited", { role: "bot", roomReplyId: "side" }));
    db.prepare("DELETE FROM messages WHERE id = 'reply'").run();
    check();
    closeMessageDb();
    expect(roomSlotTail("a", "a")?.[0]?.id).toBe(String(ASK_BATCH + 3));
  });

  it("only checks imported rows for changes to questions once a room has cached some", () => {
    const db = messageDatabase();
    const watchers = () => db.prepare("SELECT name FROM sqlite_temp_schema WHERE name IN ('room_ask_insert', 'room_entry_insert')").all();
    replaceThread("room", [msg("a", "first")], "a");
    expect(watchers()).toEqual([]);
    const read = vi.fn(() => [msg("q", "question")]);
    roomAskRows("room", read);
    roomAskRows("room", read);
    expect(read).toHaveBeenCalledTimes(1);
    insertMessage("room", msg("a", "replaced", { role: "bot" }));
    roomAskRows("room", read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps a step that reused the position of a side reply", () => {
    const main = msg("main", "working", { role: "bot", kind: "activity" });
    const side = { ...main, id: "reply", roomReplyId: "side" };
    replaceThread("room", [side], side.id);
    insertMessage("room", side);
    replaceThread("room", [main, side], side.id);
    expect(roomSlotTail("room", "room")).toEqual([main]);
  });

  it("moves an existing list to batched saves without losing a partial page", () => {
    const db = messageDatabase();
    insertMessage("room", msg("typed", "start"));
    db.exec(`
      DROP TABLE lookup_replies;
      DROP TRIGGER lookup_insert;
      CREATE TRIGGER lookup_insert AFTER INSERT ON messages WHEN new.role <> 'user' OR new.kind <> 'text' BEGIN
        INSERT INTO lookup_rows VALUES (new.thread_id, 'slot:', new.rowid);
      END;
      DROP TRIGGER lookup_batch;
      CREATE TRIGGER lookup_batch AFTER INSERT ON messages WHEN new.rowid % ${ASK_BATCH} = 0 BEGIN
        INSERT INTO lookup_rows SELECT thread_id, 'slot:', rowid FROM messages WHERE role = 'user' AND kind = 'text';
      END;
    `);
    closeMessageDb();
    insertMessage("room", msg("bot", "next", { role: "bot" }));
    const current = messageDatabase();
    expect(current.prepare("SELECT * FROM lookup_rows").all()).toEqual([]);
    expect(roomSlotTail("room", "room")?.[0]?.id).toBe("bot");
    for (let i = 2; i < ASK_BATCH; i++) insertMessage("other", msg(String(i), "text"));
    expect(current.prepare("SELECT position FROM lookup_rows WHERE thread_id = 'room'").all()).toEqual([{ position: 1 }, { position: 2 }]);
  });

  it("rereads a room's questions once the entry one of them quotes arrives", () => {
    const card = msg("card", "", { role: "bot", kind: "options", turnLineId: "entry-1", card: { askUser: true, staysOpen: true, title: "Pick", subtitle: "", options: ["Yes"] } });
    insertMessage("room", card);
    const read = vi.fn(() => [card]);
    roomAskRows("room", read);
    roomAskRows("room", read);
    expect(read).toHaveBeenCalledOnce();
    insertMessage("room", msg("entry-1", "go", { role: "bot", roomEntryId: "entry-1" }));
    roomAskRows("room", read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("moves a long log on a worker, never inside a commit", async () => {
    const log = () => messageDatabase().prepare("PRAGMA wal_checkpoint(NOOP)").get()!;
    for (let i = 0; i < 200; i++) insertMessage("t1", msg(`m${i}`, "x".repeat(100_000)));
    expect(Number(log().log)).toBeGreaterThan(4_000);
    expect(log().checkpointed).toBe(0);
    await vi.waitFor(() => expect(log().checkpointed).toBe(log().log), { timeout: 20_000 });
    insertMessage("t1", msg("next", "the log starts over"));
    expect(Number(log().log)).toBeLessThan(100);
    expect(readThread("t1", legacy("t1")).messages).toHaveLength(201);
  });

  it("lives on when no worker can start for its log, and tries again with more to move", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const start = vi.spyOn(threads, "Worker").mockImplementation(function () { throw new Error("no memory for a thread"); });
    syncBuiltinESMExports();
    const write = (chat: string) => { for (let i = 0; i < 400; i++) insertMessage(chat, msg(`m${i}`, "x".repeat(100_000))); };
    try {
      write("t1");
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      start.mockRestore();
      syncBuiltinESMExports();
      write("t2");
      await vi.waitFor(() => expect(messageDatabase().prepare("PRAGMA wal_checkpoint(NOOP)").get()!.checkpointed).toBeGreaterThan(4_000), { timeout: 20_000 });
      const from = performance.now();
      closeMessageDb();
      expect(performance.now() - from).toBeLessThan(2_000);
    } finally {
      start.mockRestore();
      syncBuiltinESMExports();
      warn.mockRestore();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("lets go of the file at a close while a worker moves its log", async () => {
    for (let i = 0; i < 600; i++) insertMessage("t1", msg(`m${i}`, "x".repeat(30_000)));
    await new Promise((resolve) => setImmediate(resolve));
    closeMessageDb();
    rmSync(messageDbFile());
  });

  it("persists inserts, updates, and the active leaf across a reopen", () => {
    insertMessage("t1", msg("m1", "hello"));
    insertMessage("t1", msg("m2", "world"));
    setActiveLeaf("t1", "m2");
    updateMessage("t1", msg("m1", "hello, edited"));

    closeMessageDb(); // simulate a restart
    const thread = readThread("t1", legacy("t1"));
    expect(thread.messages.map((m) => m.text)).toEqual(["hello, edited", "world"]);
    expect(thread.activeLeafId).toBe("m2");
  });

  it("waits for another holder of the file while it opens, and never on a save", async () => {
    messageDatabase();
    closeMessageDb();
    const hold = (sql: string, ms: number) => new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      const db = new (require("node:sqlite").DatabaseSync)(workerData);
      db.exec(${JSON.stringify(sql)});
      parentPort.postMessage("holds");
      setTimeout(() => db.close(), ${ms});`, { eval: true, workerData: messageDbFile() });
    const closing = hold("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE", 300);
    const closed = once(closing, "exit");
    await once(closing, "message");
    insertMessage("t1", msg("m1", "hello"));
    await closed;
    const writing = hold("BEGIN IMMEDIATE", 1_500);
    const wrote = once(writing, "exit");
    await once(writing, "message");
    const from = performance.now();
    expect(() => insertMessage("t1", msg("m2", "world"))).toThrow(/locked/);
    expect(performance.now() - from).toBeLessThan(1_000);
    await wrote;
    insertMessage("t1", msg("m2", "world"));
  });

  it("loads a chat in order without keeping a second array of raw rows", () => {
    const messages = [msg("a", "one", { at: 2 }), msg("b", "two", { at: 1 })];
    replaceThread("warm", messages, "a");
    const all = vi.spyOn(StatementSync.prototype, "all");
    try {
      expect(readThread("warm", legacy("warm"))).toEqual({
        messages, activeLeafId: "a", chars: messages.reduce((n, row) => n + JSON.stringify(row).length, 0),
      });
      expect(all).not.toHaveBeenCalled();
    } finally {
      all.mockRestore();
    }
  });

  it.each(["insert", "update", "sync", "replace", "legacy"])("tool detail safety scrubs a %s write before SQLite", (action) => {
    const row = msg("private", "unchanged", { tool: { name: "Edit", detail: { input: "cert.pem", diff: ["+PartialPrivateBody987654321"] } } });
    if (action === "insert") insertMessage("private", row);
    else if (action === "update") {
      insertMessage("private", { ...row, tool: undefined });
      updateMessage("private", row);
    } else if (action === "sync") applySyncedRows("private", [row]);
    else if (action === "replace") replaceThread("private", [row], row.id);
    else {
      writeFileSync(legacy("private"), JSON.stringify([row]));
      readThread("private", legacy("private"));
    }
    expect(JSON.stringify(messageDatabase().prepare("SELECT json FROM messages").all())).not.toContain("PartialPrivateBody");
    expect(readThread("private", legacy("private")).messages[0]).toMatchObject({ text: "unchanged", tool: { detail: { input: "cert.pem", outputHidden: true } } });
  });

  it("tool detail safety scrubs older SQLite rows for reads and scans", () => {
    const row = msg("old", "unchanged", { tool: { name: "Bash", detail: { output: ["Cookie: session=OldBoundaryCanary987654321"] } } });
    messageDatabase().prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run("old", row.id, row.at, row.role, row.kind, row.text ?? null, JSON.stringify(row));
    expect(JSON.stringify(readThread("old", legacy("old")))).not.toContain("OldBoundaryCanary");
    expect(JSON.stringify(scanThreadRows("old"))).not.toContain("OldBoundaryCanary");
  });

  it("pages rows without moving an edited row or touching unchanged rows", () => {
    const messages = [msg("a", "one"), msg("b", "two"), msg("c", "three")];
    expect(applySyncedRows("paged", messages, "c")).toBe(4);
    const first = scanThreadRows("paged", 0, 2);
    expect(first.messages.map((row) => row.id)).toEqual(["a", "b"]);
    expect(applySyncedRows("paged", messages, "c")).toBe(0);
    expect(applySyncedRows("paged", [{ ...messages[0], text: "edited" }])).toBe(1);
    const second = scanThreadRows("paged", first.cursor, 2);
    expect(second.messages.map((row) => row.id)).toEqual(["c"]);
    expect(scanThreadRows("paged", second.cursor).messages).toEqual([]);
    expect(scanThreadRows("paged").messages.map((row) => row.text)).toEqual(["edited", "two", "three"]);
  });

  it("rolls row and branch changes back with the outbox transaction", () => {
    applySyncedRows("atomic", [msg("a", "original")], "a");
    expect(() => withMessageTransaction((database) => {
      applySyncedRows("atomic", [msg("a", "edited"), msg("b", "new")], "b", database);
      throw new Error("outbox failed");
    })).toThrow("outbox failed");
    expect(readThread("atomic", legacy("atomic"))).toMatchObject({ messages: [{ id: "a", text: "original" }], activeLeafId: "a" });
  });

  it("rejects unbounded scan pages", () => {
    expect(() => scanThreadRows("t", -1)).toThrow("Invalid thread scan page");
    expect(() => scanThreadRows("t", 0, 1025)).toThrow("Invalid thread scan page");
  });

  it("imports a legacy JSON thread file exactly once", () => {
    writeFileSync(
      legacy("t2"),
      JSON.stringify({ activeLeafId: "b", messages: [msg("a", "from json"), msg("b", "second")] }),
    );
    const imported = readThread("t2", legacy("t2"));
    expect(imported.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(imported.activeLeafId).toBe("b");
    // the file was renamed so wiped rows can never resurrect stale data
    expect(existsSync(legacy("t2"))).toBe(false);
    expect(existsSync(`${legacy("t2")}.imported`)).toBe(true);

    deleteThread("t2");
    expect(readThread("t2", legacy("t2")).messages).toEqual([]);
  });

  it("imports a pre-branching flat array file", () => {
    writeFileSync(legacy("t3"), JSON.stringify([msg("a", "one"), msg("b", "two")]));
    const imported = readThread("t3", legacy("t3"));
    expect(imported.messages).toHaveLength(2);
    expect(imported.activeLeafId).toBeNull(); // Store derives the tail
  });

  it("migrates known legacy transcripts at Store startup so search sees unopened tasks", () => {
    const initial = new Store(selection);
    const bot = initial.createBot({}, { seedMessages: false });
    closeMessageDb();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(DATA_DIR, `messages.db${suffix}`), { force: true });
    writeFileSync(legacy(bot.threadId), JSON.stringify([msg("old", "find this unopened legacy conversation")]));

    new Store(selection);
    expect(searchMessages("unopened legacy")).toMatchObject([{ threadId: bot.threadId, messageId: "old" }]);
    expect(existsSync(`${legacy(bot.threadId)}.imported`)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("POSIX: stores transcripts with owner-only permissions", () => {
    insertMessage("private", msg("m1", "secret"));
    expect(statSync(join(DATA_DIR, "messages.db")).mode & 0o777).toBe(0o600);
  });

  it("round-trips a summarized bot message, including a room sender", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const direct = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Checking the logs.",
      summarized: true,
    });
    const room = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: "Package is ready.",
      summarized: true,
      from: { botId: "scout", name: "Scout", color: "blue" },
    });
    const plain = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "All clear." });

    closeMessageDb();
    const loaded = new Store(selection).messagesFor(bot.threadId);
    expect(loaded.find((message) => message.id === direct.id)).toMatchObject({ summarized: true, text: "Checking the logs." });
    expect(loaded.find((message) => message.id === room.id)).toMatchObject({
      summarized: true,
      text: "Package is ready.",
      from: { name: "Scout" },
    });
    expect(loaded.find((message) => message.id === plain.id)?.summarized).toBeUndefined();
  });

  it("round-trips unknown future compaction versions without deleting them", () => {
    const future = {
      ...msg("future", ""),
      role: "bot" as const,
      kind: "compaction" as const,
      compaction: { v: 99, summary: "newer data", preserve: { all: true } },
    };
    insertMessage("future-thread", future);
    setActiveLeaf("future-thread", future.id);

    closeMessageDb();
    const loaded = readThread("future-thread", legacy("future-thread"));
    expect(loaded.messages).toEqual([future]);
    expect(loaded.activeLeafId).toBe(future.id);
  });

  it("finds a thread's newest message from an index, never a scan of its rows", () => {
    const plan = messageDatabase().prepare("EXPLAIN QUERY PLAN SELECT MAX(at) AS at FROM messages WHERE thread_id = ?").all("t1");
    expect(JSON.stringify(plan)).toContain("COVERING INDEX");
  });

  it("reads notes since a time newest inserted first, as a filtered notesBack reads them", () => {
    [500, 300, 300, 700, 100, 300, 900, 200].forEach((at, n) => insertMessage("t", msg(`n${n}`, `note ${n}`, { role: "bot", kind: "note", at })));
    insertMessage("t", msg("text", "not a note", { at: 300 }));
    insertMessage("other", msg("elsewhere", "other chat", { role: "bot", kind: "note", at: 300 }));
    for (const cutoff of [0, 100, 299, 300, 301, 900, 901])
      expect([...notesSinceOn(messageDatabase(), "t", cutoff)].map((m) => m.id), `since ${cutoff}`).toEqual([...notesBack("t")].filter((m) => m.at >= cutoff).map((m) => m.id));
  });

  it("reads the lines a person sent with a file since a time, in the order they were stored", () => {
    const file = '<attached-file path="C:\\pics\\cat.png" name="cat.png" size="3" />';
    [100, 300, 200].forEach((at) => insertMessage("t", msg(`sent-${at}`, file, { at })));
    insertMessage("t", msg("words", "no file", { at: 300 }));
    insertMessage("t", msg("bot", file, { role: "bot", at: 300 }));
    insertMessage("other", msg("elsewhere", file, { at: 300 }));
    expect(sentFileIdsOn(messageDatabase(), "t", 100)).toEqual(["sent-300", "sent-200"]);
  });

  it("finds handed mail at boot from an index, never a scan of every row", () => {
    const plan = messageDatabase().prepare("EXPLAIN QUERY PLAN SELECT thread_id, id, json FROM messages WHERE json_extract(json, '$.comm.read.state') = 'handed'").all();
    expect(plan.map((row) => row.detail)).toEqual(["SCAN messages USING INDEX messages_handed"]);
  });

  it("deleteThread removes rows and state", () => {
    insertMessage("t4", msg("m1", "gone soon"));
    setActiveLeaf("t4", "m1");
    deleteThread("t4");
    const thread = readThread("t4", legacy("t4"));
    expect(thread.messages).toEqual([]);
    expect(thread.activeLeafId).toBeNull();
  });

  it("a thread deleted and re-created on the same rowid never repeats its version", () => {
    insertMessage("t4", msg("m1", "first"));
    const first = threadVersion("t4");
    deleteThread("t4");
    insertMessage("t4", msg("m1", "back"));
    expect(threadVersion("t4")?.split(":").at(-2)).toBe(first?.split(":").at(-2));
    expect(threadVersion("t4")).not.toBe(first);
  });

  it("shows the caption and file name in a file search", () => {
    const tag = '<attached-file path="C:\\Temp\\attachments\\b290883e.txt" name="cups.txt" size="20" type="text/plain" />';
    insertMessage("picnic", msg("basket", `Picnic basket\n${tag}`));
    const hits = searchMessages("cups.txt");
    expect(hits).toHaveLength(1);
    const { snippet, matchStart, matchLength } = hits[0]!;
    expect(snippet.slice(matchStart, matchStart + matchLength)).toBe("cups.txt");
    expect(snippet).toContain("Picnic basket");
    expect(snippet).not.toMatch(/attached-file|b290883e|path=|size=/);
  });

  const stored = (name: string) => `C:\\Users\\user\\.orbit\\attachments\\${name}`;
  const file = (name: string) => `<attached-file path="${stored("b290883e.csv")}" name="${name}" size="20480" type="text/csv" />`;
  const picture = `<attached-image path="${stored("7be2a94c.png")}" />`;

  it.each([
    ["a picture without a name", `Our tent\n\n${picture}`, "tent", "Our tent"],
    ["two files on one message", `Both lists\n\n${file("guests.csv")}\n\n${file("food.csv")}`, "food", "Both lists guests.csv food.csv"],
    ["a message with only a file", file("route.csv"), "route", "route.csv"],
    ["a name with quotes and signs", file("R&amp;D &quot;Q1&quot; &lt;end&gt;.csv"), 'r&d "q1" <end>', 'R&D "Q1" <end>.csv'],
    ["a name with umlauts", file("Übersicht Küche.csv"), "übersicht kü", "Übersicht Küche.csv"],
    ["a Korean name", file("회의록 최종.csv"), "회의록", "회의록 최종.csv"],
    ["a big picture beside its smaller copy", `Sunset\n\n${picture}\n\n<attached-file path="${stored("51.jpg")}" name="IMG_2034.jpg" size="9" preview="${stored("7be2a94c.png")}" />`, "img_2034", "Sunset IMG_2034.jpg"],
    ["pasted text", '<pasted-text index="1">\nharbor list\n</pasted-text>\n\nWhich one?', "harbor", "harbor list Which one?"],
    ["pasted text that holds a tag", '<pasted-text index="1" encoding="xml">\nharbor &lt;attached-file path="b.txt" /&gt; &amp;amp;\n</pasted-text>', "harbor", 'harbor <attached-file path="b.txt" /> &amp;'],
  ])("quotes %s as its bubble draws it", (_what, text, query, snippet) => {
    insertMessage("files", msg("sent", text));
    for (const threadId of [undefined, "files"]) {
      const hits = searchMessages(query, 40, threadId, { chips: Boolean(threadId) });
      expect(hits).toMatchObject([{ messageId: "sent", snippet, matches: 1 }]);
      const { matchStart, matchLength } = hits[0]!;
      expect(hits[0]!.snippet.slice(matchStart, matchStart + matchLength).toLowerCase()).toBe(query);
    }
  });

  it("finds nothing by what stands only in a hidden tag", () => {
    insertMessage("files", msg("sent", `Both lists\n\n${file("guests.csv")}\n\n${picture}\n\n<pasted-text index="1">\nharbor\n</pasted-text>`));
    insertMessage("files", msg("bot", `Write ${file("plates.csv")}`, { role: "bot" }));
    for (const query of ["attachments", "b290883e", "attached-file", "path=", "20480", "text/csv"]) {
      expect(searchMessages(query).map((hit) => hit.messageId), query).toEqual(["bot"]);
    }
    for (const query of ["7be2a94c", "attached-image", "pasted-text", "index="]) expect(searchMessages(query), query).toEqual([]);
  });

  it("finds mixed case accents in stored chats, tool details and verdicts", () => {
    const verdict = { decision: "Äpfel", reason: "CAFÉ", agree: [] };
    insertMessage("old", msg("plain", "CAFE Apfel"));
    insertMessage("old", msg("upper", "CAFÉ ÄPFEL CAFÉ", { role: "bot" }));
    insertMessage("old", msg("lower", "café äpfel"));
    insertMessage("old", msg("vote", "@everyone", { council: { seats: [], verdict } }));
    insertMessage("old", msg("tool", "", { kind: "activity", role: "bot", tool: { name: "Bash", ok: true, summary: "ÄPFEL", detail: { output: ["CAFÉ"] } } }));
    closeMessageDb();
    for (const thread of ["old", undefined]) {
      for (const word of ["café", "CAFÉ", "äpfel", "Äpfel"]) {
        const hits = searchMessages(word, 40, thread);
        expect(hits.map(hit => hit.messageId).sort(), word).toEqual(["lower", "tool", "upper", "vote"]);
        expect(hits.find(hit => hit.messageId === "upper")?.matches).toBe(word.length === 4 ? 2 : 1);
      }
    }
    expect(searchMessages("é", 40, "old", { chips: true }).map(hit => hit.messageId).sort()).toEqual(["lower", "upper", "vote"]);
    expect(searchMessages("ä", 40, "old", { chips: true, ids: ["tool"] })).toMatchObject([{ messageId: "tool" }]);
    expect(searchMessages("CAFE")).toMatchObject([{ messageId: "plain" }]);
  });

  it("keeps letters with more than one uppercase spelling in text and file names", () => {
    const words = "STRAẞE İSTANBUL GlasKugel Å ǅ Ω ᾈ";
    insertMessage("old", msg("text", words));
    insertMessage("old", msg("file", file(words + ".csv")));
    insertMessage("old", msg("other", "STRASSE"));
    for (const thread of ["old", undefined]) {
      for (const word of ["ß", "ẞ", "İSTANBUL", "glaskugel", "å", "ǆ", "ω", "ᾀ"]) {
        expect(searchMessages(word, 40, thread).map(hit => hit.messageId).sort(), word).toEqual(["file", "text"]);
      }
    }
  });

  it("search is case-insensitive, escapes LIKE wildcards, and snips long text", () => {
    insertMessage("t5", msg("m1", "Deploy with `railway up --service workers` and verify the heartbeat"));
    insertMessage("t5", msg("m2", "totally unrelated"));
    insertMessage("t5", { ...msg("m3", "an activity chip"), kind: "activity" });
    insertMessage("t6", msg("m4", `padding start ${"x".repeat(200)} RAILWAY tail`));

    const hits = searchMessages("railway");
    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.snippet.toLowerCase().includes("railway"))).toBe(true);
    // long text gets windowed around the hit
    const long = hits.find((hit) => hit.threadId === "t6")!;
    expect(long.snippet.length).toBeLessThan(200);
    expect(long.snippet.startsWith("…")).toBe(true);

    // a literal % is a literal, not match-everything
    expect(searchMessages("%")).toHaveLength(0);
    insertMessage("t5", msg("m5", "50% done"));
    expect(searchMessages("%")).toHaveLength(1);
    expect(searchMessages("")).toEqual([]);

    // Current-chat find scopes in SQL before LIMIT, so busy transcripts in
    // other conversations cannot crowd out this thread's matches.
    expect(searchMessages("railway", 40, "t5").map((hit) => hit.threadId)).toEqual(["t5"]);
    expect(searchMessages("railway", 40, "missing")).toEqual([]);
  });

  it("finds the words of a question's written verdict on the question", () => {
    const verdict = { decision: "Cook pasta", reason: "The sunbowl is there.", agree: ["b1", "b2"] };
    insertMessage("t7", msg("q1", "@everyone What do we eat?", { council: { seats: [], verdict } }));
    insertMessage("t7", msg("q2", "@everyone And tomorrow?", { council: { seats: [] } }));
    const [hit, ...more] = searchMessages("SUNBOWL", 40, "t7");
    expect(more).toEqual([]);
    expect(hit).toMatchObject({ messageId: "q1", role: "user" });
    expect(hit!.snippet.slice(hit!.matchStart, hit!.matchStart + hit!.matchLength)).toBe("sunbowl");
    expect(searchMessages("cook pasta").map((row) => row.messageId)).toEqual(["q1"]);
    // the names of the fields are no words of the chat
    expect(searchMessages("verdict")).toEqual([]);
    expect(searchHaystack({ kind: "text", text: "What do we eat?", council: { seats: [], verdict } })).toBe("What do we eat?\nCook pasta\nThe sunbowl is there.");
  });

  it("searches the visible answer without quoting the private question in a hit", () => {
    const text = "Re: “Private orchard?”\nPlant lavender";
    const answer = msg("answer", text, { answersCard: "card" });
    insertMessage("room", answer);
    insertMessage("other", msg("typed", text));
    expect(searchMessages("orchard", 10, "room")).toEqual([]);
    expect(searchMessages("orchard").map(hit => hit.messageId)).toEqual(["typed"]);
    expect(searchMessages("lavender", 10, "room")).toMatchObject([{ messageId: "answer", snippet: "Plant lavender", matchStart: 6 }]);
    expect(searchHaystack(answer)).toBe("Plant lavender");
    expect(searchHaystack(msg("typed", text))).toBe(text);
  });

  it("repairs old answer blocks and invalidates the index when only the card link changes", async () => {
    const row = msg("answer", "Re: “Private orchard?”\nPlant lavender");
    insertMessage("room", row);
    messageDatabase().exec(`DROP TRIGGER search_block_update;
      CREATE TRIGGER search_block_update AFTER UPDATE ON messages
        WHEN (old.json -> '$.council') IS NOT (new.json -> '$.council') OR (old.json -> '$.summarized') IS NOT (new.json -> '$.summarized')
        BEGIN DELETE FROM search_blocks WHERE block = old.rowid >> 12; END;`);
    stampSearchBlock(0, "old");
    updateMessage("room", { ...row, answersCard: "card" });
    closeMessageDb();
    const db = messageDatabase();
    const stamp = db.prepare("SELECT stamp FROM search_blocks WHERE block = 0");
    expect(stamp.get()).toBeUndefined();
    expect(searchBlockRows(db, 0)).toMatchObject([{ words: "plant lavender" }]);
    stampSearchBlock(0, "new");
    updateMessage("room", row);
    expect(stamp.get()).toBeUndefined();
    expect(searchBlockRows(db, 0)).toMatchObject([{ words: row.text!.toLowerCase() }]);
    await searchWiped();
  });

  it("search never matches a summarized bot note", () => {
    insertMessage("t7", msg("m1", "Checking the deploy logs.", { role: "bot", summarized: true }));
    insertMessage("t7", msg("m2", "The deploy logs are clean.", { role: "bot" }));
    expect(searchMessages("deploy logs").map((hit) => hit.messageId)).toEqual(["m2"]);
  });

  it("search reports the match offset for highlighting, and finds activity chips by tool name", () => {
    insertMessage("t7", msg("m1", "please\n\n   run   the migration now"));
    insertMessage("t7", { ...msg("m2", ""), kind: "activity", role: "bot", tool: { name: "Bash: alembic upgrade head", ok: true } } as Message);
    insertMessage("t7", { ...msg("m3", "we spoke about it"), from: { botId: "b2", name: "Scout", color: "green" } } as Message);

    const text = searchMessages("the migration")[0];
    expect(text.messageId).toBe("m1");
    // whitespace folded in the snippet, offset points at the folded match
    expect(text.snippet.slice(text.matchStart, text.matchStart + text.matchLength)).toBe("the migration");

    // "which bot ran that migration" — the tool name is searchable
    const chip = searchMessages("alembic")[0];
    expect(chip).toMatchObject({ messageId: "m2", kind: "activity" });
    expect(chip.snippet).toContain("alembic upgrade head");

    // room attribution rides along
    expect(searchMessages("spoke")[0].from).toBe("Scout");
  });

  it("finds a word that is only in a comm chip's body, in one thread and across threads", () => {
    const comm = { groupId: "pair", withBotId: "helper", withName: "Helper", withColor: "pink" };
    const lines = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
    insertMessage("t-comm", { ...msg("sent", `${lines}\nCheck the okapi build.`, { role: "bot", kind: "activity", at: 1 }), tool: { name: "Message to @Helper" }, comm: { ...comm, peer: "message" } });
    insertMessage("t-comm", { ...msg("reply", "The quagga run is green.", { role: "bot", kind: "activity", at: 2 }), tool: { name: "Reply from @Helper" }, comm: { ...comm, peer: "reply" } });
    insertMessage("t-plain", { ...msg("plain", "okapi quagga", { role: "bot", kind: "activity", at: 3 }), tool: { name: "Bash", ok: true } });

    const hit = searchMessages("quagga", 40, "t-comm")[0];
    expect(searchMessages("quagga", 40, "t-comm").map((row) => row.messageId)).toEqual(["reply"]);
    expect(hit?.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)).toBe("quagga");
    expect(searchMessages("okapi").map((row) => row.messageId)).toEqual(["sent"]);
    expect(searchMessages("okapi", 40, "t-comm")[0]?.snippet).toContain("Check the okapi build.");
    expect(searchHaystack({ kind: "activity", tool: { name: "Reply from @Helper" }, comm, text: "quagga" })).toBe("Reply from @Helper\nquagga");
    expect(searchHaystack({ kind: "activity", tool: { name: "Bash", ok: true }, text: "quagga" })).toBe("Bash");
  });

  it("never matches a secret in a comm chip's body", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: "Message to @Helper" },
      comm: { groupId: "pair", withBotId: "helper", withName: "Helper", withColor: "pink", peer: "message" },
      text: "Use password=abcdefgh!@suffix for staging.",
    });

    expect(searchMessages("staging", 40, bot.threadId)).toHaveLength(1);
    expect(searchMessages("abcdefgh!@suffix", 40, bot.threadId)).toEqual([]);
  });

  it("ranks an older text message ahead of a newer tool-call row", () => {
    insertMessage("t-rank", msg("text-hit", "재판기록의 최세훈입니다", { at: 10 }));
    insertMessage("t-rank", {
      ...msg("tool-hit", "", { at: 50, role: "bot", kind: "activity" }),
      tool: { name: "rg 최세훈 targets-by-id\\1qTq", ok: true },
    });

    const hits = searchMessages("최세훈");
    expect(hits.map((hit) => hit.kind)).toEqual(["text", "activity"]);
    expect(searchMessages("최세훈", 1)[0]?.messageId).toBe("text-hit");
    expect(searchMessages("최세훈", 40, "t-rank").map((hit) => hit.messageId)).toEqual(["tool-hit", "text-hit"]);
  });

  it("ends a scan partway once it is dropped", () => {
    withMessageTransaction(() => {
      for (let i = 0; i < 9000; i++) insertMessage("t-drop", msg(`m${i}`, "kiwi", { at: i }));
    });
    let asked = 0;
    const scan = (last: number) => {
      asked = 0;
      return searchMessagesOn(messageDatabase(), "kiwi", 1, undefined, { dropped: () => ++asked > last });
    };
    expect(scan(100).map((hit) => hit.messageId)).toEqual(["m8999"]);
    expect(() => scan(3)).toThrow("search dropped");
    expect(asked).toBe(4);
  });

  it("counts every copy in a chat hit, newest first", () => {
    insertMessage("t-find", msg("a", "reset, then Reset again", { at: 10 }));
    insertMessage("t-find", msg("b", "one reset", { at: 20 }));
    insertMessage("t-find", msg("c", "a later reset", { at: 20 }));

    const hits = searchMessages("reset", 40, "t-find");
    expect(hits.map((hit) => `${hit.messageId}:${hit.matches}`)).toEqual(["c:1", "b:1", "a:2"]);
  });

  it("pages past a chat hit until every match is reached", () => {
    for (let i = 0; i < 7; i++) insertMessage("t-page", msg(`m${i}`, `reset ${i}`, { at: 100 + Math.floor(i / 2) }));
    const ids: string[] = [];
    let page = searchMessages("reset", 3, "t-page");
    for (let pages = 0; page.length && pages < 5; pages++) {
      ids.push(...page.map((hit) => hit.messageId));
      page = searchMessages("reset", 3, "t-page", { before: ids.at(-1) });
    }
    expect(ids).toEqual(["m6", "m5", "m4", "m3", "m2", "m1", "m0"]);
    expect(searchMessages("reset", 3, "t-page", { before: "missing" })).toEqual([]);
  });

  it("matches only a tool row's name where the skin draws only the name", () => {
    insertMessage("t-chips", {
      ...msg("bash", "", { role: "bot", kind: "activity", at: 1 }),
      tool: { name: "Bash", ok: true, detail: { input: "cat usage.json", output: ['"resets_at": 1'] } },
    });
    insertMessage("t-chips", { ...msg("named", "", { role: "bot", kind: "activity", at: 2 }), tool: { name: "reset_cache", ok: true } });

    expect(searchMessages("reset", 40, "t-chips").map((hit) => hit.messageId)).toEqual(["named", "bash"]);
    expect(searchMessages("reset", 40, "t-chips", { chips: true }).map((hit) => hit.messageId)).toEqual(["named"]);
    expect(searchHaystack({ kind: "activity", tool: { name: "Bash", ok: true, detail: { input: "ls", output: ["reset"] } } }, true)).toBe("Bash");
  });

  it("matches the summary a chip draws, and still skips hidden output", () => {
    insertMessage("t-summary", {
      ...msg("write", "", { role: "bot", kind: "activity", at: 1 }),
      tool: { name: "Write", ok: true, summary: "결과.md" },
    });
    insertMessage("t-summary", {
      ...msg("hidden", "", { role: "bot", kind: "activity", at: 2 }),
      tool: { name: "Bash", ok: true, summary: "ls", detail: { input: "ls", output: ["only-in-output-token"] } },
    });

    for (const chips of [true, false]) {
      expect(searchMessages("결과.md", 40, "t-summary", { chips }).map((hit) => hit.messageId)).toEqual(["write"]);
    }
    expect(searchMessages("only-in-output-token", 40, "t-summary", { chips: true })).toEqual([]);
    expect(searchHaystack({ kind: "activity", tool: { name: "Write", summary: "결과.md" } }, true)).toBe("Write\n결과.md");
  });

  it("finds a failed command result in captured output and skips hidden text", () => {
    const threadId = "t-detail";
    insertMessage(threadId, {
      ...msg("port", "", { role: "bot", kind: "activity", at: 5 }),
      tool: { name: "Bash", ok: false, detail: { input: "npm start", output: ["error EADDRINUSE: address already in use"] } },
    });
    insertMessage(threadId, msg("sum", "engine-summary-token-hidden", { role: "bot", kind: "text", at: 6, summarized: true }));
    insertMessage(threadId, {
      ...msg("secret", "", { role: "bot", kind: "activity", at: 7 }),
      tool: { name: "Bash", ok: true, detail: { input: "echo", output: ["API_KEY=super-secret-value-should-not-leak"] } },
    });

    const hit = searchMessages("EADDRINUSE", 40, threadId)[0];
    expect(hit?.messageId).toBe("port");
    expect(hit?.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)).toBe("EADDRINUSE");
    expect(searchMessages("npm start", 40, threadId).map((row) => row.messageId)).toEqual(["port"]);
    expect(searchHaystack({ kind: "activity", tool: { name: "Bash", ok: false, detail: { input: "npm start", output: ["error EADDRINUSE: address already in use"] } } })).toContain("EADDRINUSE");
    expect(searchMessages("super-secret-value-should-not-leak", 40, threadId)).toEqual([]);
    expect(searchMessages("engine-summary-token-hidden", 40, threadId)).toEqual([]);
  });

  it("never finds a failed reply by its raw words, only a failed command", () => {
    const threadId = "t-raw";
    const row = (id: string, at: number, tool: Message["tool"]) => insertMessage(threadId, { ...msg(id, "", { role: "bot", kind: "activity", at }), tool });
    row("dropped", 1, { name: "error: connection dropped: read ECONNRESET", ok: false });
    row("busy", 2, { name: "error: Claude overloaded_error (529)", ok: false });
    row("command", 3, { name: "Bash", ok: false, detail: { input: "npm start", output: ["error: connection refused"] } });
    insertMessage(threadId, msg("said", "Claude has a connection again.", { role: "bot", at: 4 }));

    expect(searchMessages("connection", 40, threadId).map((hit) => hit.messageId)).toEqual(["said", "command"]);
    expect(searchMessages("claude", 40, threadId, { chips: true }).map((hit) => hit.messageId)).toEqual(["said"]);
    expect(searchHaystack({ kind: "activity", tool: { name: "error: read ECONNRESET", ok: false } })).toBe("");
  });

  it("searches only the detail text a terminal row shows", () => {
    const threadId = "t-visible";
    insertMessage(threadId, {
      ...msg("diff", "", { role: "bot", kind: "activity", at: 1 }),
      tool: { name: "Edit", ok: true, detail: { input: "src/visible.ts", diff: ["+visible-diff-token-bbbb"] } },
    });
    insertMessage(threadId, {
      ...msg("faildiff", "", { role: "bot", kind: "activity", at: 2 }),
      tool: { name: "Edit", ok: false, detail: { input: "src/failed.ts", diff: ["+hidden-diff-token-dddd"] } },
    });
    insertMessage(threadId, {
      ...msg("read", "", { role: "bot", kind: "activity", at: 3 }),
      tool: { name: "Read", ok: true, summary: "notes.md", detail: { input: "hidden-path-eeee", output: ["body-line-ffff"] } },
    });
    insertMessage(threadId, {
      ...msg("cut", "", { role: "bot", kind: "activity", at: 4 }),
      tool: { name: "Bash", ok: true, detail: { input: "ls", output: ["keep-one", "keep-two", "keep-three", "cutoff-token-zzzz"] } },
    });
    insertMessage(threadId, {
      ...msg("hidden", "", { role: "bot", kind: "activity", at: 5 }),
      tool: { name: "Bash", ok: true, detail: { input: "printenv", output: ["SECRET-OUTPUT-TOKEN"] } },
    });
    insertMessage(threadId, {
      ...msg("masked", "", { role: "bot", kind: "activity", at: 7 }),
      tool: { name: "Bash", ok: true, detail: { input: "cat notes", outputHidden: true, output: ["masked-output-token-gggg"] } },
    });
    const stale = msg("stale", "", {
      role: "bot",
      kind: "activity",
      at: 6,
      tool: { name: "Bash", ok: true, detail: { output: ["Cookie: session=OldBoundaryCanary987654321"] } },
    });
    messageDatabase().prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      threadId, stale.id, stale.at, stale.role, stale.kind, null, JSON.stringify(stale),
    );

    expect(searchMessages("visible-diff-token-bbbb", 40, threadId).map((hit) => hit.messageId)).toEqual(["diff"]);
    expect(searchMessages("hidden-diff-token-dddd", 40, threadId)).toEqual([]);
    expect(searchMessages("hidden-path-eeee", 40, threadId)).toEqual([]);
    expect(searchMessages("body-line-ffff", 40, threadId).map((hit) => hit.messageId)).toEqual(["read"]);
    expect(searchMessages("keep-one", 40, threadId).map((hit) => hit.messageId)).toEqual(["cut"]);
    expect(searchMessages("cutoff-token-zzzz", 40, threadId)).toEqual([]);
    expect(searchMessages("SECRET-OUTPUT-TOKEN", 40, threadId)).toEqual([]);
    expect(searchMessages("OldBoundaryCanary", 40, threadId)).toEqual([]);
    expect(searchMessages("masked-output-token-gggg", 40, threadId)).toEqual([]);
    expect(searchMessages("+ visible-diff-token-bbbb", 40, threadId).map((hit) => hit.messageId)).toEqual(["diff"]);
    expect(searchMessages("src/visible.ts", 40, threadId).map((hit) => hit.messageId)).toEqual(["diff"]);
    expect(searchMessages("src/failed.ts", 40, threadId).map((hit) => hit.messageId)).toEqual(["faildiff"]);
    expect(searchHaystack({
      kind: "activity",
      tool: { name: "Bash", detail: { input: "printenv", outputHidden: true, output: ["SECRET-SHOULD-NOT-SHOW"] } },
    })).not.toContain("SECRET-SHOULD-NOT-SHOW");
  });

  it("finds Windows paths and quoted text in captured output", () => {
    const threadId = "t-escaped";
    insertMessage(threadId, {
      ...msg("open", "", { role: "bot", kind: "activity", at: 1 }),
      tool: { name: "Bash", ok: false, detail: { input: "tsc", output: ['Cannot open C:\\project\\file.ts or module "alpha"', "got null [code 1]"] } },
    });

    for (const query of ["file.ts", "C:\\project\\file.ts", 'module "alpha"', '"', "null", "[code 1]"]) {
      const hit = searchMessages(query, 40, threadId)[0];
      expect(hit?.messageId).toBe("open");
      expect(hit?.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)).toBe(query);
    }
  });

  it("a JSON key in no visible text scans tool rows once and finds nothing", () => {
    for (let at = 1; at <= 5; at++) {
      insertMessage("t-keys", {
        ...msg(`run${at}`, "", { role: "bot", kind: "activity", at }),
        tool: { name: "Bash", ok: true, summary: "npm test", detail: { input: "npm test", output: ["all green"] } },
      });
    }
    // SAFETY: every prepared statement shares the StatementSync prototype.
    const statement = Object.getPrototypeOf(messageDatabase().prepare("SELECT 1")) as StatementSync;
    const all = statement.all;
    const iterate = statement.iterate;
    const get = statement.get;
    const work = { runs: 0, rows: 0 };
    vi.spyOn(statement, "all").mockImplementation(function (this: StatementSync, ...params) {
      work.runs += 1;
      const rows = all.apply(this, params);
      work.rows += rows.length;
      return rows;
    });
    vi.spyOn(statement, "get").mockImplementation(function (this: StatementSync, ...params) {
      work.runs += 1;
      return get.apply(this, params);
    });
    vi.spyOn(statement, "iterate").mockImplementation(function (this: StatementSync, ...params) {
      work.runs += 1;
      const rows = iterate.apply(this, params);
      return (function* (): Generator<Record<string, SQLOutputValue>, undefined> {
        for (const row of rows) {
          work.rows += 1;
          yield row;
        }
      })();
    });

    try {
      for (const key of ["output", "input", "detail"]) {
        expect(searchMessages(key, 1)).toEqual([]);
        expect(searchMessages(key, 1, "t-keys")).toEqual([]);
      }
    } finally {
      vi.restoreAllMocks();
    }
    expect(work).toEqual({ runs: 6, rows: 0 });
    expect(searchMessages("green", 1).map((hit) => hit.messageId)).toEqual(["run5"]);
  });

  it("reads the active path and a window from disk as a loaded thread would", () => {
    // flat legacy rows, then a fork at a, then a second root
    const rows = [
      ...["l0", "l1", "l2"].map((id) => msg(id, id)),
      msg("a", "a", { parentId: "l2" }),
      msg("b", "b", { parentId: "a" }),
      msg("c", "c", { parentId: "a" }),
      msg("d", "d", { parentId: "c" }),
      msg("e", "e", { parentId: "b" }),
      msg("r", "r", { parentId: null }),
    ];
    for (const row of rows) insertMessage("tw", row);
    setActiveLeaf("tw", "d");
    const ids = rows.map((row) => row.id);
    const loaded = new Store(selection);
    const all = loaded.messagesFor("tw");

    expect([...onStoredPath("tw", ids)].sort()).toEqual(loaded.activePath("tw").map((m) => m.id).sort());
    expect([...onStoredPath("tw", ["e", "l0", "nope"])]).toEqual(["l0"]);
    for (const limit of [0, 1, 2, 3, 4, 50]) {
      for (const [index, row] of all.entries()) {
        const before = Math.floor((limit - 1) / 2);
        const start = Math.max(0, Math.min(index - before, all.length - limit));
        const stop = Math.min(all.length, start + limit);
        expect(storedWindow("tw", row.id, limit), `${row.id} ${limit}`).toEqual({ messages: all.slice(start, stop), hasMore: start > 0 });
      }
    }
    expect(storedWindow("tw", "nope", 4)).toBeNull();
    // a page with a question to several bots holds all its answers, or its card would count too few
    insertMessage("tv", msg("q", "Which?", { council: { seats: [] } }));
    for (const id of ["v1", "x", "v2"]) insertMessage("tv", msg(id, id, id === "x" ? {} : { turnLineId: "q", vote: {} }));
    insertMessage("tv", msg("y", "y"));
    expect(storedWindow("tv", "q", 2)!.messages.map((row) => row.id)).toEqual(["q", "v1", "x", "v2"]);
  });

  it("keeps all answers to overlapping questions in one search window", () => {
    const ask = (id: string) => msg(id, "Which?", { council: { seats: [] } });
    const vote = (id: string, turnLineId: string) => msg(id, "Tea", { role: "bot", turnLineId, vote: {} });
    const rows = [ask("first"), vote("a", "first"), ask("second"), vote("b", "first"), ask("third"), vote("c", "second"), vote("d", "third")];
    for (const row of [msg("before", ""), ...rows, ask("next"), vote("e", "next"), vote("f", "before")]) {
      insertMessage("window", row);
      insertMessage("other", row);
    }
    const page = storedWindow("window", "first", 2)!;
    expect(page.messages.map((row) => row.id)).toEqual(rows.map((row) => row.id));
    expect(page.messages.map((row) => row.parentId)).toEqual(["before", "first", "a", "second", "b", "third", "c"]);
    expect(page.hasMore).toBe(true);
  });

  it("uses answers already fetched beyond the middle of a near-end window", () => {
    for (const id of ["a", "b", "c", "target", "d"]) insertMessage("near", msg(id, id));
    for (const id of ["one", "two"]) insertMessage("near", msg(id, "Which?", { council: { seats: [] } }));
    for (const id of ["one", "two"]) insertMessage("near", msg("v" + id, "Tea", { role: "bot", turnLineId: id, vote: {} }));
    expect(storedWindow("near", "target", 7)!.messages.slice(7).map((row) => row.id)).toEqual(["vone", "vtwo"]);
  });

  it("Store round-trips branching through the DB across a restart", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const first = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "original" });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "reply" });
    const fork = store.branchMessage(bot.threadId, first.id, "edited")!;

    closeMessageDb();
    const reloaded = new Store(selection);
    const path = reloaded.activePath(bot.threadId);
    expect(path.at(-1)?.id).toBe(fork.id);
    expect(path.at(-1)?.text).toBe("edited");
    // both branches survive in the tree
    expect(reloaded.messagesFor(bot.threadId).filter((m) => m.parentId === first.parentId)).toHaveLength(2);
  });

  it("opens a chat database without the five read-speedup indexes when the file cannot grow, then builds them once space returns", () => {
    const optionalIndexes = [
      "messages_compaction",
      "messages_note",
      "messages_note_at",
      "messages_quick_ask",
      "messages_quick_answer",
      "messages_wake_reply",
      "messages_turn_end",
    ];
    insertMessage("t-full", msg("m1", "saved before upgrade"));
    insertMessage("t-full", msg("m2", "a saved note", { role: "bot", kind: "note" }));
    setActiveLeaf("t-full", "m2");
    closeMessageDb();

    // Drop the five indexes and VACUUM so zero free pages remain for index creation to reuse.
    const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
    let pages: number;
    try {
      for (const name of optionalIndexes) raw.exec(`DROP INDEX IF EXISTS ${name}`);
      raw.exec("DROP TABLE IF EXISTS owner_posts; VACUUM");
      pages = Number(raw.prepare("PRAGMA page_count").get()?.page_count);
    } finally {
      raw.close();
    }

    const indexNames = (db: DatabaseSync) =>
      db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all().map((row) => String(row.name));

    const capped = new WeakSet<DatabaseSync>();
    const openedHandles: DatabaseSync[] = [];
    const origExec = DatabaseSync.prototype.exec;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (!capped.has(this)) {
        capped.add(this);
        openedHandles.push(this);
        origExec.call(this, `PRAGMA max_page_count = ${pages}`);
      }
      return origExec.call(this, sql);
    });

    try {
      const thread = readThread("t-full", legacy("t-full"));
      expect(thread.messages.map((m) => m.text)).toEqual(["saved before upgrade", "a saved note"]);
      expect(thread.activeLeafId).toBe("m2");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.map(String).join(" ")).toContain("database or disk is full");
      const present = indexNames(messageDatabase());
      for (const name of optionalIndexes) expect(present).not.toContain(name);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      closeMessageDb();
      for (const db of openedHandles) {
        try {
          db.close();
        } catch {}
      }
    }

    const warnAfter = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const reread = readThread("t-full", legacy("t-full"));
      expect(reread.messages.map((m) => m.text)).toEqual(["saved before upgrade", "a saved note"]);
      const rebuilt = indexNames(messageDatabase());
      for (const name of optionalIndexes) expect(rebuilt).toContain(name);
      expect(warnAfter).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("last message time", () => {
  beforeEach(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it.runIf(process.platform === "win32")("reuses the open database without asking the drive on each request", async () => {
    const open = messageDatabase();
    await new Promise((resolve) => setImmediate(resolve));
    const asked = vi.spyOn(fs, "existsSync");
    syncBuiltinESMExports();
    try {
      expect(messageDatabase()).toBe(open);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      asked.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("reads nothing for a chat list of chats that did not change, and asks the drive at most once a turn", async () => {
    const chats = Array.from({ length: 300 }, (_, i) => `chat${i}`);
    for (const [i, id] of chats.entries()) insertMessage(id, msg("m", "row", { at: 1_000 + i }));
    const list = () => chats.map(lastMessageAt);
    const first = list();
    expect(first).toEqual(chats.map((_, i) => 1_000 + i));
    await new Promise((resolve) => setImmediate(resolve));
    const asked = vi.spyOn(fs, "existsSync");
    syncBuiltinESMExports();
    const prepared = vi.spyOn(messageDatabase(), "prepare");
    try {
      asked.mockClear();
      expect(list()).toEqual(first);
      expect(prepared).not.toHaveBeenCalled();
      expect(asked.mock.calls.length).toBeLessThanOrEqual(1);
      insertMessage("chat7", msg("next", "row", { at: 9_000 }));
      prepared.mockClear();
      expect(list()[7]).toBe(9_000);
      expect(prepared).toHaveBeenCalledTimes(1);
    } finally {
      asked.mockRestore();
      syncBuiltinESMExports();
      prepared.mockRestore();
    }
  });

  it.each(["before following", "just before deletion", "during an import"])("keeps a chat another writer filled %s", (when) => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    insertMessage(bot.threadId, msg("earlier", "first", { at: 100 }));
    const current = store.createTask(bot.id)!.threadId;
    expect(lastMessageAt(current)).toBeNull();
    const save = () => {
      const other = new DatabaseSync(messageDbFile());
      const row = msg("saved", "keep this", { at: 200 });
      try {
        other.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(current, row.id, row.at, row.role, row.kind, row.text!, JSON.stringify(row));
        other.prepare("INSERT OR REPLACE INTO thread_state VALUES (?, ?)").run(current, row.id);
      } finally {
        other.close();
      }
      return false;
    };
    if (when === "before following") save();
    else vi.spyOn(store, "oldFileWaits").mockImplementationOnce(save);
    const switched = when === "during an import"
      ? store.adoptSyncedTask(bot.id, { threadId: "other", title: "Other", createdAt: 1 }, [msg("new", "hello")], "new", true)
      : store.followNewestTask(bot.id);
    expect(readThread(current, legacy(current))).toMatchObject({ activeLeafId: "saved", messages: [{ text: "keep this" }] });
    expect(lastMessageAt(current)).toBe(200);
    expect(bot.tasks).toHaveLength(when === "during an import" ? 3 : 2);
    if (when === "before following") expect(switched).toBe(false);
  });

  it("stays the stored newest time through every write, delete, import and synced page", () => {
    let state = 7;
    const random = (below: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % below;
    };
    const chats = ["a", "b", "c"];
    const right = () => {
      for (const id of chats) {
        const stored = messageDatabase().prepare("SELECT MAX(at) AS at FROM messages WHERE thread_id = ?").get(id)!.at;
        expect(lastMessageAt(id), id).toBe(stored);
        expect(lastMessageAt(id), id).toBe(stored);
      }
    };
    const write = () => {
      const id = chats[random(3)]!;
      const row = msg(`m${random(12)}`, "row", { at: 1 + random(1_000) });
      const roll = random(6);
      if (roll === 0) insertMessage(id, row);
      else if (roll === 1) updateMessage(id, row);
      else if (roll === 2) applySyncedRows(id, [row, msg(`m${random(12)}`, "row", { at: 1 + random(1_000) })]);
      else if (roll === 3) messageDatabase().prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(id, row.id);
      else if (roll === 4 && random(3) === 0) deleteThread(id);
    };
    for (let turn = 0; turn < 600; turn++) {
      const undo = random(4) === 0;
      try {
        withMessageTransaction(() => {
          for (let i = random(3); i >= 0; i--) write();
          right();
          if (undo) throw new Error("undone");
        });
      } catch (error) {
        if (!undo) throw error;
      }
      right();
      if (random(20) === 0) replaceThread("b", [msg("m1", "row", { at: 1 + random(1_000) })], "m1");
      right();
    }
    expect(lastMessageAt("old")).toBeNull();
    writeFileSync(legacy("old"), JSON.stringify([msg("m1", "row", { at: 5 }), msg("m2", "row", { at: 4 })]));
    readThread("old", legacy("old"));
    expect(lastMessageAt("old")).toBe(5);
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
    expect(chats.map(lastMessageAt)).toEqual([null, null, null]);
  });
});
