import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { findBootRows, readForMissingIndexes, type BootReadInput } from "./boot-reads.ts";
import { coldListRows, coldQuickAsks } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { mailboxGrant, mailboxSecretFor } from "./mailbox.ts";
import { appendMessage, buildOptionalIndexes, closeMessageDb, fillRowLists, hasCompaction, lastStoredCompaction, messageDatabase, notesBack, readMessage, sentByKey, storedHead, updateMessage } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { writeMessageFile351 } from "./testing/message-file-351.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import { workerPermissions } from "./worker-permissions.ts";

const FILE = join(DATA_DIR, "messages.db");
const SINCE_351 = ["messages_compaction", "messages_turn_end"];
const session = "abc00001-0000-4000-a000-000000000000";
type Row = Partial<Message> & Pick<Message, "id" | "role" | "kind">;

/** One chat with a row for each optional index, under `filler` rows of 8 KB. */
function chat(filler: number): Row[] {
  return [
    { id: "ask", role: "user", kind: "text", text: "quick question?", quick: { state: "asked" } },
    { id: "summary", role: "bot", kind: "compaction", text: "what was said before" },
    { id: "launch", role: "bot", kind: "launch", text: `Launched Check\nSession: ${session}` },
    { id: "ended", role: "bot", kind: "note", workerSessionId: session, text: "[pane abc00001] [Check] **PASS** static review only", queuedReport: { sentAt: 5, turnEnded: true } },
    ...Array.from({ length: filler }, (_, index): Row => ({ id: `row-${index}`, role: index % 2 ? "bot" : "user", kind: "text", text: `row ${index} ${"x".repeat(4_000)}` })),
  ];
}
// 24 MB, over the size that gets its indexes at once
const BIG = 3_000;

function indexes(): string[] {
  const db = new DatabaseSync(FILE, { readOnly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'messages' ORDER BY name").all().map((row) => String(row.name));
  } finally {
    db.close();
  }
}

const plan = (sql: string) => messageDatabase().prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)).join("\n");

beforeEach(() => {
  closeMessageDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  closeMessageDb();
});

