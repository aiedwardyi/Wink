import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bootReads, findBootRows, startBootReads, type BootReadInput } from "./boot-reads.ts";
import { indexChats } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { MAILBOX_RECEIPT_WINDOW_MS } from "./mailbox-receipts.ts";
import { closeMessageDb, messageDatabase } from "./message-db.ts";
import { startupTiming } from "./startup-timing.ts";
import { removeTestData } from "./testing/test-home.ts";

describe("findBootRows indexed reads and bounded pane wakes", () => {
  beforeEach(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeMessageDb();
  });

  it("finishes copying old worker steps before even an early search builds its first block", async () => {
    const db = messageDatabase();
    db.exec(`
      INSERT INTO messages(rowid, thread_id, id, at, role, kind, text, json)
        VALUES (4096, 'chat', 'a', 1, 'bot', 'launch', 'open', '{"id":"a","kind":"launch"}');
      DELETE FROM worker_step_rows;
      INSERT INTO worker_steps_unfilled VALUES ('chat');
    `);
    const starts: unknown[] = [];
    const send = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, message, transfer) {
      if (message.unindexed) starts.push([db.prepare("SELECT count(*) AS n FROM worker_step_rows").get()!.n, db.prepare("PRAGMA wal_autocheckpoint").get()!.wal_autocheckpoint]);
      send.call(this, message, transfer);
    });
    startupTiming.afterPaint("bootReads", () => startBootReads({
      dataDir: DATA_DIR, now: Date.now(), askThreads: [], reportThreads: [], roomThreads: [],
      paneWakes: { deviceId: "local", chats: [] },
    }));
    const early = indexChats();
    startupTiming.paint();
    await bootReads();
    await Promise.all([early, startupTiming.waitFor("bootReads")]);
    expect(starts).toEqual([[1, 40_000]]);
  });

  it("sends receipts and wakes before reading report history, without parsing old notes for a wake", () => {
    const db = messageDatabase();
    const now = Date.now();
    const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES (?,?,?,?,?,?,?)");
    for (const threadId of ["reports", "wake"]) {
      for (let i = 0; i < 100; i++) {
        const row = {
          id: String(i), parentId: i ? String(i - 1) : null, at: now, role: "bot", kind: "note",
          text: threadId === "reports" ? "DONE CARD branch=fix/message" : "wake", origin: "local",
          ...(i === 99 && threadId === "wake" && { mailbox: { key: "latest" } }),
        };
        insert.run(threadId, row.id, now, row.role, row.kind, row.text, JSON.stringify(row));
      }
    }
    const input: BootReadInput = {
      dataDir: DATA_DIR, now, askThreads: [], reportThreads: ["reports"], roomThreads: [],
      paneWakes: { deviceId: "local", chats: [{ botId: "bot", threadId: "wake", deliveredId: "98" }] },
    };
    const events: string[] = [];
    const parse = JSON.parse;
    let wakes = 0;
    vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (text.includes('"text":"wake"')) wakes++;
      if (text.includes("DONE CARD") && !events.includes("reports")) events.push("reports");
      return parse(text, reviver);
    });
    const inHand = { id: "in-hand", parentId: null, at: now, role: "bot", kind: "text", text: "reply", comm: { read: { state: "handed", turnId: "dead" } } };
    insert.run("mail", inHand.id, now, inHand.role, inHand.kind, inHand.text, JSON.stringify(inHand));
    const rows = findBootRows(input, (part) => {
      events.push("receipts" in part ? "receipts" : "recovery");
      if ("receipts" in part) {
        // New mail may wake a bot from here on, and its turn takes the reply a dead turn had in hand.
        expect(part).toMatchObject({ handed: [{ threadId: "mail", id: "in-hand", turnId: "dead" }] });
        const live = { id: "live", at: now, role: "bot", kind: "note", text: "new report" };
        insert.run("reports", live.id, now, live.role, live.kind, live.text, JSON.stringify(live));
      }
    });
    vi.restoreAllMocks();
    expect(rows.receipts.map(row => row.key)).toEqual(["latest"]);
    expect(rows.paneWakes).toEqual([{ botId: "bot", threadId: "wake" }]);
    expect(rows.reports[0].notes).toHaveLength(40);
    expect(rows.reports[0].notes[0].id).toBe("99");
    expect({ events, wakes }).toEqual({ events: ["receipts", "recovery", "reports"], wakes: 1 });
  });

  it("uses partial indexes instead of per-thread scans or unbounded PK tail walks on an interleaved multi-chat DB", () => {
    const db = messageDatabase();
    const now = 1_800_000_000_000;
    const THREADS = 40;
    const ACTIVE = 20;
    const ROWS = 400; // 16,000 interleaved rows across 40 threads + 1 deep 10,000-row chat
    const DEEP = 10_000;
    const UNREAD = 19;
    const DEEP_UNREAD = 4;
    const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const leaf = db.prepare("INSERT OR REPLACE INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)");
    const parents = new Array<string | null>(THREADS).fill(null);
    const delivered = new Array<string | null>(ACTIVE).fill(null);
    const toolDetail = { input: "git status", output: Array.from({ length: 8 }, (_, i) => `line ${i}: ${"a".repeat(220)}`) };

    db.exec("BEGIN");
    for (let r = 0; r < ROWS; r++) {
      const at = now - Math.floor(((ROWS - r) / ROWS) * 10 * 86_400_000);
      for (let t = 0; t < THREADS; t++) {
        const tid = `t-${t}`;
        const id = `m-${t}-${r}`;
        const parentId = parents[t];
        let role = "bot";
        let kind = "activity";
        let text: string | null = null;
        let row: Record<string, unknown>;
        if (r % 50 === 0) {
          role = "user"; kind = "text"; text = `prompt ${r}`;
          row = { id, at, parentId, role, kind, text };
        } else if (r % 50 === 1) {
          role = "bot"; kind = "text"; text = `reply ${r}`;
          row = { id, at, parentId, role, kind, text };
        } else if (r % 200 === 10) {
          role = "bot"; kind = "note"; text = `[pane 1234abcd] [CARD] from Mentor (bot-1): DONE CARD-${r} branch=fix/x sha=abc1234 dirty=no\nPR ${r}`;
          row = { id, at, parentId, role, kind, text, origin: "dev1", mailbox: { key: `k-${t}-${r}` } };
        } else {
          row = { id, at, parentId, role, kind, tool: { name: "Bash", ok: true, detail: toolDetail } };
        }
        insert.run(tid, id, at, role, kind, text, JSON.stringify(row));
        parents[t] = id;
        if (t < ACTIVE && r === ROWS - UNREAD - 1) delivered[t] = id;
      }
    }
    for (let t = 0; t < THREADS; t++) leaf.run(`t-${t}`, parents[t]);

    // Deep chat with an older local wake note AND a stale off-branch id in paneNotesPendingIds:
    // base walked all 10k rows via 10k PK queries + redactToolMessage.
    const deepId = "t-deep";
    let deepParent: string | null = null;
    for (let r = 0; r < DEEP; r++) {
      const at = now - (DEEP - r) * 1000;
      const id = `d-${r}`;
      const isUser = r === DEEP - 10;
      const isOldNote = r === 10;
      const row = isUser
        ? { id, at, parentId: deepParent, role: "user", kind: "text", text: "keep going" }
        : isOldNote
          ? { id, at, parentId: deepParent, role: "bot", kind: "note", text: "[pane 1234abcd] DONE OLD", origin: "dev1" }
          : { id, at, parentId: deepParent, role: "bot", kind: "activity", tool: { name: "Bash", ok: true, detail: toolDetail } };
      insert.run(deepId, id, at, row.role, row.kind, ("text" in row ? row.text : null) ?? null, JSON.stringify(row));
      deepParent = id;
    }
    leaf.run(deepId, deepParent);
    db.exec("COMMIT");

    const askThreads = [...Array.from({ length: ACTIVE }, (_, i) => `t-${i}`), deepId];
    const reportThreads = [...Array.from({ length: ACTIVE }, (_, i) => `t-${i}`), deepId];
    const input: BootReadInput = {
      dataDir: DATA_DIR,
      now,
      askThreads,
      reportThreads,
      roomThreads: reportThreads,
      paneWakes: {
        deviceId: "dev1",
        chats: [
          ...Array.from({ length: ACTIVE }, (_, i) => ({ botId: `b-${i}`, threadId: `t-${i}`, deliveredId: delivered[i] })),
          { botId: "b-deep", threadId: deepId, deliveredId: `d-${DEEP - DEEP_UNREAD - 1}`, pendingIds: ["off-branch-stale-id"] },
        ],
      },
    };

    const preparedSql: string[] = [];
    let pkGets = 0;
    const origPrepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      preparedSql.push(sql.replace(/\s+/g, " ").trim());
      const stmt = origPrepare.call(this, sql);
      if (/WHERE thread_id = \? AND id = \?/i.test(sql)) {
        const origGet = stmt.get.bind(stmt);
        stmt.get = ((...args: unknown[]) => {
          pkGets++;
          return origGet(...(args as Parameters<typeof origGet>));
        }) as typeof stmt.get;
      }
      return stmt;
    });

    const result = findBootRows(input);
    vi.restoreAllMocks();

    expect(result.receipts.length).toBeGreaterThan(0);
    expect(result.reports).toHaveLength(ACTIVE + 1);
    expect(result.paneWakes).toEqual([]);

    const messageQueries = [...new Set(preparedSql.filter((sql) => /^\s*SELECT/i.test(sql) && /\bmessages\b/.test(sql)))];
    const badPlans: string[] = [];
    for (const sql of messageQueries) {
      const details = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail));
      for (const detail of details) {
        if (/^SCAN (m|messages)$/.test(detail)) badPlans.push(`${detail} :: ${sql}`);
        // Only O(1) LIMIT 1 tail-head lookups may use the full messages_thread index; never per-thread full scans.
        if (!/\bORDER BY rowid DESC LIMIT 1\b/i.test(sql) && /USING INDEX (messages_thread|messages_thread_at)\b/.test(detail)) {
          badPlans.push(`${detail} :: ${sql}`);
        }
      }
    }
    expect(badPlans).toEqual([]);
    expect(pkGets).toBeLessThanOrEqual(ACTIVE * UNREAD + DEEP_UNREAD);
  });

  it("matches every BootRows edge case: receipts, asks, reports, peerCards, handed, and paneWakes", () => {
    const db = messageDatabase();

    const now = 1_800_000_000_000;
    const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const leaf = db.prepare("INSERT OR REPLACE INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)");
    const put = (tid: string, row: Record<string, unknown> & { id: string; at: number; role: string; kind: string; text?: string }) => {
      insert.run(tid, row.id, row.at, row.role, row.kind, row.text ?? null, JSON.stringify(row));
    };

    db.exec("BEGIN");
    // 1. Receipts (within 7d vs expired vs non-string key)
    put("t-rcpt", { id: "r-old", at: now - MAILBOX_RECEIPT_WINDOW_MS - 1, parentId: null, role: "bot", kind: "note", text: "old", mailbox: { key: "k-old" } });
    put("t-rcpt", { id: "r-num", at: now - 10, parentId: "r-old", role: "bot", kind: "note", text: "num", mailbox: { key: 123 } });
    put("t-rcpt", { id: "r-new-1", at: now - 50, parentId: "r-num", role: "bot", kind: "note", text: "one", mailbox: { key: "k-1" } });
    put("t-rcpt", { id: "r-new-2", at: now - 5, parentId: "r-new-1", role: "bot", kind: "note", text: "two", mailbox: { key: "k-2" } });
    leaf.run("t-rcpt", "r-new-2");

    // 2. Asks: answered, unanswered on active path, unanswered off-branch, and thread with null active_leaf_id
    put("t-asks", { id: "a-ans", at: now - 500, parentId: null, role: "user", kind: "text", text: "answered?", quick: { state: "asked" } });
    put("t-asks", { id: "a-reply", at: now - 400, parentId: "a-ans", role: "bot", kind: "text", text: "yes", quick: { state: "answer", askId: "a-ans" } });
    put("t-asks", { id: "a-dead", at: now - 300, parentId: "a-ans", role: "user", kind: "text", text: "dead branch?", quick: { state: "asked" } });
    put("t-asks", { id: "a-open", at: now - 200, parentId: "a-reply", role: "user", kind: "text", text: "still open?", quick: { state: "asked" } });
    leaf.run("t-asks", "a-open");
    put("t-asks-noleaf", { id: "a-noleaf", at: now - 100, parentId: null, role: "user", kind: "text", text: "open no leaf", quick: { state: "asked" } });

    // 4. peerCards & handed
    put("t-rcpt", { id: "card-1", at: now - 4, parentId: "r-new-2", role: "bot", kind: "options", card: { requestId: "req1", tool: "ask_bot" } });
    put("t-rcpt", { id: "hand-1", at: now - 3, parentId: "card-1", role: "bot", kind: "text", text: "h", comm: { read: { state: "handed" } } });
    leaf.run("t-rcpt", "hand-1");

    // 5. Reports: 45 orbit-msg reports; keeps newest 40
    let repParent: string | null = null;
    for (let i = 0; i < 45; i++) {
      const id = `rep-${i}`;
      put("t-rep", { id, at: now - (100 - i) * 1000, parentId: repParent, role: "bot", kind: "note", text: `[pane 1234abcd] [CARD] from Mentor (bot-1): DONE CARD-${i} branch=fix/r${i} sha=abc1234 dirty=no\nPR ${i}` });
      repParent = id;
    }
    leaf.run("t-rep", repParent);

    // 6. paneWakes edge cases:
    // 6a. Wake note buried >80 activity rows behind leaf (exercises covering-index fallback)
    put("t-pw-deep", { id: "pw-u0", at: now - 5000, parentId: null, role: "user", kind: "text", text: "go" });
    put("t-pw-deep", { id: "pw-n1", at: now - 4000, parentId: "pw-u0", role: "bot", kind: "note", text: "[pane p1] DONE X", origin: "dev1" });
    put("t-pw-deep", { id: "pw-off", at: now - 3900, parentId: "pw-u0", role: "bot", kind: "note", text: "[pane p1] DONE OFF", origin: "dev1" });
    let dp = "pw-n1";
    for (let i = 0; i < 90; i++) {
      const id = `pw-a-${i}`;
      put("t-pw-deep", { id, at: now - 3000 + i, parentId: dp, role: "bot", kind: "activity", tool: { name: "Bash", ok: true } });
      dp = id;
    }
    leaf.run("t-pw-deep", dp);

    // 6a-user. Buried wake note with an intervening user turn >64 steps behind leaf (ends window)
    put("t-pw-deep-user", { id: "du-n1", at: now - 4000, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE U", origin: "dev1" });
    let du = "du-n1";
    for (let i = 0; i < 90; i++) {
      const id = `du-a-${i}`;
      if (i === 15) put("t-pw-deep-user", { id, at: now - 3000 + i, parentId: du, role: "user", kind: "text", text: "seen it" });
      else put("t-pw-deep-user", { id, at: now - 3000 + i, parentId: du, role: "bot", kind: "activity", tool: { name: "Bash", ok: true } });
      du = id;
    }
    leaf.run("t-pw-deep-user", du);

    // 6a-steered. Buried wake note with an intervening steered user turn >64 steps behind leaf (does NOT end window)
    put("t-pw-deep-steer", { id: "ds-n1", at: now - 4000, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE S", origin: "dev1" });
    let ds = "ds-n1";
    for (let i = 0; i < 90; i++) {
      const id = `ds-a-${i}`;
      if (i === 15) put("t-pw-deep-steer", { id, at: now - 3000 + i, parentId: ds, role: "user", kind: "text", text: "steer", steered: true });
      else put("t-pw-deep-steer", { id, at: now - 3000 + i, parentId: ds, role: "bot", kind: "activity", tool: { name: "Bash", ok: true } });
      ds = id;
    }
    leaf.run("t-pw-deep-steer", ds);

    // 6b. Peer reply activity wake (kind='activity', text non-null, comm.peer='reply', comm.wake=true)
    put("t-pw-act", { id: "act-w", at: now - 10, parentId: null, role: "bot", kind: "activity", text: "@Bot check this", origin: "dev1", comm: { peer: "reply", wake: true } });
    leaf.run("t-pw-act", "act-w");

    // 6c. Delivered note with pendingId behind deliveredId (wakes) vs behind skippedId (does not wake)
    put("t-pw-pend", { id: "pn-1", at: now - 30, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE P", origin: "dev1" });
    put("t-pw-pend", { id: "pn-u", at: now - 20, parentId: "pn-1", role: "user", kind: "text", text: "user turn" });
    put("t-pw-pend", { id: "pn-skip", at: now - 10, parentId: "pn-u", role: "bot", kind: "text", text: "done" });
    leaf.run("t-pw-pend", "pn-skip");

    // 6d. Legacy flat rows (omitted parentId) vs explicit parentId: null
    put("t-pw-flat", { id: "fl-1", at: now - 30, role: "bot", kind: "note", text: "[pane p1] DONE FLAT", origin: "dev1" });
    put("t-pw-flat", { id: "fl-2", at: now - 20, role: "bot", kind: "activity", tool: { name: "Bash", ok: true } });
    put("t-pw-root", { id: "rt-1", at: now - 30, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE ROOT", origin: "dev1" });
    put("t-pw-root", { id: "rt-2", at: now - 20, parentId: null, role: "bot", kind: "activity", tool: { name: "Bash", ok: true } });
    leaf.run("t-pw-root", "rt-2");

    // 6e. Non-local / quiet / steered user rows
    put("t-pw-steer", { id: "st-n", at: now - 30, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE S", origin: "dev1" });
    put("t-pw-steer", { id: "st-u", at: now - 20, parentId: "st-n", role: "user", kind: "text", text: "steered", steered: true });
    leaf.run("t-pw-steer", "st-u");
    put("t-pw-other", { id: "ot-n", at: now - 10, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE OTHER", origin: "other-device" });
    leaf.run("t-pw-other", "ot-n");

    // 7. A room's helper notes: waiting twice, delivered, off the bot's own chats
    put("t-room", { id: "rm-1", at: now - 30, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE R", roomWorker: { botId: "b-room" } });
    put("t-room", { id: "rm-2", at: now - 20, parentId: "rm-1", role: "bot", kind: "note", text: "[pane p1] DONE R2", roomWorker: { botId: "b-room" } });
    put("t-room", { id: "rm-3", at: now - 10, parentId: "rm-2", role: "bot", kind: "note", text: "[pane p2] DONE", roomWorker: { botId: "b-told", delivered: true } });
    put("t-gone-room", { id: "rm-4", at: now - 10, parentId: null, role: "bot", kind: "note", text: "[pane p1] DONE", roomWorker: { botId: "b-room" } });

    db.exec("COMMIT");

    const rows = findBootRows({
      dataDir: DATA_DIR,
      now,
      askThreads: ["t-asks", "t-asks-noleaf"],
      reportThreads: ["t-rep", "t-empty"],
      roomThreads: ["t-room", "t-room", "t-rep"],
      paneWakes: {
        deviceId: "dev1",
        chats: [
          { botId: "b-deep-wake", threadId: "t-pw-deep", deliveredId: "pw-u0" },
          { botId: "b-deep-done", threadId: "t-pw-deep", deliveredId: "pw-a-5" },
          { botId: "b-deep-pend", threadId: "t-pw-deep", deliveredId: "pw-a-85", pendingIds: ["pw-n1"] },
          { botId: "b-deep-offpend", threadId: "t-pw-deep", deliveredId: "pw-a-85", pendingIds: ["pw-off"] },
          { botId: "b-deep-user", threadId: "t-pw-deep-user", deliveredId: null },
          { botId: "b-deep-steer", threadId: "t-pw-deep-steer", deliveredId: null },
          { botId: "b-act", threadId: "t-pw-act", deliveredId: null },
          { botId: "b-pend-yes", threadId: "t-pw-pend", deliveredId: "pn-u", pendingIds: ["pn-1"] },
          { botId: "b-pend-skip", threadId: "t-pw-pend", deliveredId: "pn-u", skippedId: "pn-skip", pendingIds: ["pn-1"] },
          { botId: "b-flat", threadId: "t-pw-flat", deliveredId: null },
          { botId: "b-root", threadId: "t-pw-root", deliveredId: null },
          { botId: "b-steer", threadId: "t-pw-steer", deliveredId: null },
          { botId: "b-other", threadId: "t-pw-other", deliveredId: null },
        ],
      },
    });

    expect(rows.receipts).toEqual([
      { key: "k-2", id: "r-new-2", at: now - 5 },
      { key: "k-1", id: "r-new-1", at: now - 50 },
    ]);
    expect(rows.asks).toEqual([
      { threadId: "t-asks", id: "a-open", at: now - 200 },
      { threadId: "t-asks-noleaf", id: "a-noleaf", at: now - 100 },
    ]);
    expect(rows.peerCards).toEqual([{ threadId: "t-rcpt", id: "card-1" }]);
    expect(rows.handed).toEqual([{ threadId: "t-rcpt", id: "hand-1" }]);
    expect(rows.reports.map((r) => [r.threadId, r.notes.length, r.notes[0]?.id, r.notes.at(-1)?.id])).toEqual([
      ["t-rep", 40, "rep-44", "rep-5"],
      ["t-empty", 0, undefined, undefined],
    ]);
    expect(rows.paneWakes).toEqual([
      { botId: "b-deep-wake", threadId: "t-pw-deep" },
      { botId: "b-deep-pend", threadId: "t-pw-deep" },
      { botId: "b-deep-steer", threadId: "t-pw-deep-steer" },
      { botId: "b-act", threadId: "t-pw-act" },
      { botId: "b-pend-yes", threadId: "t-pw-pend" },
      { botId: "b-flat", threadId: "t-pw-flat" },
      { botId: "b-steer", threadId: "t-pw-steer" },
    ]);
    expect(rows.roomWakes).toEqual([{ botId: "b-room", threadId: "t-room" }]);
  });
});
