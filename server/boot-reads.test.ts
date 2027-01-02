import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testHome } from "./testing/test-home.ts";

import { DATA_DIR } from "./config.ts";
import { mailboxGrant, mailboxSecretFor } from "./mailbox.ts";
import { closeMessageDb, messageDatabase, workerReportFilter, workerTurnEndFilter } from "./message-db.ts";
import { loadProfileSyncSettings, PROFILE_SYNC_CHANGES_DIR, PROFILE_SYNC_FORMAT, PROFILE_SYNC_VERSION, saveProfileSyncSettings, writeSyncOperation } from "./profile-sync.ts";
import { Store, type Message } from "./store.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { CONFLICT_NOTICE } from "../shared/sync-notice.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";

const root = join(import.meta.dirname, "..");
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const home = testHome();
const userData = join(home, "user-data");
const spyLog = join(home, "main-sql.jsonl");
const syncFolder = join(home, "sync");
const BIG = 50_000;
const TAIL = 5_000;
const WINDOW_MS = 30_000;
const scope = { pane: "pane-1", teacher: "teacher-1" };
const mailId = randomUUID();
let child: ChildProcess;
let stderr = "";
let botId = "";
let threadId = "";
let teacherThread = "";
let servingAt = 0;
let servedAt = 0;

type Statement = { t: number; sql: string; params: string[]; rows?: number; at: string | null; via?: string[]; plan?: string[] };
type FsRead = { t: number; fs: string; path: string; at: string | null; via: string[] };
type Mark = { t: number; tick: true } | { t: number; serving: true };

function seed(): void {
  mkdirSync(DATA_DIR, { recursive: true });
  const store = new Store(() => ({ instanceId: "claude", model: "claude-fake" }));
  const bot = store.createBot({ name: "Big" }, { seedMessages: false });
  store.patchBot(bot.id, { notifications: false, composio: false });
  const small = store.createBot({ name: "Small" }, { seedMessages: false });
  store.patchBot(small.id, { notifications: false, composio: false });
  const teacher = store.createBot({ name: "Teacher" }, { seedMessages: false });
  store.patchBot(teacher.id, { notifications: false, composio: false });
  store.markPaneNotesDelivered(teacher.id, teacher.threadId, undefined);
  store.flushSaves();
  teacherThread = teacher.threadId;
  botId = bot.id;
  threadId = bot.threadId;
  const cutoverAt = Date.now() - 86_400_000;
  writeFileSync(join(DATA_DIR, "thread-sync-v2-cutover.json"), JSON.stringify({ version: 2, cutoverAt }));
  const deviceId = saveProfileSyncSettings(DATA_DIR, { ...loadProfileSyncSettings(DATA_DIR), folder: syncFolder }).deviceId;
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId, folder: () => null, enabled: () => false, target: () => null, bots: () => [],
    running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  void sync.close();
  const key = createHash("sha256").update(`${scope.pane}:${bot.id}:${scope.teacher}:${mailId}`).digest("hex");
  // SAFETY: a handed read needs only state and upto; the rest of comm is irrelevant to the finder.
  const markers: Array<Partial<Message> & { id: string }> = [
    { id: "mark-mail", role: "bot", kind: "note", text: "worker report", mailbox: { key } },
    { id: "mark-notice", role: "bot", kind: "activity", tool: { name: `error: ${CONFLICT_NOTICE}`, ok: false } },
    { id: "mark-after-notice", role: "user", kind: "text", text: "after the notice" },
    { id: "mark-card", role: "bot", kind: "options", card: { title: "Ask Scout?", subtitle: "", options: ["Allow", "Deny"], requestId: "req-1", tool: "ask_bot" } },
    { id: "mark-handed", role: "bot", kind: "text", text: "handed mail", comm: { read: { state: "handed", upto: 5 } } as Message["comm"] },
  ];
  // a resumed ask starts the turn the user asked for, which loads its chat; in the big chat that would hide any boot walk of it
  const ask = { id: "mark-ask", at: Date.now() - 60_000, parentId: null, role: "user", kind: "text", text: "quick question?", quick: { state: "asked" } } satisfies Partial<Message>;
  for (let sequence = 1; sequence <= 200; sequence++) {
    writeSyncOperation(syncFolder, { format: PROFILE_SYNC_FORMAT, version: PROFILE_SYNC_VERSION, operationId: `gone-${sequence}`, deviceId: "peer-device", sequence, recordedAt: cutoverAt, entity: "bot", entityId: `gone-${sequence}`, deleted: true });
  }
  const db = messageDatabase();
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  db.exec("BEGIN");
  let parentId: string | null = null;
  const start = cutoverAt - 30 * 86_400_000;
  for (let index = 0; index < BIG; index++) {
    // worker launches with no report or request, as in most long chats
    const launch = index % 50 === 25;
    const row: Partial<Message> & { id: string; at: number } = { id: `row-${index}`, at: start + index, parentId, role: index % 2 ? "bot" : "user", kind: launch ? "launch" : "text",
      text: launch ? `Launched Job${index}\nSession: ${index.toString(16).padStart(8, "0")}-0000-4000-a000-000000000000` : `row ${index} ${"x".repeat(200)}` };
    insert.run(threadId, row.id, row.at, row.role!, row.kind!, row.text!, JSON.stringify(row));
    parentId = row.id;
  }
  for (const [index, marker] of markers.entries()) {
    const row = { at: Date.now() - 60_000 + index, parentId, ...marker };
    insert.run(threadId, row.id, row.at, row.role!, row.kind!, row.text ?? null, JSON.stringify(row));
    parentId = row.id;
  }
  const leaf = db.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id");
  leaf.run(threadId, parentId);
  insert.run(small.threadId, ask.id, ask.at, ask.role, ask.kind, ask.text, JSON.stringify(ask));
  leaf.run(small.threadId, ask.id);
  // a pane note left undelivered behind a long run of bot rows: the boot wake walks back to the user's turn
  let tail: string | null = null;
  const tailRows: Array<Partial<Message> & { id: string }> = [
    { id: "pane-ask", role: "user", kind: "text", text: "Run worker" },
    ...Array.from({ length: TAIL }, (_, index) => ({ id: `pane-row-${index}`, role: "bot" as const, kind: "text" as const, text: `working ${index}` })),
    { id: "pane-note", role: "bot", kind: "note", text: "[pane worker01] DONE: verified", origin: deviceId },
  ];
  for (const [index, message] of tailRows.entries()) {
    const row: Partial<Message> & { id: string; at: number } = { at: start + index, parentId: tail, ...message };
    insert.run(teacher.threadId, row.id, row.at, row.role!, row.kind!, row.text ?? null, JSON.stringify(row));
    tail = row.id;
  }
  leaf.run(teacher.threadId, tail);
  const task = bot.tasks![0]!;
  db.prepare("INSERT INTO sync_v2_store VALUES (?, ?, ?, ?, ?, 0, 1, 0)").run(threadId, bot.id, "sync-big", task.title, task.createdAt);
  db.prepare("INSERT INTO sync_v2_notices VALUES (?, 0)").run(threadId);
  db.exec("COMMIT");
  closeMessageDb();
}