describe("indexes on messages", () => {
  it("does not scan a whole old database for links and room steps on the server thread", async () => {
    writeMessageFile351(FILE, { big: chat(BIG) });
    const db = messageDatabase();
    const exec = vi.spyOn(db, "exec");
    await buildOptionalIndexes();
    expect(exec.mock.calls.filter(([sql]) => /CREATE INDEX.*messages_(?:links|room_)/.test(sql))).toHaveLength(0);
  });

  it("opening a big file of 1.0.351 builds none", () => {
    writeMessageFile351(FILE, { big: chat(BIG) });
    const before = indexes();
    messageDatabase();
    const built = indexes().filter((name) => !before.includes(name));
    expect(built, `opening messages.db read every message to build ${built.join(", ")}. A new index on messages belongs in OPTIONAL_INDEXES in server/message-db.ts, which boot-reads-worker.ts builds after the first paint.`).toEqual([]);
  });

  it("a small file gets them at once, and a file that has them all is not read for them", () => {
    writeMessageFile351(FILE, { small: chat(10) });
    messageDatabase();
    expect(indexes()).toEqual(expect.arrayContaining(SINCE_351));
    expect(readForMissingIndexes(DATA_DIR)).toBe(false);
  });

  it("a send before paint skips the reader only when the index rules out a quick ask in this chat", async () => {
    writeMessageFile351(FILE, { quiet: chat(4).slice(1), asking: chat(4) });
    const db = messageDatabase();
    const post = vi.spyOn(Worker.prototype, "postMessage");
    expect(await coldQuickAsks("quiet")).toEqual([]);
    expect(post).not.toHaveBeenCalled();
    expect((await coldQuickAsks("asking")).map((row) => row.id)).toEqual(["ask"]);
    expect(post).toHaveBeenCalledTimes(1);
    db.exec("DROP INDEX messages_quick_ask");
    expect(await coldQuickAsks("quiet")).toEqual([]);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("every read answers the same without them, and uses them once they are built, with the file still open", async () => {
    writeMessageFile351(FILE, { before: chat(BIG), after: chat(4) });
    const input: BootReadInput = {
      dataDir: DATA_DIR, now: Date.now(), askThreads: [], reportThreads: [], roomThreads: [], paneWakes: { chats: [], deviceId: "this-pc" },
    };
    const answers = (threadId: string) => ({
      status: workerPermissions(threadId, storedHead(threadId) ?? null).map((row) => row.id),
      compaction: [hasCompaction(threadId), lastStoredCompaction(threadId)?.id],
      notes: [...notesBack(threadId)].map((row) => row.id),
      asks: findBootRows({ ...input, askThreads: [threadId] }).asks.map((row) => row.id),
    });
    const compaction = "SELECT 1 FROM messages WHERE thread_id = 'after' AND kind = 'compaction'";
    const turnEnd = "SELECT 1 FROM messages WHERE thread_id = 'after' AND kind = 'note' AND json_extract(json, '$.queuedReport.turnEnded') = 1";
    expect(plan(compaction) + plan(turnEnd)).not.toMatch(/messages_compaction|messages_turn_end/);
    const prepare = vi.spyOn(messageDatabase(), "prepare");
    const without = answers("before");
    const asked = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("$.queuedReport.turnEnded"));
    prepare.mockRestore();
    expect(asked.map((sql) => plan(sql.replaceAll("?", "'before'"))), "reads every note of the chat to find a turn end").toEqual([expect.stringContaining("messages_note (thread_id=? AND rowid=?)")]);
    expect(without).toEqual({ status: ["ended"], compaction: [true, "summary"], notes: ["ended"], asks: ["ask"] });

    const handle = messageDatabase();
    expect(readForMissingIndexes(DATA_DIR)).toBe(true);
    await buildOptionalIndexes();
    expect(messageDatabase()).toBe(handle);
    expect(plan(compaction)).toContain("messages_compaction");
    expect(plan(turnEnd)).toContain("messages_turn_end");
    expect(answers("after")).toEqual(without);
  });

  it("notes the older send keys a few rows a turn, goes on where a quit left it, and answers from them only once all are in", async () => {
    const sent = (id: string): Row => ({ id, role: "user", kind: "text", text: id, sendId: `key-of-${id}` });
    writeMessageFile351(FILE, { big: [sent("oldest"), ...chat(BIG), sent("twice"), { ...sent("again"), sendId: "key-of-twice" }, sent("gone")] });
    const noted = () => Number(messageDatabase().prepare("SELECT count(*) AS n FROM sent_lines").get()!.n);
    const left = () => messageDatabase().prepare("SELECT last FROM sent_lines_unfilled").get()?.last;
    const asked = () => ["oldest", "twice", "gone", "new", "keyed", "never"].map((name) => sentByKey("big", `key-of-${name}`)?.id);
    expect([noted(), left()]).toEqual([0, BIG + 8]);
    expect(readForMissingIndexes(DATA_DIR)).toBe(true);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    let steps = 0;
    await fillRowLists(async (step) => {
      const found = await coldListRows(step);
      if (++steps > 1) closeMessageDb();
      else {
        // written, changed and removed between the read of the keys and their save
        appendMessage("big", { id: "new", role: "user", kind: "text", text: "new", at: 1, sendId: "key-of-new" });
        updateMessage("big", { ...readMessage("big", "ask")!, sendId: "key-of-keyed" });
        messageDatabase().prepare("DELETE FROM messages WHERE id = 'gone'").run();
        expect(sentByKey("big", "key-of-new")).toBeUndefined();
      }
      return found;
    });
    const stopped = Number(left());
    expect(stopped).toBeGreaterThan(0);
    expect(stopped).toBeLessThan(BIG + 8);
    expect(sentByKey("big", "key-of-oldest")).toBeUndefined();

    messageDatabase().exec("DELETE FROM sent_lines WHERE send_id = 'key-of-twice'");
    await fillRowLists(coldListRows);
    expect(left()).toBeUndefined();
    expect(asked(), "read again from the start instead of going on").toEqual(["oldest", undefined, undefined, "new", "ask", undefined]);
    messageDatabase().exec("INSERT INTO sent_lines_unfilled SELECT MAX(rowid) FROM messages");
    await fillRowLists(coldListRows);
    expect(asked()).toEqual(["oldest", "twice", undefined, "new", "ask", undefined]);
    // the key of "gone" was read before its line went: it stays, and finds nothing
    expect(noted()).toBe(6);
  });

  it("reads the older rows on another thread, and only saves their keys on the one that serves the app", async () => {
    writeMessageFile351(FILE, { big: [{ id: "oldest", role: "user", kind: "text", text: "hello", sendId: "key-of-oldest" }, ...chat(BIG)] });
    const prepare = vi.spyOn(messageDatabase(), "prepare");
    await fillRowLists(coldListRows);
    const asked = new Set(prepare.mock.calls.map(([sql]) => sql));
    prepare.mockRestore();
    expect([...asked].filter((sql) => /\bmessages\b/.test(plan(sql)))).toEqual([]);
    expect(sentByKey("big", "key-of-oldest")?.id).toBe("oldest");
    expect(messageDatabase().prepare("SELECT COUNT(DISTINCT position) AS n FROM ask_rows").get()!.n).toBe(BIG / 2 + 2);
  });

  it("a stop in the middle, another Wink writing or a full drive leaves the chats whole, and the next try builds them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const save = (id: string) => {
      appendMessage("big", { id, role: "user", kind: "text", text: id, at: Date.now() });
      expect(readMessage("big", id)?.text).toBe(id);
    };
    writeMessageFile351(FILE, { big: chat(BIG) });
    messageDatabase();
    // stopped after the read: nothing was written yet
    expect(readForMissingIndexes(DATA_DIR)).toBe(true);
    closeMessageDb();
    save("after a stop");
    expect(indexes()).not.toEqual(expect.arrayContaining(SINCE_351));

    const other = new DatabaseSync(FILE);
    other.exec("BEGIN IMMEDIATE");
    await buildOptionalIndexes();
    expect(String(warn.mock.lastCall?.[1])).toContain("locked");
    other.exec("COMMIT");
    other.close();
    save("after another Wink");

    // a stop between the two: the first stays, the second comes later
    messageDatabase().exec("CREATE INDEX messages_turn_end ON messages(thread_id) WHERE kind = 'note' AND json_extract(json, '$.queuedReport.turnEnded') = 1; VACUUM");
    const { page_count: pages } = messageDatabase().prepare("PRAGMA page_count").get()!;
    messageDatabase().exec(`PRAGMA max_page_count = ${pages}`);
    await buildOptionalIndexes();
    expect(String(warn.mock.lastCall?.[1])).toContain("full");
    expect(indexes()).not.toContain("messages_compaction");
    expect(readMessage("big", "after another Wink")).toBeDefined();
    closeMessageDb();

    save("with room again");
    warn.mockClear();
    await buildOptionalIndexes();
    expect(warn).not.toHaveBeenCalled();
    expect(indexes()).toEqual(expect.arrayContaining(SINCE_351));
    expect(messageDatabase().prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });
});