function logged(): Array<Statement | FsRead | Mark> {
  // SAFETY: main-sql-spy.ts writes one Statement, fs read or mark per line.
  return readFileSync(spyLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Statement | FsRead | Mark);
}

function statements(rows = logged()): Statement[] {
  return rows.filter((row): row is Statement => "sql" in row);
}

// Cut by the log's order, not by this process's clock: that one can run ahead of the server's and count the first page's own reads as boot reads.
function beforeServing(): Statement[] {
  const rows = logged();
  return statements(rows.slice(0, rows.findIndex((row) => "serving" in row)));
}

function plans(rows: Statement[]): Map<string, string[]> {
  return new Map(rows.flatMap((row) => (row.plan ? [[row.sql, row.plan] as const] : [])));
}

// A PK point read or join, or a newest-first page with no JSON filter; anything else reads rows it does not return.
function keyed(row: Statement, plan: string[] | undefined): boolean {
  const sql = row.sql.replace(/\s+/g, " ").trim();
  if (/^(CREATE|PRAGMA|INSERT)\b/i.test(sql)) return true;
  const names = new Set(["messages", ...[...sql.matchAll(/\bmessages\s+(?:AS\s+)?(\w+)/gi)].map((hit) => hit[1]!)
    .filter((name) => !/^(WHERE|JOIN|ON|SET|ORDER|GROUP|LIMIT|CROSS|LEFT|INNER|USING|VALUES)$/i.test(name))]);
  const reads = (plan ?? []).filter((detail) => /^(SCAN|SEARCH) (\w+)/.test(detail) && names.has(/^(?:SCAN|SEARCH) (\w+)/.exec(detail)![1]!));
  if (!plan || !reads.length) return false;
  // These exact predicates are materialized by the partial indexes. Require
  // one indexed seek and a bounded page, with no residual JSON filter.
  const predicate = sql.split(" WHERE ")[1];
  if (reads.length === 1 && plan.length === 1) {
    if (predicate === "thread_id = ? AND kind = 'note' AND json_extract(json, '$.workerPermission') = 'open' LIMIT 1"
      && /^SEARCH messages USING (?:COVERING )?INDEX messages_wait \(thread_id=\?\)$/.test(reads[0]!)) return true;
    if (predicate === "thread_id = ? AND kind = 'note' AND json_extract(json, '$.workerPermission') = 'open' AND rowid < ? ORDER BY rowid DESC LIMIT ?"
      && /^SEARCH messages USING (?:COVERING )?INDEX messages_wait \(thread_id=\? AND rowid<\?\)$/.test(reads[0]!)) return true;
    if (predicate === `thread_id = ? AND ${workerReportFilter} LIMIT 1`
      && /^SEARCH messages USING (?:COVERING )?INDEX messages_worker_reports \(thread_id=\?\)$/.test(reads[0]!)) return true;
    if (predicate === `thread_id = ? AND ${workerTurnEndFilter} LIMIT 1`
      && /^SEARCH messages USING (?:COVERING )?INDEX messages_turn_end \(thread_id=\?\)$/.test(reads[0]!)) return true;
    if (predicate === `thread_id = ? AND rowid <= ? AND rowid > ? AND ${workerReportFilter} ORDER BY rowid DESC LIMIT 64`
      && /^SEARCH messages USING (?:COVERING )?INDEX messages_worker_reports \(thread_id=\? AND rowid>\? AND rowid<\?\)$/.test(reads[0]!)) return true;
  }
  if (reads.every((detail) => /^SEARCH \w+ USING (?:COVERING )?(?:INDEX|PRIMARY KEY)\b.* \(thread_id=\? AND (?:id|<expr>)=\?\)$/.test(detail))) return true;
  const where = sql.split(/\bWHERE\b/i).slice(1).join(" WHERE ");
  return /\bORDER BY [\w.]+ DESC LIMIT\b/i.test(sql) && !/json_(extract|type)\(/i.test(where) && reads.every((detail) => detail.startsWith("SEARCH"));
}

function scans(rows: Statement[]): string[] {
  const planOf = plans(rows);
  const seen = new Set<string>();
  return rows.filter((row) => !keyed(row, planOf.get(row.sql))).flatMap((row) => {
    const line = `main-thread scan of messages at boot: ${row.sql.replace(/\s+/g, " ").trim()} (${row.at}). Find the rows in server/boot-reads-worker.ts and apply them by id (ARCH-STARTUP).`;
    if (seen.has(line)) return [];
    seen.add(line);
    return [line];
  });
}

// Only the incomplete block after the last multiple of 64 can still need a JSON check.
const wakeTail = "rowid BETWEEN max(?2, (SELECT MAX(rowid) FROM messages) / 64 * 64 + 1) AND ?3";
const wakeFilter = "(kind = 'note' OR (role = 'user' AND kind = 'text') OR (kind = 'activity' AND json_extract(json, '$.comm.peer') = 'reply' AND json_extract(json, '$.comm.wake') = 1))";
const wakePoint = "SELECT json FROM messages WHERE thread_id = ? AND rowid = ? AND (rowid IN (?, ?) OR " + wakeFilter + ")";
const wakeQuery = "SELECT position FROM wake_rows WHERE thread_id = ?1 AND position BETWEEN ?2 AND ?3"
  + ` UNION SELECT rowid FROM messages WHERE thread_id = ?1 AND ${wakeTail}`
  + " AND " + wakeFilter
  + " UNION SELECT ?4 WHERE ?4 BETWEEN ?2 AND ?3 UNION SELECT ?5 WHERE ?5 BETWEEN ?2 AND ?3 ORDER BY 1 DESC";

function boundedWakeRead(sql: string, plan: string[]): boolean {
  if (sql === wakePoint) return plan.length === 1 && plan[0] === "SEARCH messages USING INTEGER PRIMARY KEY (rowid=?)";
  if (sql !== wakeQuery) return false;
  const seeks = plan.filter(detail => /^(SEARCH|SCAN) (messages|wake_rows)\b/.test(detail));
  return seeks.length === 3 && seeks[0] === "SEARCH wake_rows USING PRIMARY KEY (thread_id=? AND position>? AND position<?)"
    && seeks[1] === "SEARCH messages USING INDEX messages_thread (thread_id=? AND rowid>? AND rowid<?)"
    && seeks[2] === "SEARCH messages";
}

// After paint: a JSON filter that is not a key lookup, or every row of one chat with no LIMIT.
function unbounded(rows: Statement[]): string[] {
  const planOf = plans(rows);
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const plan = planOf.get(row.sql) ?? [];
    const sql = row.sql.replace(/\s+/g, " ").trim();
    // SQLite answers a lone MIN/MAX on an indexed column from one index entry
    if (keyed(row, plan) || boundedWakeRead(sql, plan) || /^SELECT (?:MAX|MIN)\(\w+\)(?: AS \w+)? FROM messages WHERE thread_id = \?$/i.test(sql)) return [];
    const where = sql.split(/\bWHERE\b/i).slice(1).join(" WHERE ");
    const json = /json_(extract|type)\(/i.test(where);
    const whole = row.params.includes(threadId) && !/\bLIMIT\b/i.test(sql)
      && plan.some((detail) => /^SCAN (m|messages)\b/.test(detail) || /USING (?:COVERING )?INDEX (?:messages_thread|messages_thread_at|sqlite_autoindex_messages_1) \(thread_id=\?\)$/.test(detail));
    if (!json && !whole) return [];
    const line = `main-thread ${json ? "JSON filter" : "whole-chat read"} after paint: ${sql} (${[row.at, ...(row.via ?? [])].join(" < ")}). Bound it to a key or a LIMITed page, or move it to server/boot-reads-worker.ts (ARCH-STARTUP).`;
    if (seen.has(line)) return [];
    seen.add(line);
    return [line];
  });
}

// The first page's cold reads: a chat's page or the profile sync change log, read on the thread that serves the app.
function firstPageReads(rows: Array<Statement | FsRead>): string[] {
  const changes = join(syncFolder, PROFILE_SYNC_CHANGES_DIR);
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const via = [row.at, ...(row.via ?? [])].join(" < ");
    const line = "fs" in row
      ? row.path.startsWith(changes) && `main-thread ${row.fs} of the profile sync change log (${via}). Read it with readSyncOperationsAsync in server/profile-sync.ts (STARTUP-ROOT).`
      : row.params.includes(threadId) && (row.rows ?? 0) > 1
        && `main-thread page of a cold chat: ${row.sql.replace(/\s+/g, " ").trim()} (${via}). Read it in server/cold-thread-worker.ts (STARTUP-ROOT).`;
    if (!line || seen.has(line)) return [];
    seen.add(line);
    return [line];
  });
}

function rows(): Map<string, Message> {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try {
    // SAFETY: json is the stored Message the server wrote.
    const found = db.prepare("SELECT json FROM messages WHERE id LIKE 'mark-%'").all() as Array<{ json: string }>;
    // SAFETY: json is the stored Message the server wrote.
    return new Map(found.map((row): [string, Message] => { const message = JSON.parse(row.json) as Message; return [message.id, message]; }));
  } finally {
    db.close();
  }
}