describe("the first start on a big file of 1.0.351", () => {
  let child: ChildProcess | undefined;
  afterEach(() => stopHarness(child), 30_000);

  it("answers the chat list first, then builds the indexes while saves go on", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-fake" }));
    const bot = store.createBot({ name: "Big" }, { seedMessages: false });
    store.patchBot(bot.id, { notifications: false, composio: false });
    store.flushSaves();
    closeMessageDb();
    for (const end of ["", "-wal", "-shm"]) rmSync(FILE + end, { force: true });
    writeMessageFile351(FILE, { [bot.threadId]: chat(BIG) });

    const home = testHome();
    const userData = join(home, "user-data");
    mailboxSecretFor(userData);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let stderr = "";
    child = spawnHarness(process.execPath, [join(import.meta.dirname, "index.ts")], {
      cwd: join(import.meta.dirname, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
        HOME: home, USERPROFILE: home, OMB_DATA_DIR: DATA_DIR, OMB_PORT: String(port), OMB_USER_DATA: userData,
        APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
        ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
      },
    });
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    await vi.waitFor(async () => {
      if (child!.exitCode !== null) throw new Error(`server start: ${stderr.slice(-4000)}`);
      expect((await harnessFetch(`${base}/api/bots?messages=200`)).status).toBe(200);
    }, { timeout: 60_000, interval: 25 });
    expect(indexes().filter((name) => SINCE_351.includes(name)), "indexes built before the first chat list").toEqual([]);

    const status = async () => (await harnessFetch(`${base}/api/bots/worker-status`)).text();
    const without = await status();
    expect(without).toContain('"ended"');

    const headers = {
      "content-type": "application/json", "x-orbit-pane": "pane-1", "x-orbit-bot": bot.id, "x-orbit-teacher": "teacher-1",
      authorization: `Bearer ${mailboxGrant(mailboxSecretFor(userData), "pane-1", bot.id, "teacher-1")}`,
    };
    const saved: string[] = [];
    const end = Date.now() + 30_000;
    while (!SINCE_351.every((name) => indexes().includes(name))) {
      if (Date.now() > end) throw new Error(`no indexes after the first paint: ${stderr.slice(-4000)}`);
      const response = await harnessFetch(`${base}/api/mailbox`, { method: "POST", headers, body: JSON.stringify({ text: "still working", messageId: randomUUID() }) });
      expect(response.status).toBe(200);
      saved.push(z.object({ id: z.string() }).parse(await response.json()).id);
    }
    expect(saved.length).toBeGreaterThan(0);
    expect(await status()).toBe(without);
    const db = new DatabaseSync(FILE, { readOnly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id IN (SELECT value FROM json_each(?))").get(JSON.stringify(saved))).toEqual({ n: new Set(saved).size });
    } finally {
      db.close();
    }
  }, 120_000);
});