// each wake leaves its turn's rows under the note, or a failed-wake line when the stub engine refuses the turn
function woken(): number {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try {
    // SAFETY: COUNT(*) returns one integer row.
    return (stderr.match(/pane wake failed/g)?.length ?? 0) + (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = 'pane-note'").get(teacherThread) as { n: number }).n;
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  mkdirSync(home, { recursive: true });
  seed();
  mailboxSecretFor(userData);
  child = spawnHarness(process.execPath, ["--import", pathToFileURL(join(root, "server", "testing", "main-sql-spy.ts")).href, join(root, "server", "index.ts")], {
    cwd: root,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: DATA_DIR, OMB_PORT: String(port), OMB_USER_DATA: userData,
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_THREAD_SYNC_V2: "1", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1", WINK_SQL_SPY: spyLog, WINK_SQL_SPY_FS: syncFolder,
    },
  });
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  const end = Date.now() + 90_000;
  for (;;) {
    // the client's own page size: an unpaginated /api/bots reads every chat whole by design
    if ((await harnessFetch(`${base}/api/bots?messages=200`).catch(() => null))?.status === 200) {
      servingAt = logged().find((row) => "serving" in row)!.t;
      servedAt = Date.now();
      break;
    }
    if (child.exitCode !== null || Date.now() > end) throw new Error(`server start: ${stderr.slice(-4000)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // the first page asks for the sync status beside its chats
  expect((await harnessFetch(`${base}/api/profile-sync`)).status).toBe(200);
}, 120_000);

afterAll(async () => {
  if (!child || child.exitCode !== null) return;
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill();
  await ended;
}, 30_000);

describe("boot reads of messages.db", () => {
  it("before serving, the main thread reads messages only by key or newest page", () => {
    expect(scans(beforeServing())).toEqual([]);
  });

  it("answers the first chat list without walking worker history in chats with no report or request", () => {
    const walks = statements().filter((row) => row.t >= servingAt && row.t <= servedAt && /\bworker_step(?:s|_rows)\b/.test(row.sql));
    expect(walks.map((row) => `${row.sql.replace(/\s+/g, " ").trim()} (${[row.at, ...(row.via ?? [])].join(" < ")})`)).toEqual([]);
  });

  it("before serving, the main thread walks no chat's tail for pane wakes", () => {
    const walks = new Set(beforeServing().filter((row) => row.params.includes(teacherThread))
      .map((row) => `main-thread walk of a cold chat before serving: ${row.sql.replace(/\s+/g, " ").trim()} (${[row.at, ...(row.via ?? [])].join(" < ")}). Find the wake in server/boot-reads-worker.ts after paint (ARCH-STARTUP).`));
    expect([...walks]).toEqual([]);
  });

  it("handles each boot marker once by the end of the first 30 s", async () => {
    const response = await harnessFetch(`${base}/api/mailbox`, {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-orbit-pane": scope.pane, "x-orbit-bot": botId, "x-orbit-teacher": scope.teacher,
        authorization: `Bearer ${mailboxGrant(mailboxSecretFor(userData), scope.pane, botId, scope.teacher)}`,
      },
      body: JSON.stringify({ text: "worker report", messageId: mailId }),
    });
    expect(await response.json()).toEqual({ ok: true, id: "mark-mail" });
    const handled = () => {
      const marks = rows();
      return {
        notice: marks.has("mark-notice"),
        reparented: marks.get("mark-after-notice")?.parentId,
        ask: marks.get("mark-ask")?.quick?.state !== "asked",
        queued: Boolean(marks.get("mark-ask")?.queueId),
        card: marks.get("mark-card")?.card?.dismissed,
        handed: marks.get("mark-handed")?.comm?.read?.state,
        woken: woken(),
      };
    };
    const want = { notice: true, reparented: "mark-notice", ask: true, queued: true, card: true, handed: "read", woken: 1 };
    while (Date.now() < servingAt + WINDOW_MS && JSON.stringify(handled()) !== JSON.stringify(want)) await new Promise((resolve) => setTimeout(resolve, 250));
    expect(handled()).toEqual(want);
    const notes = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      expect(notes.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND kind = 'note'").get(threadId)).toEqual({ n: 1 });
    } finally {
      notes.close();
    }
  }, WINDOW_MS + 10_000);

  it("for 30 s after serving, reads only keyed or bounded rows on the main thread", async () => {
    await vi.waitFor(() => expect(logged().at(-1)!.t).toBeGreaterThanOrEqual(servingAt + WINDOW_MS), { timeout: WINDOW_MS + 5_000, interval: 500 });
    expect(unbounded(statements().filter((row) => row.t >= servingAt && row.t < servingAt + WINDOW_MS))).toEqual([]);
    expect(woken()).toBe(1);
  }, WINDOW_MS + 10_000);

  it("rejects wake filters that lost their page boundary or their indexed seek", () => {
    const plan = ["SEARCH wake_rows USING PRIMARY KEY (thread_id=? AND position>? AND position<?)",
      "SEARCH messages USING INDEX messages_thread (thread_id=? AND rowid>? AND rowid<?)", "SEARCH messages"];
    const row = { sql: wakeQuery, plan, t: 0, params: [threadId], at: null };
    expect(unbounded([{ ...row, sql: wakeQuery.replace(wakeTail, "rowid BETWEEN ?2 AND ?3") }])).toHaveLength(1);
    expect(unbounded([{ ...row, plan: [plan[0]!, "SCAN messages", plan[2]!] }])).toHaveLength(1);
    expect(unbounded([{ ...row, plan: undefined }])).toHaveLength(1);
    expect(unbounded([{ ...row, sql: wakePoint, plan: ["SCAN messages"] }])).toHaveLength(1);
    expect(unbounded([{ ...row, sql: "SELECT json FROM messages WHERE thread_id = ? AND json_extract(json, '$.comm.wake') = 1",
      plan: ["SEARCH messages USING INDEX messages_thread (thread_id=?)"] }])).toHaveLength(1);
  });

  it("reads the first page's cold chat tails and sync change log off the main thread", () => {
    expect(firstPageReads(logged().filter((row): row is Statement | FsRead => ("sql" in row || "fs" in row) && row.t < servingAt + WINDOW_MS))).toEqual([]);
  });
});

describe("boot rows", () => {
  it("marks receipts unread when a shutdown before paint skips the read", async () => {
    const { bootReads, skipBootReads } = await import("./boot-reads.ts");
    skipBootReads();
    expect(await bootReads()).toEqual({ receipts: null, asks: [], peerCards: [], handed: [], reports: [], paneWakes: [], roomWakes: [] });
  });
});
