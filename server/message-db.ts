// SQLite persistence for thread transcripts.
//
// messages-<threadId>.json rewrote the WHOLE thread file on every append —
// a long computer-use thread reaches megabytes, so each new message cost
// more disk than the last. This store writes deltas instead: one INSERT
// per message, one UPDATE per patch, and reads a thread once into the
// Store's in-memory cache. node:sqlite (built into Node ≥23.4) keeps it
// dependency-free — nothing new to bundle for the packaged app.
//
// Legacy JSON thread files import lazily: the first read of a thread with
// no rows pulls the old file in, after which the DB is the source of
// truth (the JSON file is left behind as a one-time backup).
import { once } from "node:events";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { setImmediate as endOfTurn } from "node:timers";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";

import { askStates, isOpenRequest, shownAnswer, takenBack, webhookWork } from "../shared/open-question.ts";
import { placesBefore } from "../shared/path-rows.ts";
import { linkOldLines, roomOrder, type RoomLine } from "../shared/room-order.ts";
import { termVerb } from "../shared/tool-verb.ts";
import { answerRows, isNewReply, isWorkingNote } from "../src/lib/shown-message.ts";

import { canWait } from "./chat-tail.ts";
import { DATA_DIR } from "./config.ts";
import { cleanExcerpt, hasNoun, loneNoun } from "./recall-row.ts";
import { drawnWords } from "./replies.ts";
import { BLOCK_ROWS, searchIndexFile, type BlockRow, type FoundRow, type SearchIndex } from "./search-index.ts";
import type { Message, TaskRecord } from "./store.ts";
import { redactToolMessage } from "./tool-detail.ts";

const DB_FILE = () => join(DATA_DIR, "messages.db");

let clearing: Promise<void> | undefined;

/** Lets tests inspect the index and its log after the background sweep. */
export function searchWiped(): Promise<void> | undefined {
  return clearing;
}

class MessageDatabase extends DatabaseSync {
  private pending: Array<Array<() => void>> = [];
  private commit?: Promise<void>;
  private committed?: () => void;
  readonly version = this.prepare("PRAGMA data_version");
  pageState?: StatementSync;
  workerPosition?: StatementSync;
  emptyMedia?: Map<string, string>;

  /** An import can span several turns under the caller's own BEGIN. */
  written() {
    if (this.isOpen && this.isTransaction) return this.commit ??= new Promise<void>((resolve) => { this.committed = resolve; });
  }

  override close(): void {
    super.close();
    this.committed?.();
  }

  // When the caller owns BEGIN, a temp row survives exactly the savepoints that keep the import.
  deferImport(effects: Array<() => void>) {
    this.prepare("INSERT INTO pending_imports VALUES (?)").run(this.pending.length);
    this.pending.push(effects);
  }

  override exec(sql: string): void {
    super.exec(sql);
    if (this.isTransaction) return;
    this.committed?.();
    this.committed = undefined;
    this.commit = undefined;
    if (!this.pending.length) return;
    const pending = this.pending;
    this.pending = [];
    const kept = this.prepare("SELECT id FROM pending_imports ORDER BY id").all();
    super.exec("DELETE FROM pending_imports");
    for (const { id } of kept) for (const effect of pending[Number(id)]!) effect();
  }
}

let handle: MessageDatabase | null = null;
let handlePath: string | null = null;
let opened = 0;
let fileSeen = false;
/** Each chat's newest message time, dropped by whatever writes the chat. */
const lastTimes = new Map<string, number | null>();
let lastVersion: string | undefined;
// never cleared: a thread deleted and re-created can reuse its rowids, so only this count tells the two apart
const changes = new Map<string, number>();
export const threadEdits = (threadId: string) => changes.get(threadId) ?? 0;
let transactionKeys = 0;
const changeListeners = new Set<(threadId: string, id: string, deleted: boolean) => void>();

// A partial index lets a cold page seek past ordinary notes. The parser still
// checks the report header and session before a candidate can affect status.
export const workerReportFilter = "role = 'bot' AND kind = 'note' AND text GLOB '[[]pane *' " +
  "AND (instr(text, 'DONE ') OR instr(text, 'FAIL ') OR instr(text, 'BLOCKED ')) " +
  "AND json_extract(json, '$.workerSessionId') IS NOT NULL";
/** A launch row whose pane is still open, on this PC or another. */
const openLaunch = (json: string) => `json_extract(${json}, '$.workerActivity.open') = 1`;
/** The first eight characters of the session a launch step's text names. */
export const launchPane = "substr(json, instr(json, '\\nSession: ') + 11, 8)";
// A Codex turn ending counts as a finished report without a DONE line.
export const workerTurnEndFilter = "kind = 'note' AND json_extract(json, '$.queuedReport.turnEnded') = 1";

const askCard = (row: string) => `${row}kind = 'options' AND json_extract(${row}json, '$.card.askUser') = 1 AND coalesce(json_extract(${row}json, '$.card.requestId'), '') = ''`;
/** Every line answersQuestion takes, and a few it does not. */
export const typedRow = (row: string) => `${row}role = 'user' AND ${row}kind = 'text' AND json_extract(${row}json, '$.from') IS NULL AND json_extract(${row}json, '$.webhook') IS NOT 1 AND coalesce(json_extract(${row}json, '$.author.kind'), 'host') = 'host'`;
/** The rows askStates reads; ask_rows names each. */
export const askRow = (row: string) => `((${askCard(row)}) OR (${typedRow(row)}))`;
// the characters JavaScript's trim() takes off
const SPACES = [9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279];
export const askWords = (text: string) => `substr(trim(coalesce(${text}, ''), char(${SPACES.join()})), 1, 64)`;
// words never start with a space, so these two never meet a line's own
export const askLink = (id: string) => `' ' || coalesce(${id}, '')`;
/** The same for every title answerPrefix quotes alike. */
export const askQuestion = (title: string) => `'  ' || substr(${SPACES.reduce((text, space) => `replace(${text}, char(${space}), '')`, `coalesce(${title}, '')`)}, 1, 32)`;
export const ASK_KEYS = { card: 0, older: 1, open: 2 } as const;
export const askState = (row: string) => `CASE WHEN coalesce(json_extract(${row}json, '$.card.answered'), '') <> '' OR json_extract(${row}json, '$.card.dismissed') = 1 THEN ${ASK_KEYS.card} ` +
  `WHEN json_extract(${row}json, '$.card.staysOpen') = 1 THEN ${ASK_KEYS.open} ELSE ${ASK_KEYS.older} END`;
/** A card as one, by whether it could still wait and by its question; a line by the card it names, or by its own words. */
const askKeys = (row: string) => `CASE WHEN ${row}kind = 'options' THEN json_array(${ASK_KEYS.card}, ${askState(row)}, ${askQuestion(`json_extract(${row}json, '$.card.subtitle')`)}) ` +
  `WHEN json_type(${row}json, '$.answersCard') IS NOT NULL THEN json_array(${askLink(`json_extract(${row}json, '$.answersCard')`)}) ELSE json_array(${askWords(`${row}text`)}) END`;
/** A typed line is noted with the rest of its 64 rows: one more page per saved line made each save half as slow again. */
export const ASK_BATCH = 64;

const quickAskFilter = "role = 'user' AND kind = 'text' AND json_extract(json, '$.quick.state') = 'asked'";
const MARKDOWN_LINK_MARKS = ["](", "]:"] as const;
const FILE_TAG_MARKS = ["<file:", "<attached-file"] as const;
export const LINK_MARKS = [...MARKDOWN_LINK_MARKS, ...FILE_TAG_MARKS] as const;
const linkFilter = (text: string) => `(${MARKDOWN_LINK_MARKS.map((mark) => `instr(${text}, '${mark}')`).join(" OR ")} OR (instr(${text}, '<') AND (${FILE_TAG_MARKS.map((mark) => `instr(lower(${text}), '${mark}')`).join(" OR ")})))`;
const replySlot = (row: string) => `'slot:' || coalesce(json_extract(${row}.json, '$.roomReplyId'), '')`;
const lookups = (row: string) => `json_array(${replySlot(row)}, CASE WHEN ${linkFilter(row + ".text")} THEN 'link' END,
  CASE WHEN json_extract(${row}.json, '$.roomEntryId') IS NOT NULL THEN 'entry' END)`;

// A new index on messages belongs here: in open() it would read a big file whole before anything answers. Queries must work without it.
const OPTIONAL_INDEXES = [
  { name: "messages_turn_end", on: "thread_id", where: workerTurnEndFilter },
  { name: "messages_compaction", on: "thread_id", where: "kind = 'compaction'" },
  { name: "messages_note", on: "thread_id", where: "kind = 'note'" },
  { name: "messages_note_at", on: "at", where: "kind = 'note' AND json_type(json, '$.mailbox.key') = 'text'" },
  { name: "messages_quick_ask", on: "thread_id", where: quickAskFilter },
  { name: "messages_quick_answer", on: "thread_id, json_extract(json, '$.quick.askId')", where: "role = 'bot' AND kind = 'text' AND json_extract(json, '$.quick.askId') IS NOT NULL" },
  { name: "messages_wake_reply", on: "thread_id", where: "kind = 'activity' AND text IS NOT NULL AND json_extract(json, '$.comm.peer') = 'reply' AND json_extract(json, '$.comm.wake') = 1" },
];
/** 16 MB: up to here even a cold disk reads the file in a moment, so open() builds its indexes at once. */
const SMALL_FILE_PAGES = 4_096;

const checkedIndexes = new WeakMap<DatabaseSync, { schema: number; missing: typeof OPTIONAL_INDEXES }>();

export function missingIndexes(handle: DatabaseSync) {
  // A rolled-back schema change can reuse its version number.
  const schema = handle.isTransaction ? undefined : Number(handle.prepare("PRAGMA schema_version").get()!.schema_version);
  const checked = checkedIndexes.get(handle);
  if (checked && checked.schema === schema) return checked.missing;
  const built = new Set(handle.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all().map((row) => row.name));
  const missing = OPTIONAL_INDEXES.filter(({ name }) => !built.has(name));
  if (schema !== undefined) checkedIndexes.set(handle, { schema, missing });
  return missing;
}

const createIndex = ({ name, on, where }: (typeof OPTIONAL_INDEXES)[number]) => `CREATE INDEX IF NOT EXISTS ${name} ON messages(${on}) WHERE ${where}`;

/** Builds one missing index a turn, so whatever waits runs in between. A failure leaves the rest to the next start. */
export async function buildOptionalIndexes(): Promise<void> {
  try {
    for (const index of missingIndexes(db())) {
      await setImmediate();
      db().exec(createIndex(index));
    }
  } catch (error) {
    console.warn("messages db: could not build optional indexes; will retry on next start", error);
  }
}

/** What a step's message says of its parent: NULL for a flat legacy row, '' for a branch root. */
export const stepParent = (json: string) => `CASE WHEN json_type(${json}, '$.parentId') IS NOT NULL THEN coalesce(json_extract(${json}, '$.parentId'), '') END`;
// Any other step only names its parent, so its text stays in the message alone.
const stepRow = (row: string) => `${row}.id, ${stepParent(`${row}.json`)}, (SELECT rowid FROM messages WHERE thread_id = ${row}.thread_id AND id = json_extract(${row}.json, '$.parentId')), CASE WHEN ${row}.kind IN ('launch', 'note') OR json_extract(${row}.json, '$.workerPermission') IS NOT NULL THEN ${row}.json END`;
const STEP_ROWS = `SELECT s.thread_id, s.position, ${stepRow("m")} FROM worker_steps s CROSS JOIN messages m ON m.rowid = s.position AND m.thread_id = s.thread_id WHERE s.thread_id = ? AND s.position > ? AND s.position <= ?`;
const STEP_FILL_ROWS = 32;
/** A user row that carries the key of its send; sent_lines names each. */
export const sentLine = (row: string) => `${row}role = 'user' AND json_extract(${row}json, '$.sendId') IS NOT NULL`;
const wakeRow = (row: string) => `(${row}kind = 'note' OR (${row}role = 'user' AND ${row}kind = 'text') OR
  (${row}kind = 'activity' AND json_extract(${row}json, '$.comm.peer') = 'reply' AND json_extract(${row}json, '$.comm.wake') = 1))`;
/** Tables that name rows of messages by a key. Triggers keep them; rows from before a table are noted after the first paint. */
const ROW_LISTS = {
  sent_lines: { column: "send_id", key: "json_extract(json, '$.sendId')", from: "messages NOT INDEXED", where: sentLine("") },
  ask_rows: { column: "key", key: "value", from: `messages NOT INDEXED CROSS JOIN json_each(${askKeys("messages.")})`, where: askRow("messages.") },
  lookup_rows: { column: "key", key: "value", from: `messages NOT INDEXED CROSS JOIN json_each(${lookups("messages")})`, where: "value IS NOT NULL" },
  wake_rows: { column: "id", key: "messages.id", from: "messages NOT INDEXED", where: wakeRow("") },
};
/** What row_keys finds a row by: a helper's note by its pane, a handoff's line by its mail key. */
const rowKey = (row: string) => `CASE WHEN ${row}kind <> 'note' THEN json_extract(${row}json, '$.comm.mailKey') WHEN ${row}text GLOB '[[]pane *]*' THEN substr(${row}text, 1, instr(${row}text, ']')) END`;
export const paneKey = (sessionId: string) => `[pane ${sessionId.slice(0, 8)}]`;
type RowList = keyof typeof ROW_LISTS;
/** The rows a list may still lack: those up to `last`. */
export type ListStep = { fill: RowList; last: number };
/** The keys a step found, as JSON, and the row it stopped above. */
export type ListRows = { rows: string; from: number };
const LIST_STEP_ROWS = 1_024;
const LIST_STEP_KEYS = 256;
const listRows = (list: RowList, after: string, last: string) =>
  `SELECT thread_id, ${ROW_LISTS[list].key}, messages.rowid FROM ${ROW_LISTS[list].from} WHERE messages.rowid > ${after} AND messages.rowid <= ${last} AND ${ROW_LISTS[list].where}`;

/** Chats whose steps are still only in their messages. */
export function unfilledStepChats(handle: DatabaseSync): string[] {
  return handle.prepare("SELECT thread_id FROM worker_steps_unfilled").all().map((row) => String(row.thread_id));
}

/** Runs a query over a chat's steps, a few at a time. */
function* stepPages(handle: DatabaseSync, threadId: string, query: string): Generator<void> {
  const last = handle.prepare(`SELECT MAX(position) AS last FROM (SELECT position FROM worker_steps WHERE thread_id = ? AND position > ? ORDER BY position LIMIT ${STEP_FILL_ROWS})`);
  const page = handle.prepare(query);
  for (let from = 0, to: number; (to = Number(last.get(threadId, from)!.last)); from = to) {
    page.all(threadId, from, to);
    yield;
  }
}

/** Reads what fillWorkerSteps will read, so the thread that serves the app finds it in the system's cache. */
export function readUnfilledSteps(handle: DatabaseSync, threadId: string): void {
  for (const _ of stepPages(handle, threadId, STEP_ROWS));
}

function* fillSteps(handle: DatabaseSync): Generator<void> {
  for (const threadId of unfilledStepChats(handle)) {
    yield* stepPages(handle, threadId, `INSERT INTO worker_step_rows ${STEP_ROWS} ON CONFLICT DO NOTHING`);
    handle.prepare("DELETE FROM worker_steps_unfilled WHERE thread_id = ?").run(threadId);
  }
}

export type ChatJumps = { threadId: string; positions: number[] };

/** The chats jumps_unread still names, the one with the newest message first. */
export function unreadJumpChats(handle: DatabaseSync): string[] {
  const newest = (column: string) => `(SELECT MAX(${column}) FROM messages WHERE thread_id = jumps_unread.thread_id)`;
  return handle.prepare(`SELECT thread_id FROM jumps_unread ORDER BY ${newest("at")} DESC, ${newest("rowid")} DESC`).all().map((row) => String(row.thread_id));
}

/** The rows that do not follow the row stored before them. It reads the chat's whole parent and id indexes, so only a worker calls it. */
export function chatJumpsOn(handle: DatabaseSync, threadId: string): ChatJumps {
  // SAFETY: These projections select SQLite's rowid with the message's parentId or id TEXT, both covered by an index.
  const parents = handle.prepare("SELECT rowid AS position, json_extract(json, '$.parentId') AS parent FROM messages WHERE thread_id = ?").all(threadId) as Array<{ position: number; parent: string | null }>;
  const parentAt = new Map(parents.map((row) => [row.position, row.parent]));
  // SAFETY: as above.
  const rows = handle.prepare("SELECT rowid AS position, id FROM messages WHERE thread_id = ?").all(threadId) as Array<{ position: number; id: string }>;
  const flat = new Set(handle.prepare("SELECT rowid AS position FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') IS NULL AND json_type(json, '$.parentId') IS NULL").all(threadId).map((row) => row.position));
  rows.sort((a, b) => a.position - b.position);
  return { threadId, positions: rows.flatMap(({ position }, i) => (flat.has(position) || parentAt.get(position) === rows[i - 1]?.id ? [] : [position])) };
}

/** The same for every chat still unread. */
export const unreadJumpsOn = (handle: DatabaseSync): ChatJumps[] => unreadJumpChats(handle).map((threadId) => chatJumpsOn(handle, threadId));

function* fillJumps(handle: DatabaseSync, chats: readonly ChatJumps[]): Generator<void> {
  const save = handle.prepare("INSERT INTO worker_steps SELECT thread_id, rowid FROM messages WHERE thread_id = ? AND rowid IN (SELECT value FROM json_each(?)) ON CONFLICT DO NOTHING");
  for (const { threadId, positions } of chats) {
    for (let at = 0; at < positions.length; at += STEP_FILL_ROWS) {
      save.run(threadId, JSON.stringify(positions.slice(at, at + STEP_FILL_ROWS)));
      yield;
    }
    handle.prepare("DELETE FROM jumps_unread WHERE thread_id = ?").run(threadId);
  }
}

/** Saves each chat as it comes, a few rows a turn, so it is whole before the next is read. A failure leaves the rest to the next start. */
export async function saveJumps(chats: Iterable<ChatJumps> | AsyncIterable<ChatJumps>): Promise<void> {
  const database = db();
  try {
    if (!database.prepare("SELECT 1 FROM jumps_unread").get()) return;
    await withLogKept(async () => {
      for await (const chat of chats) for (const _ of fillJumps(database, [chat])) await setImmediate();
    });
  } catch (error) {
    console.warn("messages db: could not save where older chats branch; will retry on next start", error);
  }
}

/** The newest row `list` may still lack; undefined once it is whole. */
export function unfilledRows(handle: DatabaseSync, list: RowList): number | undefined {
  const left = handle.prepare(`SELECT last FROM ${list}_unfilled`).get();
  return left && Number(left.last);
}

/** What each list still lacks, newest first. A step is saved before the next is taken, so the next start goes on from there. */
function* listSteps(handle: DatabaseSync): Generator<ListStep> {
  // SAFETY: these are the keys of ROW_LISTS.
  for (const fill of Object.keys(ROW_LISTS) as RowList[]) {
    for (let last = unfilledRows(handle, fill); last; last = unfilledRows(handle, fill)) yield { fill, last };
  }
}

/** Finds the keys of a step. It reads every row on the way, and where in the list each key goes, so on a big file only a worker calls it. */
export function listRowsOn(handle: DatabaseSync, { fill, last }: ListStep): ListRows {
  const { column, key } = ROW_LISTS[fill];
  // short statements: the app cannot quit while one runs
  const page = handle.prepare(`${listRows(fill, "?", "?")} AND NOT EXISTS (SELECT 1 FROM ${fill} l WHERE l.thread_id = messages.thread_id AND l.${column} = ${key} AND l.position = messages.rowid)`);
  page.setReturnArrays(true);
  const rows: unknown[] = [];
  let from = last;
  while (from && rows.length < LIST_STEP_KEYS && last - from < LIST_STEP_ROWS) {
    const to = from;
    from = Math.max(0, to - ASK_BATCH);
    rows.push(...page.all(from, to));
  }
  return { rows: JSON.stringify(rows), from };
}

function saveListRows(handle: DatabaseSync, { fill }: ListStep, { rows, from }: ListRows): void {
  // An edit can overtake the worker. Its trigger has already put the right key in place.
  const current = fill === "wake_rows" ? "(value ->> 2) NOT IN (SELECT position FROM wake_edits)" : "true";
  handle.prepare(`INSERT INTO ${fill} SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?) WHERE ${current} ON CONFLICT DO NOTHING`).run(rows);
  handle.prepare(from ? `UPDATE ${fill}_unfilled SET last = ?1` : `DELETE FROM ${fill}_unfilled WHERE last > ?1`).run(from);
}

// 16 MB of log is a worker's to move; SQLite's own move runs inside a commit and waits for the drive, up to 3 s, so it is left for a log no worker could move
const LOG_PAGES = 4_000;
const COMMIT_MOVES_AT = 10 * LOG_PAGES;
let logHolders = 0;
let movedAt = 0;
/** One flag for each worker that moves it, up while that worker may have the file open. */
const moves = new Set<Int32Array>();

/** Once a turn that used the file. */
function moveLongLog(): void {
  if (logHolders || !handle?.isOpen) return;
  let log: number;
  try {
    log = Number(handle.prepare("PRAGMA wal_checkpoint(NOOP)").get()!.log);
  } catch {
    // a read still open answers "locked": a later turn looks again
    return;
  }
  // the log starts over once all of it is moved
  if ((log < movedAt ? log : log - movedAt) < LOG_PAGES) return;
  movedAt = log;
  void moveLog();
}

async function moveLog(): Promise<void> {
  if (!handle?.isOpen) return;
  const open = new Int32Array(new SharedArrayBuffer(4)).fill(1);
  moves.add(open);
  try {
    // the second pass takes what was written during the first, so the log can start over
    const checkpoint = new Worker(
      `const { file, open } = require("node:worker_threads").workerData;
      try {
        const db = new (require("node:sqlite").DatabaseSync)(file, { timeout: 5_000 });
        db.exec("PRAGMA wal_checkpoint(PASSIVE); PRAGMA wal_checkpoint(PASSIVE)");
        db.close();
      } finally {
        Atomics.store(open, 0, 0);
        Atomics.notify(open, 0);
      }`,
      { eval: true, workerData: { file: DB_FILE(), open } },
    );
    checkpoint.unref();
    await once(checkpoint, "exit");
  } catch (error) {
    console.warn("messages db: could not move the log into the file; a later write does it", error);
  } finally {
    moves.delete(open);
  }
}

/** Runs many commits in a row without moving their pages into the file in between, which waits for the drive, up to a second each time. A worker does it at the end, and before that each time `work` awaits `moveLog`. */
export async function withLogKept(work: (move: () => Promise<void>) => Promise<void>): Promise<void> {
  const database = db();
  logHolders++;
  try {
    database.exec("PRAGMA wal_autocheckpoint = 0");
    await work(moveLog);
    await moveLog();
  } finally {
    if (!--logHolders && database.isOpen) database.exec(`PRAGMA wal_autocheckpoint = ${COMMIT_MOVES_AT}`);
  }
}

/** Copies old chats' steps out of their messages, a few a turn. A failure leaves the rest to the next start. */
export async function fillWorkerSteps(): Promise<void> {
  const database = db();
  if (!unfilledStepChats(database).length) return;
  try {
    await withLogKept(async () => {
      for (const _ of fillSteps(database)) await setImmediate();
    });
  } catch (error) {
    console.warn("messages db: could not copy the worker steps; will retry on next start", error);
  }
}

/** A worker reads the messages. This thread only saves the keys it found. */
export async function fillRowLists(read: (step: ListStep) => Promise<ListRows>): Promise<void> {
  const database = db();
  try {
    if (listSteps(database).next().done) return;
    await withLogKept(async () => {
      for (const step of listSteps(database)) saveListRows(database, step, await read(step));
    });
  } catch (error) {
    console.warn("messages db: could not note the older rows; will retry on next start", error);
  }
}

function open(): MessageDatabase {
  roomAsks.clear();
  const file = DB_FILE();
  // Transcripts can contain private conversations and tool output. Create
  // the database with owner-only permissions and also repair an existing
  // file that may have inherited a permissive umask.
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new MessageDatabase(file, { timeout: 5_000 });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = ${COMMIT_MOVES_AT}`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    );
    CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id);
    CREATE INDEX IF NOT EXISTS messages_thread_at ON messages(thread_id, at);
    CREATE INDEX IF NOT EXISTS messages_options ON messages(thread_id) WHERE kind = 'options';
    CREATE INDEX IF NOT EXISTS messages_secret ON messages(thread_id) WHERE kind = 'secret';
    CREATE INDEX IF NOT EXISTS messages_handed ON messages(thread_id) WHERE json_extract(json, '$.comm.read.state') = 'handed';
    CREATE INDEX IF NOT EXISTS messages_parent ON messages(thread_id, json_extract(json, '$.parentId'));
    CREATE INDEX IF NOT EXISTS messages_bot_text_at ON messages(at) WHERE role = 'bot' AND kind = 'text';
    CREATE INDEX IF NOT EXISTS messages_bot_engine ON messages(thread_id, json_extract(json, '$.from.botId'), json_extract(json, '$.engine')) WHERE role = 'bot' AND kind = 'text';
    CREATE INDEX IF NOT EXISTS messages_routine_run ON messages(thread_id, json_extract(json, '$.routineRun.runId')) WHERE kind = 'routine.run';
    CREATE INDEX IF NOT EXISTS messages_wait ON messages(thread_id) WHERE kind = 'note' AND json_extract(json, '$.workerPermission') = 'open';
    CREATE TABLE IF NOT EXISTS worker_steps AS
      SELECT m.thread_id, m.rowid AS position FROM messages AS m INDEXED BY messages_thread
      WHERE m.thread_id IN (SELECT thread_id FROM messages INDEXED BY messages_wait
        WHERE kind = 'note' AND json_extract(json, '$.workerPermission') = 'open')
      AND (m.kind = 'launch' OR (m.kind = 'note' AND json_extract(m.json, '$.workerPermission') IS NOT NULL) OR
        (json_type(m.json, '$.parentId') IS NOT NULL AND json_extract(m.json, '$.parentId') IS NOT
          (SELECT id FROM messages WHERE thread_id = m.thread_id AND rowid < m.rowid ORDER BY rowid DESC LIMIT 1)));
    CREATE UNIQUE INDEX IF NOT EXISTS worker_steps_position ON worker_steps(thread_id, position);
    CREATE TRIGGER IF NOT EXISTS worker_step_insert AFTER INSERT ON messages
      WHEN new.kind = 'launch' OR (new.kind = 'note' AND json_extract(new.json, '$.workerPermission') IS NOT NULL) OR
        (json_type(new.json, '$.parentId') IS NOT NULL AND json_extract(new.json, '$.parentId') IS NOT
          (SELECT id FROM messages WHERE thread_id = new.thread_id AND rowid < new.rowid ORDER BY rowid DESC LIMIT 1))
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
    CREATE TRIGGER IF NOT EXISTS worker_step_update AFTER UPDATE ON messages
      WHEN new.kind = 'launch' OR (new.kind = 'note' AND json_extract(new.json, '$.workerPermission') IS NOT NULL)
        OR (old.json -> '$.parentId') IS NOT (new.json -> '$.parentId')
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
    CREATE TRIGGER IF NOT EXISTS worker_turn_end_insert AFTER INSERT ON messages
      WHEN new.kind = 'note' AND json_extract(new.json, '$.queuedReport.turnEnded') = 1
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
    CREATE TRIGGER IF NOT EXISTS worker_turn_end_update AFTER UPDATE ON messages
      WHEN new.kind = 'note' AND json_extract(new.json, '$.queuedReport.turnEnded') = 1
      BEGIN
        INSERT INTO worker_steps VALUES (new.thread_id, new.rowid) ON CONFLICT DO NOTHING;
      END;
    CREATE TRIGGER IF NOT EXISTS worker_step_delete AFTER DELETE ON messages BEGIN
      DELETE FROM worker_steps WHERE thread_id = old.thread_id AND position = old.rowid;
    END;
    CREATE TABLE IF NOT EXISTS thread_state (
      thread_id TEXT PRIMARY KEY,
      active_leaf_id TEXT
    );
    CREATE TABLE IF NOT EXISTS pending_sync_tasks (
      id INTEGER PRIMARY KEY, bot TEXT NOT NULL, thread TEXT NOT NULL, update_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS search_blocks (block INTEGER PRIMARY KEY, stamp TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS search_block_insert AFTER INSERT ON messages BEGIN
      DELETE FROM search_blocks WHERE block = new.rowid >> 12;
    END;
    CREATE TRIGGER IF NOT EXISTS search_block_move BEFORE INSERT ON messages BEGIN
      DELETE FROM search_blocks WHERE block = (SELECT rowid >> 12 FROM messages WHERE thread_id = new.thread_id AND id = new.id);
    END;
    CREATE TRIGGER IF NOT EXISTS search_block_delete AFTER DELETE ON messages BEGIN
      DELETE FROM search_blocks WHERE block = old.rowid >> 12;
    END;
  `);
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'search_block_update' AND instr(sql, '$.council') AND instr(sql, '$.summarized') AND instr(sql, '$.answersCard')").get()) {
    db.exec(`
      BEGIN IMMEDIATE;
      DROP TRIGGER IF EXISTS search_block_update;
      CREATE TRIGGER search_block_update AFTER UPDATE ON messages
        WHEN EXISTS (SELECT 1 FROM search_blocks WHERE block = old.rowid >> 12) AND (
          (old.thread_id, old.id, old.at, old.role, old.kind, old.text) IS NOT (new.thread_id, new.id, new.at, new.role, new.kind, new.text)
          OR (old.json -> '$.tool') IS NOT (new.json -> '$.tool') OR (old.json -> '$.parentId') IS NOT (new.json -> '$.parentId')
          OR (old.json -> '$.council') IS NOT (new.json -> '$.council')
          OR (old.json -> '$.summarized') IS NOT (new.json -> '$.summarized')
          OR (old.json -> '$.answersCard') IS NOT (new.json -> '$.answersCard')
          OR (json_extract(old.json, '$.comm') IS NULL) != (json_extract(new.json, '$.comm') IS NULL))
        BEGIN
          DELETE FROM search_blocks WHERE block = old.rowid >> 12;
        END;
      DELETE FROM search_blocks WHERE EXISTS (
        SELECT 1 FROM messages WHERE rowid BETWEEN (block << 12) AND ((block + 1) << 12) - 1
          AND kind = 'text' AND ((role = 'user' AND json_extract(json, '$.council') IS NOT NULL)
            OR (text GLOB 'Re: “*' AND json_extract(json, '$.answersCard') IS NOT NULL))
      );
      COMMIT;
    `);
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'search_block_replace'").get()) {
    // REPLACE moved identical rows without invalidating their old blocks.
    db.exec("BEGIN IMMEDIATE; DROP TRIGGER IF EXISTS search_block_replace; DELETE FROM search_blocks; COMMIT");
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'messages_worker_reports'").get()) {
    // Include launch-only threads. A queued report may arrive for the first
    // time after upgrade, after the user has already resumed that pane.
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE INDEX IF NOT EXISTS messages_worker_reports ON messages(thread_id) WHERE ${workerReportFilter};
      INSERT OR IGNORE INTO worker_steps (thread_id, position)
        SELECT m.thread_id, m.rowid FROM messages AS m INDEXED BY messages_thread
        WHERE m.thread_id IN (SELECT thread_id FROM messages INDEXED BY messages_worker_reports WHERE ${workerReportFilter}
          UNION SELECT thread_id FROM messages WHERE kind = 'launch')
        AND (m.kind = 'launch' OR (json_type(m.json, '$.parentId') IS NOT NULL AND json_extract(m.json, '$.parentId') IS NOT
          (SELECT id FROM messages WHERE thread_id = m.thread_id AND rowid < m.rowid ORDER BY rowid DESC LIMIT 1)));
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'worker_step_rows'").get()) {
    // The conflict clauses are spelled out: in a trigger, the INSERT OR REPLACE that fired it overrides OR IGNORE. It also fires no delete trigger for the row it replaces.
    // Not WITHOUT ROWID: the planner would then look a step up by id through the whole chat, on every message saved.
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE worker_step_rows (thread_id TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, parent TEXT, parent_position INTEGER, json TEXT, PRIMARY KEY (thread_id, position));
      CREATE INDEX worker_step_rows_id ON worker_step_rows(thread_id, id);
      CREATE INDEX worker_step_rows_parent ON worker_step_rows(thread_id, parent);
      CREATE TABLE worker_steps_unfilled (thread_id TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT INTO worker_steps_unfilled SELECT DISTINCT thread_id FROM worker_steps;
      CREATE TRIGGER worker_step_row_insert AFTER INSERT ON worker_steps BEGIN
        INSERT INTO worker_step_rows SELECT m.thread_id, m.rowid, ${stepRow("m")} FROM messages m
          WHERE m.rowid = new.position AND m.thread_id = new.thread_id ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER worker_step_row_delete AFTER DELETE ON worker_steps BEGIN
        DELETE FROM worker_step_rows WHERE thread_id = old.thread_id AND position = old.position;
      END;
      CREATE TRIGGER worker_step_row_replace AFTER INSERT ON messages BEGIN
        DELETE FROM worker_step_rows WHERE thread_id = new.thread_id AND id = new.id AND position <> new.rowid;
        UPDATE worker_step_rows SET parent_position = new.rowid WHERE thread_id = new.thread_id AND parent = new.id;
        INSERT INTO worker_step_rows SELECT s.thread_id, s.position, ${stepRow("new")} FROM worker_steps s
          WHERE s.thread_id = new.thread_id AND s.position = new.rowid ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER worker_step_parent_delete AFTER DELETE ON messages BEGIN
        UPDATE worker_step_rows SET parent_position = NULL WHERE thread_id = old.thread_id AND parent = old.id;
      END;
      CREATE TRIGGER worker_step_row_update AFTER UPDATE ON messages
        WHEN EXISTS (SELECT 1 FROM worker_steps WHERE thread_id = old.thread_id AND position = old.rowid)
      BEGIN
        DELETE FROM worker_step_rows WHERE thread_id = old.thread_id AND position = old.rowid;
        INSERT INTO worker_step_rows SELECT s.thread_id, s.position, ${stepRow("new")} FROM worker_steps s
          WHERE s.thread_id = new.thread_id AND s.position = new.rowid ON CONFLICT DO NOTHING;
      END;
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT count(*) FROM sqlite_schema WHERE name IN ('jumps_unread', 'worker_child_move') OR (name = 'worker_child_delete' AND instr(sql, 'active_leaf_id')) HAVING count(*) = 3").get()) {
    // A delete or REPLACE could move a parent without recording a jump for its child. Recheck older chats too.
    db.exec(`
      BEGIN IMMEDIATE;
      DROP TRIGGER IF EXISTS worker_child_delete;
      CREATE TRIGGER worker_child_delete AFTER DELETE ON messages
        WHEN NOT EXISTS (SELECT 1 FROM thread_state WHERE thread_id = old.thread_id AND active_leaf_id = '') BEGIN
        INSERT INTO worker_steps SELECT thread_id, rowid FROM messages
          WHERE thread_id = old.thread_id AND json_extract(json, '$.parentId') = old.id ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS worker_child_move AFTER INSERT ON messages BEGIN
        INSERT INTO worker_steps SELECT thread_id, rowid FROM messages
          WHERE thread_id = new.thread_id AND json_extract(json, '$.parentId') = new.id AND rowid < new.rowid ON CONFLICT DO NOTHING;
      END;
      CREATE TABLE IF NOT EXISTS jumps_unread (thread_id TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT OR IGNORE INTO jumps_unread WITH RECURSIVE chats(id) AS (
        SELECT MIN(thread_id) FROM messages
        UNION ALL SELECT (SELECT MIN(thread_id) FROM messages WHERE thread_id > chats.id) FROM chats WHERE id IS NOT NULL
      ) SELECT id FROM chats WHERE id IS NOT NULL;
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'open_launches'").get()) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE open_launches (thread_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, position)) WITHOUT ROWID;
      INSERT INTO open_launches SELECT thread_id, position FROM worker_step_rows WHERE ${openLaunch("json")};
      CREATE TRIGGER open_launch_insert AFTER INSERT ON worker_step_rows WHEN ${openLaunch("new.json")} BEGIN
        INSERT INTO open_launches VALUES (new.thread_id, new.position) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER open_launch_delete AFTER DELETE ON worker_step_rows WHEN ${openLaunch("old.json")} BEGIN
        DELETE FROM open_launches WHERE thread_id = old.thread_id AND position = old.position;
      END;
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'lookup_replies'").get()) {
    const existing = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'lookup_rows'").get();
    const add = `INSERT INTO lookup_rows SELECT new.thread_id, value, new.rowid FROM json_each(${lookups("new")}) WHERE value IS NOT NULL ON CONFLICT DO NOTHING`;
    const drop = `DELETE FROM lookup_rows WHERE thread_id = old.thread_id AND key IN (SELECT value FROM json_each(${lookups("old")})) AND position = old.rowid`;
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE lookup_replies (position INTEGER PRIMARY KEY);
      ${existing ? "DROP TRIGGER lookup_insert; DROP TRIGGER lookup_batch; DROP TRIGGER lookup_update; DROP TRIGGER lookup_delete;" : `
        CREATE TABLE lookup_rows (thread_id TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, key, position)) WITHOUT ROWID;
        CREATE TABLE lookup_rows_unfilled (last INTEGER NOT NULL);
        INSERT INTO lookup_rows_unfilled SELECT rowid FROM messages ORDER BY rowid DESC LIMIT 1;
      `}
      CREATE TRIGGER lookup_insert AFTER INSERT ON messages
        WHEN ${replySlot("new")} <> 'slot:' OR json_extract(new.json, '$.roomEntryId') IS NOT NULL OR ${linkFilter("new.text")}
        BEGIN
          ${add};
          INSERT INTO lookup_replies SELECT new.rowid WHERE ${replySlot("new")} <> 'slot:' ON CONFLICT DO NOTHING;
        END;
      CREATE TRIGGER lookup_batch AFTER INSERT ON messages WHEN new.rowid % ${ASK_BATCH} = 0 BEGIN
        INSERT INTO lookup_rows SELECT thread_id, 'slot:', rowid FROM messages NOT INDEXED
          WHERE rowid > new.rowid - ${ASK_BATCH} AND rowid <= new.rowid AND ${replySlot("messages")} = 'slot:' ON CONFLICT DO NOTHING;
        DELETE FROM lookup_replies;
      END;
      CREATE TRIGGER lookup_update AFTER UPDATE ON messages WHEN old.thread_id IS NOT new.thread_id OR old.role IS NOT new.role OR old.kind IS NOT new.kind OR ${lookups("old")} IS NOT ${lookups("new")} BEGIN
        DELETE FROM lookup_replies WHERE position = old.rowid;
        ${drop}; ${add};
      END;
      CREATE TRIGGER lookup_delete AFTER DELETE ON messages BEGIN DELETE FROM lookup_replies; ${drop}; END;
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'wake_rows'").get()) {
    const add = `INSERT INTO wake_rows SELECT new.thread_id, new.id, new.rowid WHERE ${wakeRow("new.")} ON CONFLICT DO NOTHING`;
    const drop = `DELETE FROM wake_rows WHERE thread_id = old.thread_id AND position = old.rowid;
      INSERT INTO wake_edits SELECT old.rowid WHERE old.rowid <= (SELECT last FROM wake_rows_unfilled) ON CONFLICT DO NOTHING`;
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE wake_rows (thread_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, position)) WITHOUT ROWID;
      CREATE TABLE wake_rows_unfilled (last INTEGER NOT NULL);
      INSERT INTO wake_rows_unfilled SELECT rowid FROM messages ORDER BY rowid DESC LIMIT 1;
      CREATE TABLE wake_edits (position INTEGER PRIMARY KEY);
      CREATE TRIGGER wake_filled AFTER DELETE ON wake_rows_unfilled BEGIN DELETE FROM wake_edits; END;
      CREATE TRIGGER wake_move BEFORE INSERT ON messages BEGIN
        INSERT INTO wake_edits SELECT rowid FROM messages WHERE thread_id = new.thread_id AND id = new.id
          AND rowid <= (SELECT last FROM wake_rows_unfilled) ON CONFLICT DO NOTHING;
        DELETE FROM wake_rows WHERE thread_id = new.thread_id AND position = (SELECT rowid FROM messages WHERE thread_id = new.thread_id AND id = new.id);
      END;
      CREATE TRIGGER wake_insert AFTER INSERT ON messages WHEN new.rowid % ${ASK_BATCH} = 0 BEGIN
        INSERT INTO wake_rows ${listRows("wake_rows", `new.rowid - ${ASK_BATCH}`, "new.rowid")} ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER wake_update AFTER UPDATE ON messages WHEN ${wakeRow("old.")} OR ${wakeRow("new.")} BEGIN ${drop}; ${add}; END;
      CREATE TRIGGER wake_delete AFTER DELETE ON messages WHEN ${wakeRow("old.")} BEGIN ${drop}; END;
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sent_lines'").get()) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE sent_lines (thread_id TEXT NOT NULL, send_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, send_id, position)) WITHOUT ROWID;
      CREATE TABLE sent_lines_unfilled (last INTEGER NOT NULL);
      INSERT INTO sent_lines_unfilled SELECT rowid FROM messages ORDER BY rowid DESC LIMIT 1;
      CREATE TRIGGER sent_line_insert AFTER INSERT ON messages WHEN ${sentLine("new.")} BEGIN
        INSERT INTO sent_lines VALUES (new.thread_id, json_extract(new.json, '$.sendId'), new.rowid) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER sent_line_update AFTER UPDATE ON messages WHEN ${sentLine("new.")} BEGIN
        INSERT INTO sent_lines VALUES (new.thread_id, json_extract(new.json, '$.sendId'), new.rowid) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER sent_line_delete AFTER DELETE ON messages WHEN ${sentLine("old.")} BEGIN
        DELETE FROM sent_lines WHERE thread_id = old.thread_id AND send_id = json_extract(old.json, '$.sendId') AND position = old.rowid;
      END;
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'ask_rows'").get()) {
    const keyOf = (row: string) => `CASE WHEN ${askRow(row)} THEN ${askKeys(row)} END`;
    // REPLACE moves a row and fires no delete trigger: readers check each noted row against its message.
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE ask_rows (thread_id TEXT NOT NULL, key NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, key, position)) WITHOUT ROWID;
      CREATE INDEX ask_rows_place ON ask_rows(thread_id, position);
      CREATE TABLE ask_rows_unfilled (last INTEGER NOT NULL);
      INSERT INTO ask_rows_unfilled SELECT rowid FROM messages ORDER BY rowid DESC LIMIT 1;
      CREATE TRIGGER ask_card_insert AFTER INSERT ON messages WHEN ${askCard("new.")} BEGIN
        INSERT INTO ask_rows SELECT new.thread_id, value, new.rowid FROM json_each(${askKeys("new.")}) WHERE true ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER ask_rows_insert AFTER INSERT ON messages WHEN new.rowid % ${ASK_BATCH} = 0 BEGIN
        INSERT INTO ask_rows ${listRows("ask_rows", `new.rowid - ${ASK_BATCH}`, "new.rowid")} ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER ask_row_update AFTER UPDATE ON messages WHEN ${keyOf("old.")} IS NOT ${keyOf("new.")} BEGIN
        DELETE FROM ask_rows WHERE thread_id = old.thread_id AND position = old.rowid;
        INSERT INTO ask_rows SELECT new.thread_id, value, new.rowid FROM json_each(${askKeys("new.")}) WHERE ${askRow("new.")} ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER ask_row_delete AFTER DELETE ON messages WHEN ${askRow("old.")} BEGIN
        DELETE FROM ask_rows WHERE thread_id = old.thread_id AND position = old.rowid;
      END;
      COMMIT;
    `);
  }
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'row_keys'").get()) {
    const note = `INSERT INTO row_keys VALUES (new.thread_id, ${rowKey("new.")}, new.rowid) ON CONFLICT DO NOTHING`;
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE row_keys (thread_id TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, key, position)) WITHOUT ROWID;
      CREATE TABLE row_keys_since AS SELECT ${Date.now()} AS at WHERE EXISTS (SELECT 1 FROM messages);
      CREATE TRIGGER row_key_insert AFTER INSERT ON messages WHEN ${rowKey("new.")} IS NOT NULL BEGIN ${note}; END;
      CREATE TRIGGER row_key_update AFTER UPDATE ON messages WHEN ${rowKey("new.")} IS NOT NULL BEGIN ${note}; END;
      CREATE TRIGGER row_key_delete AFTER DELETE ON messages WHEN ${rowKey("old.")} IS NOT NULL BEGIN
        DELETE FROM row_keys WHERE thread_id = old.thread_id AND key = ${rowKey("old.")} AND position = old.rowid;
      END;
      COMMIT;
    `);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS worker_step_rows_pane ON worker_step_rows(thread_id, ${launchPane}, position) WHERE json IS NOT NULL`);
  // Triggers stay in the file, so they also note what an older version writes on it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS unmarked_launches (thread_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, position)) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS unmarked_launch_insert AFTER INSERT ON worker_step_rows
      WHEN json_extract(new.json, '$.kind') = 'launch' AND json_type(new.json, '$.workerActivity.open') IS NULL BEGIN
        INSERT INTO unmarked_launches VALUES (new.thread_id, new.position) ON CONFLICT DO NOTHING;
      END;
    CREATE TABLE IF NOT EXISTS prompt_rows (thread_id TEXT PRIMARY KEY, last INTEGER NOT NULL, cut TEXT NOT NULL, strays TEXT NOT NULL, json TEXT NOT NULL) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS prompt_rows_update AFTER UPDATE ON messages WHEN old.json IS NOT new.json BEGIN DELETE FROM prompt_rows WHERE thread_id = old.thread_id AND last >= old.rowid; END;
    CREATE TRIGGER IF NOT EXISTS prompt_rows_delete AFTER DELETE ON messages BEGIN DELETE FROM prompt_rows WHERE thread_id = old.thread_id AND last >= old.rowid; END;
  `);
  // the kept rows of a long chat are megabytes in one row, and finding it reads all of them: only a line stored again looks
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'prompt_rows_insert' AND instr(sql, 'WHEN EXISTS')").get()) {
    db.exec(`
      BEGIN IMMEDIATE;
      DROP TRIGGER IF EXISTS prompt_rows_insert;
      CREATE TRIGGER prompt_rows_insert BEFORE INSERT ON messages WHEN EXISTS (SELECT 1 FROM messages WHERE thread_id = new.thread_id AND id = new.id) BEGIN
        DELETE FROM prompt_rows WHERE thread_id = new.thread_id AND last >= (SELECT rowid FROM messages WHERE thread_id = new.thread_id AND id = new.id);
      END;
      COMMIT;
    `);
  }
  // A bigger file gets them after the first paint (boot-reads-worker.ts). If building fails, open still succeeds and the next open retries.
  if (Number(db.prepare("PRAGMA page_count").get()!.page_count) <= SMALL_FILE_PAGES) {
    try {
      for (const index of missingIndexes(db)) db.exec(createIndex(index));
      for (const _ of fillSteps(db));
      for (const _ of fillJumps(db, unreadJumpsOn(db)));
      for (const step of listSteps(db)) saveListRows(db, step, listRowsOn(db, step));
    } catch (error) {
      console.warn("messages db: could not build optional indexes; will retry on next open", error);
    }
  }
  lastTimes.clear();
  db.function("message_changed", (threadId, id, deleted) => {
    if (deleted === 1 && clearing) changedBlocks();
    lastTimes.delete(String(threadId));
    const notify = () => {
      changes.set(String(threadId), (changes.get(String(threadId)) ?? 0) + 1);
      for (const listener of changeListeners) listener(String(threadId), String(id), deleted === 1);
    };
    const publish = transaction?.publish;
    if (publish) afterMessageCommit(() => publish(notify));
    else notify();
    return null;
  });
  db.function("room_entry_added", (thread, id) => {
    if (roomAsks.get(String(thread))?.quoted.has(String(id))) roomAsks.delete(String(thread));
    return null;
  });
  db.function("room_asks_changed", (thread) => {
    roomAsks.delete(String(thread));
    return null;
  });
  db.function("open_launches_changed", () => {
    openChats = undefined;
    return null;
  });
  // An insert raises its thread's newest rowid; an insert trigger would slow a 237k-row import from 1.6 to 4.5 s.
  let scheduled = false;
  const changedBlocks = () => {
    if (!scheduled) {
      scheduled = true;
      // A worker sees only committed stamps. One sweep covers every block in the write.
      const done = Promise.resolve().then(async () => {
        const { sweepChangedBlocks } = await import("./cold-thread.ts");
        await db.written();
        scheduled = false;
        await sweepChangedBlocks(file);
      });
      clearing = done;
      void done.then(() => {
        if (clearing === done) clearing = undefined;
      }, (error) => {
        // An unstamped block can still contain words after a failed write. The next delete must sweep it too.
        console.warn("search index: could not clear changed blocks", error);
      });
    }
    return null;
  };
  db.function("search_block_changed", changedBlocks);
  // A crash after a commit can leave an unstamped block that no later delete would touch.
  if (existsSync(searchIndexFile(file))) changedBlocks();
  db.exec(`
    CREATE TEMP TRIGGER search_block_deleted AFTER DELETE ON main.search_blocks BEGIN SELECT search_block_changed(); END;
    CREATE TEMP TABLE pending_imports (id INTEGER PRIMARY KEY);
    CREATE TEMP TRIGGER message_updated AFTER UPDATE ON main.messages BEGIN
      SELECT message_changed(old.thread_id, old.id, 0);
      SELECT message_changed(new.thread_id, new.id, 0) WHERE new.thread_id IS NOT old.thread_id OR new.id IS NOT old.id;
    END;
    CREATE TEMP TRIGGER message_deleted AFTER DELETE ON main.messages BEGIN SELECT message_changed(old.thread_id, old.id, 1); END;
    CREATE TEMP TRIGGER open_launch_added AFTER INSERT ON main.open_launches BEGIN SELECT open_launches_changed(); END;
    CREATE TEMP TRIGGER open_launch_removed AFTER DELETE ON main.open_launches BEGIN SELECT open_launches_changed(); END;
  `);
  // only opening waits for another holder: a save or a quit that finds the file held fails at once
  db.exec("PRAGMA busy_timeout = 0");
  opened++;
  return db;
}

/** Local updates and deletes notify inside the statement. Imports notify after commit. */
export function onMessageChange(listener: (threadId: string, id: string, deleted: boolean) => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

// Windows keeps the file in place while SQLite has it open. Elsewhere an unlinked file needs a fresh handle.
function db(): MessageDatabase {
  if (handle?.isOpen && handlePath === DB_FILE() && (fileSeen || process.platform === "win32" || existsSync(DB_FILE()))) {
    if (!fileSeen) endOfTurn(() => {
      fileSeen = false;
      moveLongLog();
    });
    fileSeen = true;
    return handle;
  }
  try {
    handle?.close();
  } catch {}
  handle = open();
  handlePath = DB_FILE();
  return handle;
}

export { db as messageDatabase, DB_FILE as messageDbFile };

/** Its own read-only handle, for the backup worker: no import, no schema change, no write. */
export function openThreadExport(file: string) {
  const database = new DatabaseSync(file, { readOnly: true });
  const rows = database.prepare("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid");
  const leaf = database.prepare("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id = ?");
  return {
    threads: () => database.prepare("SELECT thread_id AS id, count(*) AS rows FROM messages GROUP BY thread_id").all() as Array<{ id: string; rows: number }>,
    rows: (threadId: string) => rows.iterate(threadId) as Iterable<{ json: string }>,
    activeLeafId: (threadId: string) => (leaf.get(threadId) as { id: string | null } | undefined)?.id ?? null,
    close: () => database.close(),
  };
}

export function rowToMessage(row: { json: string }): Message {
  // SAFETY: Stored rows use the Message envelope; preview fields are scrubbed on every read.
  return redactToolMessage(JSON.parse(row.json) as Message);
}

export interface ThreadRows {
  messages: Message[];
  activeLeafId: string | null;
}

/** Read one thread, importing its legacy JSON file on first touch; `chars` is the rows' stored JSON size, which the thread cache weighs. */
export function readThread(threadId: string, legacyFile: string): ThreadRows & { chars: number } {
  // SAFETY: This projection selects the stored message JSON.
  const rows = db().prepare("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid").iterate(threadId) as Iterable<{ json: string }>;
  const messages: Message[] = [];
  let chars = 0;
  for (const row of rows) {
    messages.push(rowToMessage(row));
    chars += row.json.length;
  }
  if (messages.length) {
    // SAFETY: The saved leaf is TEXT or NULL.
    const state = db()
      .prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?")
      .get(threadId) as { active_leaf_id: string | null } | undefined;
    return { messages, activeLeafId: state?.active_leaf_id ?? null, chars };
  }
  const legacy = importLegacy(threadId, legacyFile, "read");
  return { ...legacy, chars: legacy.messages.reduce((sum, message) => sum + JSON.stringify(message).length, 0) };
}

/** The head Store.thread() would pick without loading the thread, or undefined when it has no rows here; `kept`, while that row exists, stands in for the newest row when no head is stored. */
export function storedHead(threadId: string, kept?: string | null): string | null | undefined {
  return storedHeadOn(db(), threadId, kept);
}

/** The first SQLite row hides any pending legacy file, so finish its import before appending. */
export function headForAppend(threadId: string, legacyFile: string, kept?: string | null): string | null {
  const head = storedHead(threadId, kept);
  if (head !== undefined) return head;
  const { messages } = importLegacy(threadId, legacyFile, "append");
  return messages.length ? storedHead(threadId, kept) ?? null : null;
}

export function storedHeadOn(handle: DatabaseSync, threadId: string, kept?: string | null): string | null | undefined {
  // SAFETY: Each subquery selects one TEXT column, or NULL when it finds no row.
  const row = handle.prepare(
    "SELECT (SELECT active_leaf_id FROM thread_state WHERE thread_id = ?1) AS leaf, " +
      "(SELECT id FROM messages WHERE thread_id = ?1 AND id = ?2) AS kept, " +
      "(SELECT id FROM messages WHERE thread_id = ?1 ORDER BY rowid DESC LIMIT 1) AS last",
  ).get(threadId, kept ?? null) as { leaf: string | null; kept: string | null; last: string | null };
  return row.last === null ? undefined : row.leaf || row.kept || row.last;
}

/** A caller can hold an import open across turns. The page worker can only see committed rows. */
export function committedRead<T>(read: (handle: MessageDatabase) => T): T {
  const database = db();
  if (!database.isTransaction) return read(database);
  const reader = new MessageDatabase(DB_FILE(), { readOnly: true });
  try {
    return read(reader);
  } finally {
    reader.close();
  }
}

let syncAlone = false;

/** While this process holds the chat sync lock, only its sync worker writes beside it, and that changes no row and no head. */
export function onlySyncBeside(held: boolean): void {
  syncAlone = held;
}

/** Moves when another connection can have changed a row. */
const otherRows = (version: unknown) => syncAlone ? "sync" : Number(version);

/** Check the branch and the last physical row in one snapshot, even when a different connection commits. */
export function pageVersion(threadId: string) {
  return committedRead(database => pageState(database, threadId));
}

function pageState(database: MessageDatabase, threadId: string) {
  const state = database.pageState ??= database.prepare(`
    SELECT (SELECT rowid FROM messages WHERE thread_id = ?1 ORDER BY rowid DESC LIMIT 1) AS cursor,
           (SELECT active_leaf_id FROM thread_state WHERE thread_id = ?1) AS leaf,
           (SELECT data_version FROM pragma_data_version) AS other`);
  // SAFETY: The two scalar subqueries can have no match. The pragma always returns an integer.
  const { cursor, leaf, other } = state.get(threadId) as { cursor: number | null; leaf: string | null; other: number };
  if (cursor === null) return;
  const rows = database !== handle ? `open:${++transactionKeys}` : `${opened}:${cursor}:${changes.get(threadId) ?? 0}`;
  return { cursor, leaf, rows, file: `${rows}:${otherRows(other)}` };
}

const rowVersion = (database: string, cursor: number, edits = 0) => `${database}:${cursor}:${edits}`;

/** A key that moves with every committed change to a thread's rows, or undefined when it has no rows here; key cached reads of a thread on it. */
export function threadVersion(threadId: string): string | undefined {
  // SAFETY: MAX(rowid) returns one integer row, NULL for no rows.
  const row = db().prepare("SELECT MAX(rowid) AS cursor FROM messages WHERE thread_id = ?").get(threadId) as { cursor: number | null };
  if (row.cursor === null) return undefined;
  // other handles see none of an open transaction's writes, so a read keyed inside one must match no key after it ends
  const database = databaseVersion();
  if (!database) return `open:${++transactionKeys}`;
  return rowVersion(database, row.cursor, changes.get(threadId));
}

/** A read-only index: building a SQLite index here would lock out saves for the whole scan. */
export async function indexEmptyMedia(read: () => Promise<ReturnType<typeof emptyMediaOn>>): Promise<void> {
  const handle = db();
  const version = databaseVersion(handle);
  if (!version || handle.emptyMedia) return;
  // The worker's cursor catches appends. Take edit counts before its snapshot so a racing edit can only cause a miss.
  const before = new Map(changes);
  handle.emptyMedia = new Map((await read()).map(({ id, cursor }) => [id, rowVersion(version, cursor, before.get(id))]));
}

export function mayHaveMedia(message: Message): boolean {
  if (message.image || message.roomFiles || message.roomLinks || message.noteType === "visitor") return true;
  return message.kind === "text" && (message.role === "user"
    ? !!message.text?.includes("<attached-")
    : !!message.pictures || !!message.text?.includes("]"));
}

export function emptyMediaOn(handle: DatabaseSync, cap: number) {
  return handle.prepare(`SELECT t.thread_id AS id, MAX(t.rowid) AS cursor FROM messages t GROUP BY t.thread_id
    HAVING COUNT(*) > ? AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = t.thread_id AND (
      json_type(json, '$.image') IS NOT NULL OR json_type(json, '$.roomFiles') IS NOT NULL OR
      json_type(json, '$.roomLinks') IS NOT NULL OR json_extract(json, '$.noteType') = 'visitor' OR kind = 'text' AND
      CASE role WHEN 'user' THEN instr(text, '<attached-') ELSE json_type(json, '$.pictures') IS NOT NULL OR instr(text, ']') END))`)
    .all(cap).map(row => ({ id: String(row.id), cursor: Number(row.cursor) }));
}

/** Moves when the file is opened again or another connection commits; undefined inside a transaction. */
function databaseVersion(database = db()): string | undefined {
  if (database.isTransaction) return undefined;
  // SAFETY: PRAGMA data_version returns one integer row; it moves when another connection commits.
  const other = database.version.get() as { data_version: number };
  return `${opened}:${otherRows(other.data_version)}`;
}

/** Local edits notify the reader. A rollback or another connection's write invalidates its history. */
export function rowsVersion(other?: number): string | undefined {
  const database = db();
  if (database.isTransaction && (!transaction || transaction.effects.length)) return undefined;
  return `${opened}:${undone}:${otherRows(other ?? database.version.get()!.data_version)}`;
}

export function workerPosition(threadId: string, leaf: string, database = db()) {
  const state = database.workerPosition ??= database.prepare(`SELECT
    (SELECT rowid FROM messages WHERE thread_id = ? AND id = ?) AS cursor,
    (SELECT data_version FROM pragma_data_version) AS other`);
  // SAFETY: A missing leaf has no rowid. The file version is always an integer.
  const { cursor, other } = state.get(threadId, leaf) as { cursor: number | null; other: number };
  return { database, cursor: cursor ?? undefined, version: database === handle ? rowsVersion(other) : undefined };
}

let openChats: { version: string; threads: ReadonlySet<string> } | undefined;

/** Chats with a pane still open, read once for all of them until a launch opens or closes. */
export function openLaunchChats(version = rowsVersion()): ReadonlySet<string> {
  const database = db();
  if (version && openChats?.version === version) return openChats.threads;
  const threads = new Set(database.prepare("SELECT DISTINCT thread_id FROM open_launches").all().map((row) => String(row.thread_id)));
  openChats = version ? { version, threads } : undefined;
  return threads;
}

/** Whether a thread has more than `cap` rows; counts at most cap + 1 index entries. cold-thread-worker.ts runs it on its own handle. */
export function threadOverOn(handle: DatabaseSync, threadId: string, cap: number): boolean {
  // SAFETY: COUNT(*) returns one integer row.
  const row = handle.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM messages WHERE thread_id = ? LIMIT ?)").get(threadId, cap + 1) as { n: number };
  return row.n > cap;
}

/** Only an offscreen preview needs older options to decide how many rows to keep. */
export function threadTailOn(handle: DatabaseSync, threadId: string, count: number, offscreen = false): ThreadRows & { options: Message[] } {
  // SAFETY: This projection selects SQLite's rowid and the stored message JSON.
  const rows = handle
    .prepare("SELECT rowid AS cursor, json FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?")
    .all(threadId, count) as Array<{ cursor: number; json: string }>;
  const oldest = rows.at(-1)?.cursor ?? 0;
  const messages = rows.reverse().map(rowToMessage);
  // SAFETY: This projection selects the stored message JSON.
  const options = offscreen && messages.some(canWait) ? handle
    .prepare("SELECT json FROM messages WHERE thread_id = ? AND kind = 'options' AND rowid < ? ORDER BY rowid")
    .all(threadId, oldest) as Array<{ json: string }> : [];
  // SAFETY: thread_state.active_leaf_id is a nullable TEXT column.
  const state = handle
    .prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?")
    .get(threadId) as { active_leaf_id: string | null } | undefined;
  return { messages, options: options.map(rowToMessage), activeLeafId: state?.active_leaf_id ?? null };
}

/** The notes and teammates' replies that came in on this PC, on any branch, from their two indexes. */
export function ownNoteIds(threadId: string, deviceId: string): string[] {
  return db().prepare(`SELECT id FROM messages WHERE thread_id = ?1 AND kind = 'note' AND json_extract(json, '$.origin') = ?2
    UNION ALL SELECT id FROM messages WHERE thread_id = ?1 AND kind = 'activity' AND text IS NOT NULL AND json_extract(json, '$.comm.peer') = 'reply' AND json_extract(json, '$.comm.wake') = 1 AND json_extract(json, '$.origin') = ?2`)
    .all(threadId, deviceId).map((row) => String(row.id));
}

/** The newest user text row that no bot sent. */
export function lastTypedId(threadId: string, dm = false): string | undefined {
  const handle = db();
  // Finding none reads the whole room, and bots' own rooms seldom have one: ask_rows notes each there but in the last rows.
  const none = dm && !unfilledRows(handle, "ask_rows") && !handle.prepare("SELECT 1 FROM ask_rows WHERE thread_id = ?").get(threadId);
  const after = none ? `(SELECT MAX(rowid) FROM messages) / ${ASK_BATCH} * ${ASK_BATCH}` : "0";
  // SAFETY: This projection selects the TEXT id column.
  const row = handle
    .prepare(`SELECT id FROM messages WHERE thread_id = ? AND rowid > ${after} AND role = 'user' AND kind = 'text' AND coalesce(json_extract(json, '$.from.botId'), '') = '' ORDER BY rowid DESC LIMIT 1`)
    .get(threadId) as { id: string } | undefined;
  return row?.id;
}

/** A stored row's rowid, or undefined when the row is not stored here. */
export function rowCursor(threadId: string, id: string, database: DatabaseSync = db()): number | undefined {
  // SAFETY: This projection selects SQLite's rowid.
  const row = database.prepare("SELECT rowid AS cursor FROM messages WHERE thread_id = ? AND id = ?").get(threadId, id) as { cursor: number } | undefined;
  return row?.cursor;
}

/** The `count` stored rows before a rowid, oldest first; cold-thread-worker.ts runs it on its own handle. */
export function threadPageBeforeOn(handle: DatabaseSync, threadId: string, before: number, count: number): ThreadRows & { options: Message[] } {
  // SAFETY: This projection selects the stored message JSON.
  const rows = handle
    .prepare("SELECT json FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?")
    .all(threadId, before, count) as Array<{ json: string }>;
  return { messages: rows.reverse().map(rowToMessage), options: [], activeLeafId: null };
}

/** A row without a time takes the one before it, so one bad row does not keep the chat from its import. */
function timed(messages: Message[]): Message[] {
  let at = messages.find((message) => Number.isFinite(message.at))?.at ?? Date.now();
  return messages.map((message) => {
    if (!Number.isFinite(message.at)) return { ...message, at };
    at = message.at;
    return message;
  });
}

function importLegacy(threadId: string, legacyFile: string, mode: "read" | "append"): ThreadRows {
  let messages: Message[];
  let activeLeafId: string | null = null;
  try {
    const raw: Message[] | ThreadRows = JSON.parse(readFileSync(legacyFile, "utf8"));
    if (Array.isArray(raw)) messages = raw; // pre-branching flat file
    else {
      if (!Array.isArray(raw?.messages)) throw new Error("Invalid chat history.");
      messages = raw.messages;
      activeLeafId = raw.activeLeafId ?? null;
    }
    messages = timed(messages).map(redactToolMessage);
  } catch (error) {
    if (mode === "append" && !(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error("Could not read chat history.", { cause: error });
    }
    return { messages: [], activeLeafId: null };
  }
  const insert = db().prepare(
    "INSERT OR REPLACE INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  db().exec("BEGIN");
  try {
    for (const message of messages) {
      insert.run(threadId, message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message));
      lastTimes.delete(threadId);
    }
    setActiveLeaf(threadId, activeLeafId);
    db().exec("COMMIT");
  } catch (error) {
    db().exec("ROLLBACK");
    if (mode === "read") return { messages: [], activeLeafId: null };
    throw new Error("Could not read chat history.", { cause: error });
  }
  // left beside the DB as a one-time backup, renamed so the import never
  // runs twice against a thread whose rows were later deleted
  try {
    renameSync(legacyFile, `${legacyFile}.imported`);
    try {
      chmodSync(`${legacyFile}.imported`, 0o600);
    } catch {}
  } catch {}
  return { messages, activeLeafId };
}

// kept: preparing it reads every trigger on messages again, for each line saved
const inserts = new WeakMap<DatabaseSync, StatementSync>();

export function insertMessage(threadId: string, message: Message): void {
  message = redactToolMessage(message);
  const database = db();
  const insert = inserts.get(database) ?? database.prepare("INSERT OR REPLACE INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  inserts.set(database, insert);
  const empty = database.emptyMedia;
  const before = empty?.has(threadId) && lastCursor(threadId);
  const { lastInsertRowid } = insert.run(threadId, message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message));
  if (empty && before) {
    if (mayHaveMedia(message)) empty.delete(threadId);
    else afterMessageCommit(() => {
      const version = databaseVersion(database);
      const edits = changes.get(threadId);
      // Never carry an empty result across an intervening import or edit.
      if (version && empty.get(threadId) === rowVersion(version, before, edits)) empty.set(threadId, rowVersion(version, Number(lastInsertRowid), edits));
    });
  }
  lastTimes.delete(threadId);
}

/** Persist a new message and the branch head as one crash-safe mutation. */
export function appendMessage(threadId: string, message: Message): void {
  withMessageTransaction(() => {
    insertMessage(threadId, message);
    setActiveLeaf(threadId, message.id);
  });
}

export function updateMessage(threadId: string, message: Message): void {
  message = redactToolMessage(message);
  db()
    .prepare("UPDATE messages SET at = ?, role = ?, kind = ?, text = ?, json = ? WHERE thread_id = ? AND id = ?")
    .run(message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message), threadId, message.id);
}

export function setActiveLeaf(threadId: string, leafId: string | null): void {
  db()
    .prepare(
      "INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id",
    )
    .run(threadId, leafId);
}

/** After Share the host reads in saved order, including on the first page after a restart. */
export function saveRoomOrder(threadId: string, messages: Message[], head: string | null): void {
  const saved = db().prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY rowid").iterate(threadId);
  let index = 0;
  for (const row of saved) {
    if (messages[index++]?.id !== row.id) {
      replaceThread(threadId, messages, head);
      return;
    }
  }
}

/** Deletes every row of a chat, inside the caller's transaction. The empty head tells worker_child_delete that the children go too, so it notes no step for each. */
function deleteRows(database: DatabaseSync, threadId: string) {
  setActiveLeaf(threadId, "");
  return database.prepare("DELETE FROM messages WHERE thread_id = ?").run(threadId).changes;
}

/** Swap a thread's whole transcript and branch head in one transaction. */
export function replaceThread(threadId: string, messages: Message[], activeLeafId: string | null): void {
  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    deleteRows(database, threadId);
    for (const message of messages) insertMessage(threadId, message);
    setActiveLeaf(threadId, activeLeafId);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// the outermost withMessageTransaction open now; its end promise is made when a reader first waits on it
type Publish = (work: () => void) => void;
let transaction: { effects: Array<() => void>; publish?: Publish; ended?: Promise<void>; end?: () => void } | undefined;
let undone = 0;

export function afterMessageCommit(effect: () => void): void {
  if (transaction) transaction.effects.push(effect);
  else effect();
}

export function withMessageTransaction<T>(work: (database: DatabaseSync) => T, publish?: Publish): T {
  const database = db();
  const nested = database.isTransaction;
  const outer = !transaction;
  database.exec(nested ? "SAVEPOINT message_write" : "BEGIN IMMEDIATE");
  transaction ??= { effects: [] };
  const { effects, publish: previous } = transaction;
  const start = effects.length;
  if (publish) transaction.publish = publish;
  let result: T;
  try {
    result = work(database);
    if (outer && nested && effects.length) database.deferImport(effects);
    database.exec(nested ? "RELEASE message_write" : "COMMIT");
  } catch (error) {
    undone++;
    effects.length = start;
    if (database.isTransaction) database.exec(nested ? "ROLLBACK TO message_write; RELEASE message_write" : "ROLLBACK");
    throw error;
  } finally {
    transaction.publish = previous;
    if (outer) {
      transaction.end?.();
      transaction = undefined;
    }
  }
  if (!nested) for (const effect of effects) effect();
  return result;
}

/** Settles once the open withMessageTransaction commits or rolls back, or undefined outside one: another handle reads none of its writes before then. */
export function messageTransactionEnd(): Promise<void> | undefined {
  const open = transaction;
  if (!open) return undefined;
  return open.ended ??= new Promise((resolve) => {
    open.end = resolve;
  });
}

export type SendIdRows = { cursor: number; rows: Array<{ id: string; sendId: string }> };

export interface ThreadRowPage {
  messages: Message[];
  cursor: number;
}

export function scanThreadRows(threadId: string, after = 0, limit = 256): ThreadRowPage {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1024) {
    throw new Error("Invalid thread scan page");
  }
  const rows = threadRowsOn(db(), threadId, after, limit);
  return { messages: rows.map(rowToMessage), cursor: rows.at(-1)?.cursor ?? after };
}

/** A thread's stored rows past `after`, oldest first and unparsed; cold-thread-worker.ts runs it on its own handle. */
export function threadRowsOn(handle: DatabaseSync, threadId: string, after: number, limit: number): Array<{ cursor: number; json: string }> {
  // SAFETY: This projection selects SQLite's rowid and the stored message JSON.
  return handle.prepare(
    "SELECT rowid AS cursor, json FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT ?",
  ).all(threadId, after, limit) as Array<{ cursor: number; json: string }>;
}

/** What a turn's start reads of a long chat: its branch and its file from the row `cut` on, each led by the few older rows a prompt looks for. */
export type PromptRows = { cut: string; path: Message[]; all: Message[] };

export const promptRowsFor = (threadId: string) => db().prepare("SELECT cut FROM prompt_rows WHERE thread_id = ?").get(threadId)?.cut;

/** Kept rows stand for all stored up to the row `last`, of which only `strays` are not on the path down to the cut, and go once one of those changes. A file that does not end with `count` rows after it keeps none: REPLACE moved one. */
export function keepPromptRows(threadId: string, last: string, count: number, rows: PromptRows, strays: string[]): void {
  db().prepare(
    "INSERT OR REPLACE INTO prompt_rows SELECT ?1, rowid, ?3, ?4, ?5 FROM messages AS last WHERE thread_id = ?1 AND id = ?2 " +
      "AND (SELECT COUNT(*) FROM messages WHERE thread_id = ?1 AND rowid > last.rowid) = ?6",
  ).run(threadId, last, rows.cut, JSON.stringify(strays), JSON.stringify(rows), count);
}

/** The kept rows and all stored since; undefined with none kept, over `cap` since or a branch that does not meet them. cold-thread-worker.ts runs it on its own handle. */
export function promptRowsOn(handle: DatabaseSync, threadId: string, cap: number): PromptRows | undefined {
  const kept = handle.prepare("SELECT last, json FROM prompt_rows WHERE thread_id = ?").get(threadId);
  const since = kept ? threadRowsOn(handle, threadId, Number(kept.last), cap + 1).map(rowToMessage) : [];
  if (!kept || since.length > cap) return undefined;
  // SAFETY: keepPromptRows wrote it.
  const { cut, path, all } = JSON.parse(String(kept.json)) as PromptRows;
  const byId = new Map([...all.map(redactToolMessage), ...since].map((row) => [row.id, row]));
  const branch: Message[] = [];
  for (let id = storedHeadOn(handle, threadId); id !== cut; id = branch.at(-1)!.parentId) {
    const row = byId.get(id ?? "");
    if (!row || branch.push(row) > byId.size) return undefined;
  }
  const quoted = [...byId.values()].flatMap(({ replyToId, answersCard }) => [replyToId, answersCard].flatMap((id) => (id && !byId.has(id) ? id : [])));
  // SAFETY: json is messages' one selected column.
  const named = (handle.prepare("SELECT json FROM messages WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?))").all(threadId, JSON.stringify(quoted)) as Array<{ json: string }>).map(rowToMessage);
  // a prompt quotes one of these only from another branch, and the kept rows do not tell where it stands
  if (named.some((row) => row.role === "user" && (webhookWork(row) || takenBack(row)))) return undefined;
  return { cut, path: [...path.map(redactToolMessage), ...branch.reverse()], all: [...all.map(redactToolMessage), ...named, ...since] };
}

const syncedUpserts = new WeakMap<DatabaseSync, StatementSync>();

/** Pass the transaction handle to commit rows and their sync outbox together. */
export function applySyncedRows(
  threadId: string,
  messages: readonly Message[],
  activeLeafId?: string | null,
  database?: DatabaseSync,
): number {
  if (!database) return withMessageTransaction((transaction) => applySyncedRows(threadId, messages, activeLeafId, transaction));
  // BEFORE INSERT forgets the old search block even when an upsert would leave the row alone.
  const upsert = syncedUpserts.get(database) ?? database.prepare(
    "INSERT INTO messages (thread_id, id, at, role, kind, text, json) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 " +
      "WHERE NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = ?1 AND id = ?2 AND json = ?7) " +
      "ON CONFLICT(thread_id, id) DO UPDATE SET at = excluded.at, role = excluded.role, kind = excluded.kind, " +
      "text = excluded.text, json = excluded.json",
  );
  syncedUpserts.set(database, upsert);
  let touched = 0;
  if (messages.length) lastTimes.delete(threadId);
  for (const source of messages) {
    const message = redactToolMessage(source);
    touched += Number(upsert.run(
      threadId, message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message),
    ).changes);
  }
  if (activeLeafId !== undefined) {
    touched += Number(database.prepare(
      "INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id " +
        "WHERE thread_state.active_leaf_id IS NOT excluded.active_leaf_id",
    ).run(threadId, activeLeafId).changes);
  }
  return touched;
}

export function linkPositionsOn(handle: DatabaseSync, threadId: string): number[] {
  return handle.prepare(`SELECT rowid FROM messages WHERE thread_id = ? AND ${linkFilter("text")}`).all(threadId).map((row) => Number(row.rowid));
}

/** During the first fill the worker supplies candidates. A link changed meanwhile must pass the same check as a new one. */
export function keepLinkPositions(threadId: string, positions: number[]): void {
  if (positions.length) db().prepare("INSERT INTO lookup_rows SELECT ?, 'link', value FROM json_each(?) WHERE true ON CONFLICT DO NOTHING").run(threadId, JSON.stringify(positions));
}

/** Rows with link syntax, oldest first. */
export function linkRows(threadId: string): Array<{ id: string; at: number; replyTurnId: string | null; role: string; text: string; fromBotId: string | null; author?: Message["author"]; webhook?: true }> {
  // instr and JSON quoting preserve the suffix after a NUL, where LIKE and node:sqlite's TEXT result stop.
  // SAFETY: id, role and textJson are TEXT, at is an INTEGER, replyTurnId, fromBotId and authorJson are nullable TEXT, webhook is a nullable JSON boolean.
  const rows = db().prepare(
    "SELECT id, at, json_extract(json, '$.replyTurnId') AS replyTurnId, role, json_quote(text) AS textJson, json_extract(json, '$.from.botId') AS fromBotId, json_extract(json, '$.author') AS authorJson, json_extract(json, '$.webhook') AS webhook " +
      "FROM lookup_rows l CROSS JOIN messages ON messages.rowid = l.position AND messages.thread_id = l.thread_id " +
      `WHERE l.thread_id = ? AND l.key = 'link' AND ${linkFilter("text")} ORDER BY l.position`,
  ).all(threadId) as Array<{ id: string; at: number; replyTurnId: string | null; role: string; textJson: string; fromBotId: string | null; authorJson: string | null; webhook: number | null }>;
  return rows.map(({ textJson, authorJson, webhook, ...row }) => ({ ...row, text: JSON.parse(textJson), author: authorJson ? JSON.parse(authorJson) : undefined, webhook: webhook ? true : undefined }));
}

export function firstUserText(threadId: string): string | undefined {
  const rows = db().prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'user' AND kind = 'text' ORDER BY rowid").iterate(threadId);
  for (const row of rows) {
    const { text } = rowToMessage({ json: String(row.json) });
    if (text?.trim()) return text;
  }
}

/** A missing parent, a second root or a cycle can put other lines ahead of this root. */
export function startsRoomOn(handle: DatabaseSync, threadId: string, root: string): boolean {
  return !handle.prepare(`SELECT 1 FROM messages m INDEXED BY messages_parent
    WHERE m.thread_id = ?1 AND m.rowid <> (SELECT rowid FROM messages WHERE thread_id = ?1 AND id = ?2)
      AND NOT EXISTS (SELECT 1 FROM messages p WHERE p.thread_id = ?1
        AND p.id = json_extract(m.json, '$.parentId') AND p.rowid < m.rowid) LIMIT 1`).get(threadId, root);
}

export function firstRoomQuestion(threadId: string): string | undefined {
  const handle = db();
  const first = handle.prepare("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid LIMIT 1").get(threadId);
  if (!first) return;
  const row = rowToMessage({ json: String(first.json) });
  if (row.parentId === null && row.role === "user" && row.kind === "text" && row.text?.trim() && startsRoomOn(handle, threadId, row.id)) return row.text;
}

/** Candidates for localPictures, including pictures on branches other than the one on screen. */
export function pictureIdsOn(handle: DatabaseSync, threadId: string, since: number, after: number) {
  const page = 128;
  const rows = handle.prepare(
    `SELECT rowid AS cursor, id FROM messages INDEXED BY messages_thread WHERE thread_id = ? AND rowid > ? AND at > ?
     AND (instr(json, '"image"') OR instr(json, '"pictures"') OR instr(text, '<attached-') OR instr(text, '/api/attachments/'))
     ORDER BY rowid LIMIT ?`,
  ).all(threadId, after, since, page);
  return { ids: rows.map((row) => String(row.id)), next: rows.length === page ? Number(rows.at(-1)!.cursor) : undefined };
}

/** The ids of the lines a person sent with a file after `since`. */
export function sentFileIdsOn(handle: DatabaseSync, threadId: string, since: number): string[] {
  return handle.prepare("SELECT id FROM messages INDEXED BY messages_thread_at WHERE thread_id = ? AND at > ? AND role = 'user' AND instr(text, '<attached-file') ORDER BY rowid")
    .all(threadId, since).map((row) => String(row.id));
}

/** One stored row by key, without loading its thread. */
export function readMessage(threadId: string, id: string): Message | undefined {
  // SAFETY: This projection selects the stored message JSON.
  const row = db().prepare("SELECT json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, id) as { json: string } | undefined;
  return row && rowToMessage(row);
}

/** What this person's PCs wrote to one row before they heard of each other, as chat sync keeps it. */
export function keptVersions(threadId: string, id: string): Message[] {
  if (!db().prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sync_v2_frontier'").get()) return [];
  // SAFETY: Chat sync keeps only checked rows of this kind.
  return db().prepare("SELECT json_extract(json, '$.value') AS json FROM sync_v2_frontier WHERE thread = ? AND kind = 'row' AND row_id = ?")
    .all(threadId, id).map((row) => rowToMessage(row as { json: string }));
}

/** A routine run's card by run id, from its index. */
export function routineRunRow(threadId: string, runId: string): Message | undefined {
  // SAFETY: This projection selects the stored message JSON.
  const row = db().prepare("SELECT json FROM messages WHERE thread_id = ? AND kind = 'routine.run' AND json_extract(json, '$.routineRun.runId') = ? ORDER BY rowid LIMIT 1").get(threadId, runId) as { json: string } | undefined;
  return row && rowToMessage(row);
}

/** A chat's rows with this key, in stored order. Those from before row_keys are found once noteOlderRows has looked for them. */
export function keyedRows(threadId: string, key: string): Array<{ position: number; json: string }> {
  // SAFETY: position is the rowid and json is the NOT NULL column.
  return db().prepare(`SELECT k.position, m.json FROM row_keys k CROSS JOIN messages m ON m.rowid = k.position AND m.thread_id = k.thread_id WHERE k.thread_id = ? AND k.key = ? AND ${rowKey("m.")} = k.key ORDER BY k.position`).all(threadId, key) as Array<{ position: number; json: string }>;
}

/** A handoff's line in a chat, by its mail key. */
export function mailRow(threadId: string, mailKey: string): Message | undefined {
  const [row] = keyedRows(threadId, mailKey);
  return row && rowToMessage(row);
}

/** Whether row_keys can lack rows with this key: it was in use before they were kept, and nobody has looked. */
export function keyUnread(threadId: string, key: string, at: number): boolean {
  return Boolean(db().prepare("SELECT 1 FROM row_keys_since WHERE at > ? AND NOT EXISTS (SELECT 1 FROM row_keys WHERE thread_id = ? AND key = ? AND position = 0)").get(at, threadId, key));
}

/** Where the rows with this key stand. It reads the chat back to a handoff's one line, and every note for a pane's, so only a worker calls it. */
export function keyPlacesOn(handle: DatabaseSync, threadId: string, key: string): number[] {
  const notes = key.startsWith("[pane ");
  const from = notes && !missingIndexes(handle).some(({ name }) => name === "messages_note") ? "messages INDEXED BY messages_note" : "messages";
  // short statements: the app cannot quit while one runs
  const page = handle.prepare(`SELECT rowid AS position, ${rowKey("")} AS key FROM ${from} WHERE thread_id = ? AND rowid < ?${notes ? " AND kind = 'note'" : ""} ORDER BY rowid DESC LIMIT 1000`);
  const places: number[] = [];
  for (let rows = page.all(threadId, Number.MAX_SAFE_INTEGER); rows.length && (notes || !places.length); rows = page.all(threadId, rows.at(-1)!.position!)) {
    for (const row of rows) if (row.key === key) places.push(Number(row.position));
  }
  return places;
}

/** Notes the rows from before row_keys that a worker found, and as place 0 that it has looked. */
export function noteKeys(threadId: string, key: string, places: readonly number[]): void {
  db().prepare("INSERT INTO row_keys SELECT ?, ?, value FROM json_each(?) WHERE true ON CONFLICT DO NOTHING").run(threadId, key, JSON.stringify([0, ...places]));
}

export function hasCompaction(threadId: string): boolean {
  return Boolean(db().prepare("SELECT 1 FROM messages WHERE thread_id = ? AND kind = 'compaction' LIMIT 1").get(threadId));
}

/** The stored active path's newest summary, found from the indexes alone: only its own row is read. `kept` as storedHead takes it. */
export function lastStoredCompaction(threadId: string, kept?: string | null): Message | undefined {
  const head = storedHead(threadId, kept);
  if (!head) return undefined;
  for (const id of idsUp(threadId, head, db().prepare("SELECT id, rowid AS position FROM messages WHERE thread_id = ? AND kind = 'compaction'").all(threadId))) return readMessage(threadId, id);
  return undefined;
}

export type NoteMarkers = Pick<TaskRecord, "paneNotesDeliveredId" | "paneNotesSkippedId"> & { textOnly?: boolean; typed?: boolean };

export function stepsPendingOn(handle: DatabaseSync, threadId: string): boolean {
  return !!handle.prepare("SELECT 1 FROM jumps_unread WHERE thread_id = ?1 UNION ALL SELECT 1 FROM worker_steps_unfilled WHERE thread_id = ?1").get(threadId);
}

function pathStretches(threadId: string, leaf: string, database: DatabaseSync = db()) {
  return stretchesUp(threadId, leaf, 0, stepsPendingOn(database, threadId), database);
}

/** A delivery or skip marker can be any row, even a step that could never wake the bot. */
function* noteRowsBack(threadId: string, leaf: string, markers: NoteMarkers): Generator<Message> {
  const database = db();
  const place = (id?: string | null) => id ? rowCursor(threadId, id) ?? null : null;
  const delivered = place(markers.paneNotesDeliveredId);
  const skipped = place(markers.paneNotesSkippedId);
  // The last batch still lives in messages alone.
  const list = markers.typed ? "ask_rows" : "wake_rows";
  const wanted = markers.typed ? typedRow("") : wakeRow("");
  const last = unfilledRows(database, list) ?? 0;
  const positions = database.prepare(`SELECT position FROM ${list} WHERE thread_id = ?1 AND position BETWEEN ?2 AND ?3
    UNION SELECT rowid FROM messages WHERE thread_id = ?1 AND rowid BETWEEN
      max(?2, (SELECT MAX(rowid) FROM messages) / ${ASK_BATCH} * ${ASK_BATCH} + 1) AND ?3 AND ${wanted}
    UNION SELECT ?4 WHERE ?4 BETWEEN ?2 AND ?3
    UNION SELECT ?5 WHERE ?5 BETWEEN ?2 AND ?3 ORDER BY 1 DESC`);
  const older = last && database.prepare(`SELECT rowid AS position FROM messages WHERE thread_id = ? AND rowid BETWEEN ? AND ?
    AND (rowid IN (?, ?) OR ${markers.textOnly ? "text IS NOT NULL AND " : ""}${wanted}) ORDER BY rowid DESC`);
  function* places(bottom: number, top: number) {
    if (top > last) yield* positions.iterate(threadId, Math.max(bottom, last + 1), top, delivered, skipped);
    if (older && bottom <= last) yield* older.iterate(threadId, bottom, Math.min(top, last), delivered, skipped);
  }
  // A row can change during a fill or reuse the place of a replaced note.
  const read = database.prepare(`SELECT json FROM messages WHERE thread_id = ? AND rowid = ? AND (rowid IN (?, ?) OR ${wanted})`);
  const seen = new Set<number>();
  for (const { top, bottom } of pathStretches(threadId, leaf)) {
    for (const row of places(bottom, top)) {
      const at = Number(row.position);
      if (seen.has(at)) return;
      seen.add(at);
      const found = read.get(threadId, at, delivered, skipped);
      if (found) yield rowToMessage({ json: String(found.json) });
    }
  }
}

/** The active path newest first, or just rows that can affect a note window when given its markers, or just typed lines. */
export function activePathBack(threadId: string, kept?: string | null, notes?: NoteMarkers): Iterable<Message> | null {
  if (!notes) return activePathBackOn(db(), threadId, kept);
  const leaf = storedHead(threadId, kept);
  return leaf ? noteRowsBack(threadId, leaf, notes) : null;
}

export function activePathBackOn(database: DatabaseSync, threadId: string, kept?: string | null): Iterable<Message> | null {
  const leaf = storedHeadOn(database, threadId, kept);
  if (!leaf) return null;
  const read = linkedRowOn(database, threadId);
  return (function* () {
    const seen = new Set<string>();
    for (let id: string | null | undefined = leaf; id && !seen.has(id); ) {
      seen.add(id);
      const message = read(id);
      if (!message) return;
      yield message;
      id = message.parentId;
    }
  })();
}

/** activePathBackOn for an unread count: every row down to the first one not `shown`, then only the text rows stamped after `since` and the row `mark`. */
export function* unreadPathBackOn(database: DatabaseSync, threadId: string, shown: ReadonlySet<string>, since: number, mark?: string | null): Generator<Message> {
  const seen = new Set<string>();
  let next: string | null | undefined;
  for (const row of activePathBackOn(database, threadId) ?? []) {
    yield row;
    seen.add(row.id);
    next = row.parentId;
    if (!shown.has(row.id)) break;
  }
  if (!next) return;
  const places = database.prepare("SELECT rowid AS position, id FROM messages WHERE thread_id = ?1 AND at > ?2 AND kind = 'text' UNION SELECT rowid, id FROM messages WHERE thread_id = ?1 AND id = ?3 ORDER BY 1")
    .all(threadId, since, mark ?? null).filter((row) => !seen.has(String(row.id))).map((row) => Number(row.position));
  const read = database.prepare("SELECT json FROM messages WHERE rowid = ?");
  let left = places.length;
  for (const { top, bottom } of left ? stretchesUp(threadId, next, 0, stepsPendingOn(database, threadId), database) : []) {
    for (let i = placesBefore(places, top + 1) - 1; places[i]! >= bottom; i--) {
      const found = read.get(places[i]!);
      if (!found) continue;
      const row = rowToMessage({ json: String(found.json) });
      if (seen.has(row.id)) return;
      seen.add(row.id);
      yield row;
      if (!--left) return;
    }
  }
}

/** Reads a row by id with its parent: flat legacy rows omit theirs, while an explicit null ends the branch. */
function linkedRowOn(database: DatabaseSync, threadId: string): (id: string) => Message | undefined {
  const row = database.prepare("SELECT rowid AS position, json FROM messages WHERE thread_id = ? AND id = ?");
  let previous: StatementSync | undefined;
  let stored: StatementSync | undefined;
  let reads = 0;
  // the stored rows a long walk goes through next, newest first, and the change count they were read at
  let run: Array<{ id: string; json: string }> = [];
  let places = new Map<string, number>();
  let version: number | undefined;
  return (id) => {
    const at = version === changes.get(threadId) ? places.get(id) : undefined;
    if (at !== undefined) {
      const message = rowToMessage(run[at]!);
      if (message.parentId === undefined) message.parentId = run[at + 1]?.id ?? null;
      return message;
    }
    // SAFETY: This projection selects SQLite's rowid and the stored message JSON.
    const found = row.get(threadId, id) as { position: number; json: string } | undefined;
    if (!found) return undefined;
    if (++reads > 8) {
      stored ??= database.prepare("SELECT id, json FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 257");
      // SAFETY: This projection selects the row's id and its stored JSON.
      run = stored.all(threadId, found.position) as typeof run;
      // the last of a full run only names the parent of a flat row before it
      places = new Map(run.slice(0, 256).map((next, index) => [next.id, index]));
      version = changes.get(threadId);
    }
    const message = rowToMessage(found);
    if (message.parentId === undefined) {
      previous ??= database.prepare("SELECT id FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1");
      // SAFETY: Row ids are TEXT.
      const prior = previous.get(threadId, found.position) as { id: string } | undefined;
      message.parentId = prior?.id ?? null;
    }
    return message;
  };
}

/** Of the next `count` shown lines from `from` up (true: from the shown end), those `page` lacks, oldest first: a join can put a line far from where it is saved. */
export function linesUpOn(handle: DatabaseSync, threadId: string, from: string | true, count: number, page: readonly Message[]): Message[] {
  const head = from === true ? storedHeadOn(handle, threadId) : from;
  // In a flat legacy page each unnamed parent is the row just above it.
  if (head === page.at(-1)?.id && (page.length === count || page[0]?.parentId === null)
    && page.every((row, i) => !i || row.parentId === undefined || row.parentId === page[i - 1]!.id)) return [];
  const saved = new Map(page.map((message) => [message.id, message]));
  const read = linkedRowOn(handle, threadId);
  const lines: Message[] = [];
  const passed = new Set<string>();
  for (let id = head; id && !passed.has(id) && passed.size < count; ) {
    passed.add(id);
    const held = saved.get(id);
    const message = held?.parentId === undefined ? read(id) : held;
    if (!message) break;
    if (!held) lines.push(message);
    id = message.parentId;
  }
  return lines.reverse();
}

/** Which of `rows` the path up from `leaf` holds, newest first. The walk ends with the last one it finds. */
function* idsUp(threadId: string, leaf: string, rows: ReadonlyArray<Record<string, unknown>>, database?: DatabaseSync): Generator<string> {
  const places = rows.map((row) => ({ at: Number(row.position), id: String(row.id) })).sort((a, b) => a.at - b.at);
  const found = new Set<number>();
  for (const { top, bottom } of pathStretches(threadId, leaf, database)) {
    let i = 0;
    for (let end = places.length; i < end;) {
      const middle = (i + end) >> 1;
      if (places[middle]!.at <= top) i = middle + 1;
      else end = middle;
    }
    for (let place = places[--i]; place && place.at >= bottom; place = places[--i]) {
      if (!found.has(place.at)) yield place.id;
      found.add(place.at);
    }
    if (found.size === places.length) return;
  }
}

/** A synced branch can double back in stored order, so the ids come back in the order asked. */
export function onStoredPath(threadId: string, ids: readonly string[], kept?: string | null): Set<string> {
  const head = storedHead(threadId, kept);
  return head ? idsOnPathOn(db(), threadId, head, ids) : new Set();
}

/** onStoredPath from a known `head`; cold-thread-worker.ts runs it on its own handle. */
export function idsOnPathOn(handle: DatabaseSync, threadId: string, head: string, ids: readonly string[]): Set<string> {
  if (!ids.length) return new Set();
  const rows = handle.prepare("SELECT m.id, m.rowid AS position FROM json_each(?) k CROSS JOIN messages m ON m.thread_id = ? AND m.id = k.value").all(JSON.stringify(ids), threadId);
  if (rows.every((row) => row.id === head)) return new Set(rows.length ? [head] : []);
  const found = new Set(idsUp(threadId, head, rows, handle));
  return new Set(ids.filter((id) => found.has(id)));
}

/** onStoredPath as the rows kept for a turn's start tell it: the parents are read only from `head` up to the cut. Undefined with none kept, or on a branch that does not meet them. */
export function onKeptPath(threadId: string, ids: readonly string[], head?: string | null): Set<string> | undefined {
  const kept = db().prepare("SELECT last, cut, strays FROM prompt_rows WHERE thread_id = ?").get(threadId);
  if (!kept) return undefined;
  const strays = new Set<unknown>(JSON.parse(String(kept.strays)));
  const read = db().prepare("SELECT rowid <= ?3 AS old, json_extract(json, '$.parentId') AS parent FROM messages WHERE thread_id = ?1 AND id = ?2");
  const above = (id: string, row = read.get(threadId, id, kept.last)) => Boolean(row?.old) && !strays.has(id);
  const asked = new Set(ids);
  const tail = new Set<string>();
  for (let id = String(head); asked.size && id !== kept.cut; ) {
    const row = read.get(threadId, id, kept.last);
    if (!row || tail.has(id) || above(id, row)) return undefined;
    tail.add(id);
    asked.delete(id);
    id = String(row.parent);
  }
  return new Set(ids.filter((id) => tail.has(id) || above(id)));
}

/** The stored rows from `head` up as their parentId alone names them: a flat legacy row ends the path, and a parent not stored yet is its last id. Workers run it on their own handle. */
export function storedPathOn(handle: DatabaseSync, threadId: string, head: string | null): ReadonlySet<string> {
  return indexedPath(handle, threadId, head, false);
}

/** The active path's ids newest first from the parent and id indexes alone, chaining flat legacy rows like activePathBack. */
export function activePathIdsOn(handle: DatabaseSync, threadId: string, head: string | null): ReadonlySet<string> {
  return indexedPath(handle, threadId, head, true);
}

function indexedPath(database: DatabaseSync, threadId: string, head: string | null, chainFlat: boolean, parentsById?: ReadonlyMap<string, string | null>): Set<string> {
  // SAFETY: These projections select SQLite's rowid with the message's parentId or id TEXT, both covered by an index.
  const parents = database.prepare("SELECT rowid AS position, json_extract(json, '$.parentId') AS parent FROM messages WHERE thread_id = ?").all(threadId) as Array<{ position: number; parent: string | null }>;
  const rows = database.prepare("SELECT rowid AS position, id FROM messages WHERE thread_id = ?").all(threadId) as Array<{ position: number; id: string }>;
  // flat legacy rows omit parentId and follow the row stored before them, as activePathBack reads them; an explicit null ends the branch
  // SAFETY: This projection selects SQLite's rowid.
  const flat = new Set(chainFlat ? (database.prepare("SELECT rowid AS position FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') IS NULL AND json_type(json, '$.parentId') IS NULL").all(threadId) as Array<{ position: number }>).map((row) => row.position) : []);
  const parentAt = new Map(parents.map((row) => [row.position, row.parent]));
  const positionOf = new Map(rows.map((row) => [row.id, row.position]));
  const stored = flat.size ? rows.sort((a, b) => a.position - b.position) : rows;
  const indexAt = flat.size ? new Map(stored.map((row, index) => [row.position, index])) : undefined;
  const path = new Set<string>();
  for (let id: string | null | undefined = head; id && !path.has(id);) {
    const position = positionOf.get(id);
    if (position === undefined) {
      if (!chainFlat) path.add(id);
      break;
    }
    path.add(id);
    id = parentsById?.has(id) ? parentsById.get(id) : flat.has(position) ? stored[indexAt!.get(position)! - 1]?.id : parentAt.get(position);
  }
  return path;
}

export function firstSecretOnPath(threadId: string, head: string | null, matches: (row: Message) => boolean): Message | undefined {
  if (!head) return;
  // SAFETY: This projection selects the stored message JSON.
  const rows = db().prepare("SELECT id, rowid AS position, json FROM messages WHERE thread_id = ? AND kind = 'secret'").all(threadId) as Array<{ id: string; position: number; json: string }>;
  const cards = new Map(rows.map(rowToMessage).filter(matches).map((row) => [row.id, row]));
  if (!cards.size) return;
  if (cards.size === 1 && cards.has(head)) return cards.get(head);
  let first: Message | undefined;
  for (const id of idsUp(threadId, head, rows.filter((row) => cards.has(row.id)))) first = cards.get(id);
  return first;
}

/** The rows messageWindow slices from messagesFor(threadId) around `id`, read by key without loading the thread; null when no stored row has that id. */
export function storedWindow(threadId: string, id: string, limit: number): { messages: Message[]; hasMore: boolean } | null {
  const database = db();
  // SAFETY: This projection selects SQLite's rowid.
  const target = database.prepare("SELECT rowid AS position FROM messages WHERE thread_id = ? AND id = ?").get(threadId, id) as { position: number } | undefined;
  if (!target) return null;
  if (limit < 1) return { messages: [], hasMore: true };
  type Row = { id: string; json: string };
  type Positioned = Row & { position: number };
  // SAFETY: The forward rows include SQLite's rowid alongside the message id and JSON.
  const newer = database.prepare("SELECT rowid AS position, id, json FROM messages WHERE thread_id = ? AND rowid >= ? ORDER BY rowid LIMIT ?").all(threadId, target.position, limit) as Positioned[];
  // half the page before the row, more when the chat ends sooner; one extra row tells whether older ones remain
  const wanted = Math.max(Math.floor((limit - 1) / 2), limit - newer.length);
  const older = database.prepare("SELECT id, json FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?").all(threadId, target.position, wanted + 1) as Row[];
  const shown = older.slice(0, wanted).reverse();
  // flat legacy rows chain to the row stored before them, as a loaded thread chains them
  let prev = older[shown.length]?.id ?? null;
  const take = limit - shown.length;
  const page = [...shown, ...newer.slice(0, take)];
  const question = (row: Row) => row.json.includes('"council":');
  if ((newer.length > take || newer.length === limit) && page.some(question)) {
    let end = newer[take - 1]!.position;
    const last = new Map<string, number>();
    const links = database.prepare("SELECT rowid AS position, json_extract(json, '$.turnLineId') AS ask FROM messages WHERE thread_id = ? AND rowid > ? AND instr(json, '\"vote\":') > 0 ORDER BY rowid");
    for (const { ask, position } of links.iterate(threadId, end)) if (typeof ask === "string") last.set(ask, Number(position));
    const extend = (row: Row) => { if (question(row)) end = Math.max(end, last.get(row.id) ?? end); };
    page.forEach(extend);
    // The first read may already hold some of the rows an overlapping question needs.
    for (let i = take; i < newer.length && newer[i]!.position <= end; i++) {
      page.push(newer[i]!);
      extend(newer[i]!);
    }
    if (end > newer.at(-1)!.position) {
      const rest = database.prepare("SELECT rowid AS position, id, json FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid");
      for (const row of rest.iterate(threadId, newer.at(-1)!.position) as Iterable<Positioned>) {
        page.push(row);
        extend(row);
        if (row.position >= end) break;
      }
    }
  }
  const messages = page.map((row) => {
    const message = rowToMessage(row);
    if (message.parentId === undefined) message.parentId = prev;
    prev = message.id;
    return message;
  });
  return { messages, hasMore: older.length > shown.length };
}

/** A thread's rows newest first, parsed only as far as the caller reads. */
export function rowsBack(threadId: string): Iterable<Message> {
  // SAFETY: This projection selects the stored message JSON.
  const rows = db().prepare("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid DESC").iterate(threadId) as Iterable<{ json: string }>;
  return (function* () {
    for (const row of rows) yield rowToMessage(row);
  })();
}

/** The rowid of a thread's newest stored row, or 0 when it has none here. */
export function lastCursor(threadId: string): number {
  // SAFETY: MAX(rowid) returns one integer row, NULL for no rows.
  const row = db().prepare("SELECT MAX(rowid) AS cursor FROM messages WHERE thread_id = ?").get(threadId) as { cursor: number | null };
  return row.cursor ?? 0;
}

/** A thread's note rows newest first, parsed only as far as the caller reads. */
export function notesBack(threadId: string): Iterable<Message> {
  return notesBackOn(db(), threadId);
}

/** notesBack on another handle: boot-reads.ts reads the same rows on its worker's own connection. */
export function notesBackOn(handle: DatabaseSync, threadId: string, repos = false): Iterable<Message> {
  const filter = repos ? " AND ((instr(text, '/') AND (instr(text, '#') OR instr(lower(text), '/pull/'))) OR instr(text, 'DONE ') OR instr(text, 'FAIL ') OR instr(text, 'BLOCKED '))" : "";
  // SAFETY: This projection selects the stored message JSON.
  const rows = handle.prepare(`SELECT json FROM messages WHERE thread_id = ? AND kind = 'note'${filter} ORDER BY rowid DESC`).iterate(threadId) as Iterable<{ json: string }>;
  return (function* () {
    for (const row of rows) yield rowToMessage(row);
  })();
}

/** A thread's note rows stamped at or after `at`, newest first: a pane edited after every note reads none; cold-thread-worker.ts runs it on its own handle. */
export function notesSinceOn(handle: DatabaseSync, threadId: string, at: number): Iterable<Message> {
  // SAFETY: This projection selects the stored message JSON.
  const rows = handle.prepare("SELECT json FROM messages INDEXED BY messages_thread_at WHERE thread_id = ? AND kind = 'note' AND at >= ? ORDER BY rowid DESC").iterate(threadId, at) as Iterable<{ json: string }>;
  return (function* () {
    for (const row of rows) yield rowToMessage(row);
  })();
}

/** From here on a walk may read the chat's other branch points at once, a tenth of the cost each, if it came far enough up the chat to be worth it. */
const DEEP_WALK = 1_024;

/** The path up from `leaf` as stretches of rows each stored right after its parent, newest first, down to `from`. A long run comes in several pieces: a walk that ends early never looks at the branch points above it. */
export function* stretchesUp(threadId: string, leaf: string, from: number, unfilled = false, handle: DatabaseSync = db()): Generator<{ top: number; bottom: number }> {
  const before = (place: string) => `(SELECT MAX(rowid) FROM messages INDEXED BY messages_thread WHERE thread_id = ?1 AND rowid < ${place})`;
  // A replaced parent can move past a child that never needed its own step.
  const steps = (range: string) => `SELECT position, parent_position AS parent FROM worker_step_rows s WHERE thread_id = ?1 AND position ${range}
    AND parent IS NOT NULL AND parent_position IS NOT ${before("s.position")} ORDER BY position DESC`;
  const nearest = handle.prepare(unfilled
    // The parent index tells which rows follow the one before them, so a long step's output stays unread. +id: compared as TEXT the index would not serve.
    ? `SELECT m.rowid AS position, (SELECT rowid FROM messages WHERE thread_id = ?1 AND id = json_extract(m.json, '$.parentId')) AS parent
       FROM messages m INDEXED BY messages_thread WHERE m.thread_id = ?1 AND m.rowid BETWEEN ?2 AND ?3
         AND CASE WHEN EXISTS (SELECT 1 FROM messages c INDEXED BY messages_parent WHERE c.thread_id = ?1 AND c.rowid = m.rowid
           AND json_extract(c.json, '$.parentId') = (SELECT +id FROM messages WHERE rowid = ${before("m.rowid")}))
         THEN 0 ELSE json_type(m.json, '$.parentId') IS NOT NULL END ORDER BY m.rowid DESC LIMIT 1`
    : steps("BETWEEN ?2 AND ?3") + " LIMIT 1");
  const linesIn = unfilled ? handle.prepare("SELECT count(*) AS n FROM messages INDEXED BY messages_thread WHERE thread_id = ? AND rowid BETWEEN ? AND ?") : undefined;
  const readRest = () => handle.prepare(unfilled
    ? `SELECT position, parent FROM (SELECT m.rowid AS position, p.rowid AS parent FROM messages m INDEXED BY messages_parent
         LEFT JOIN messages p ON p.thread_id = m.thread_id AND p.id = json_extract(m.json, '$.parentId')
         WHERE m.thread_id = ?1 AND m.rowid >= ?2 AND p.rowid IS NOT m.rowid - 1
           AND (json_extract(m.json, '$.parentId') IS NOT NULL OR json_type(m.json, '$.parentId') IS NOT NULL)) s
       WHERE parent IS NOT ${before("s.position")} ORDER BY position DESC`
    : steps(">= ?2")).all(threadId, from);
  let rest: ReturnType<typeof readRest> | undefined;
  /** A sync can store every parent after its child, so the next one may be anywhere in the list. */
  const inRest = (top: number) => {
    let next = 0;
    for (let end = rest!.length; next < end;) {
      const middle = (next + end) >> 1;
      if (Number(rest![middle]!.position) > top) next = middle + 1;
      else end = middle;
    }
    return rest![next];
  };
  const seen = new Set<number>();
  let span = ASK_BATCH;
  let spent = 0;
  let check = DEEP_WALK;
  for (let top = rowCursor(threadId, leaf, handle) ?? 0; top && top >= from;) {
    if (!rest && spent >= check) {
      const { size } = handle.prepare(`SELECT count(*) AS size FROM ${unfilled ? "messages INDEXED BY messages_thread" : "worker_step_rows"} WHERE thread_id = ?`).get(threadId)!;
      // read at once, a row costs far less than a step in the list does
      if (Number(size) <= spent * ASK_BATCH * (unfilled ? 4 : 1)) rest = readRest();
      check = spent * 2;
    }
    const low = rest ? from : Math.max(from, top - span + 1);
    const jump = rest ? inRest(top) : nearest.get(threadId, low, top);
    const bottom = Number(jump?.position ?? low);
    yield { top, bottom };
    if (jump ? seen.has(bottom) : low === from) return;
    if (jump) seen.add(bottom);
    // without the list of steps, four of this chat's rows looked at cost about as much as one question
    spent += linesIn && !jump ? Math.max(1, Number(linesIn.get(threadId, low, top)!.n) / 4) : 1;
    span = jump ? ASK_BATCH : span * 2;
    // with no branch point in it, a piece's lowest row follows the row stored before it
    top = jump ? Number(jump.parent) : low - 1;
  }
}

const roomAsks = new Map<string, { version: string; rows: Message[]; quoted: Set<string> }>();

/** Imports before the first room opens have no cached questions to invalidate. */
function watchRoomAsks(database: DatabaseSync) {
  database.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS room_ask_insert BEFORE INSERT ON main.messages
      WHEN new.kind = 'options' OR new.role = 'user' OR EXISTS (
        SELECT 1 FROM messages WHERE thread_id = new.thread_id AND id = new.id)
      BEGIN SELECT room_asks_changed(new.thread_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS room_entry_insert AFTER INSERT ON main.messages WHEN json_extract(new.json, '$.roomEntryId') IS NOT NULL
      BEGIN SELECT room_entry_added(new.thread_id, new.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS room_ask_update AFTER UPDATE ON main.messages
      WHEN old.kind = 'options' OR new.kind = 'options' OR old.role = 'user' OR new.role = 'user'
        OR json_extract(old.json, '$.roomEntryId') IS NOT json_extract(new.json, '$.roomEntryId')
      BEGIN SELECT room_asks_changed(old.thread_id); SELECT room_asks_changed(new.thread_id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS room_ask_delete AFTER DELETE ON main.messages
      BEGIN SELECT room_asks_changed(old.thread_id); END;
  `);
}

/** A tool update changes the step but cannot settle a question. */
export function roomAskRows<T extends Message[] | undefined>(threadId: string, read: () => T): Message[] | T {
  const version = databaseVersion();
  const held = roomAsks.get(threadId);
  if (version && held?.version === version) return held.rows;
  const rows = read();
  if (version && rows) {
    if (!roomAsks.size) watchRoomAsks(db());
    const quoted = new Set<string>();
    for (const row of rows) {
      if (row.turnLineId) quoted.add(row.turnLineId);
      if (row.card?.replyId) quoted.add(row.card.replyId);
    }
    roomAsks.set(threadId, { version, rows, quoted });
  }
  return rows;
}

/** Before the first fill, one walk on the reader finds both the open cards and the entries above them. */
export function oldRoomAsksOn(handle: DatabaseSync, threadId: string) {
  const rows: Message[] = [];
  const above = new Map<Message, string | undefined>();
  let entry: string | undefined;
  const read = handle.prepare(`SELECT json FROM messages WHERE thread_id = ? AND
    (kind = 'options' OR (role = 'user' AND kind = 'text') OR json_extract(json, '$.roomEntryId') IS NOT NULL) ORDER BY rowid`);
  for (const { json } of read.iterate(threadId)) {
    const row = rowToMessage({ json: String(json) });
    if (row.kind === "options") above.set(row, entry);
    if (row.roomEntryId) entry = row.roomEntryId;
    if (row.kind === "options" || row.role === "user") rows.push(row);
  }
  const open = [...askStates(rows)].flatMap(([card, ask]) => ask.state === "waiting" ? [card] : []);
  return open.concat(rows.filter(isOpenRequest)).map((card) => ({ card, entry: above.get(card) }));
}

/** A synced parent can be stored after its child. Walk the stretches in branch order for replies too. */
export function recallPathOn(handle: DatabaseSync, threadId: string, branch?: RecallBranch) {
  let head = branch?.head === undefined ? storedHeadOn(handle, threadId) : branch.head;
  const parents = new Map<string, string | null>();
  if (head && branch?.roomOrder) {
    const flat = handle.prepare("SELECT id, at FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') IS NULL AND json_type(json, '$.parentId') IS NULL").all(threadId);
    const old = flat.map((row): RoomLine => ({ id: String(row.id), at: Number(row.at) }));
    for (const row of linkOldLines(old)) parents.set(row.id, row.parentId ?? null);
    if (branch.head === undefined && !handle.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?").get(threadId)?.active_leaf_id) {
      const rows = handle.prepare("SELECT id, at, json_extract(json, '$.parentId') AS parent FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId);
      const lines = rows.map(({ id, at, parent }) => ({ id: String(id), at: Number(at), parentId: parent ? String(parent) : parents.get(String(id)) ?? null }));
      head = roomOrder(lines, null).at(-1)?.id;
    }
  }
  for (const id of branch?.roots ?? []) parents.set(id, null);
  const path: Array<{ bottom: number; top: number }> = [];
  if (head && (parents.size || stepsPendingOn(handle, threadId))) {
    const rows = handle.prepare("SELECT id, rowid AS place FROM messages WHERE thread_id = ?").all(threadId);
    const positions = new Map(rows.map((row) => [String(row.id), Number(row.place)]));
    for (const id of indexedPath(handle, threadId, head, true, parents)) {
      const place = positions.get(id)!;
      const last = path.at(-1);
      if (last && last.bottom === place + 1) last.bottom = place;
      else path.push({ bottom: place, top: place });
    }
  } else if (head) {
    for (const stretch of stretchesUp(threadId, head, 0, false, handle)) path.push(stretch);
  }
  const index = (row: number) => path.findIndex(({ bottom, top }) => row >= bottom && row <= top);
  const has = (row: number, before?: number) => {
    const at = index(row);
    if (before === undefined) return at >= 0;
    const cut = index(before);
    return cut >= 0 && (at > cut || (at === cut && row < before));
  };
  const holds = (id: string) => has(rowCursor(threadId, id, handle) ?? -1);
  const next = (statement: StatementSync, row: number, before?: number) => {
    for (let i = index(row); i >= 0; i--) {
      const { top, bottom } = path[i]!;
      const end = before !== undefined && before >= bottom && before <= top;
      const found = statement.get(threadId, row, end ? before - 1 : top);
      if (found || end) return found;
      if (i) row = path[i - 1]!.bottom - 1;
    }
    return undefined;
  };
  return { has, holds, next };
}

/** A thread's options rows, oldest first, from their index. */
export function optionRows(threadId: string): Message[] {
  // SAFETY: This projection selects the stored message JSON.
  const rows = db().prepare("SELECT json FROM messages WHERE thread_id = ? AND kind = 'options' ORDER BY rowid").all(threadId) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

const slotKey = (slot: string) => "slot:" + (slot.startsWith("room-reply-") ? slot.slice("room-reply-".length) : "");

export function roomSlotOn(handle: DatabaseSync, threadId: string, slot: string): Message[] {
  const row = handle.prepare(`SELECT m.json FROM messages m WHERE m.thread_id = ? AND ${replySlot("m")} = ? ORDER BY m.rowid DESC LIMIT 1`).get(threadId, slotKey(slot));
  return row ? [rowToMessage({ json: String(row.json) })] : [];
}

/** Undefined while the first fill still lacks this slot's newest row. */
export function roomSlotTail(threadId: string, slot: string): Message[] | undefined {
  const key = slotKey(slot);
  let row = db().prepare(`SELECT l.position, m.json FROM lookup_rows l CROSS JOIN messages m ON m.rowid = l.position AND m.thread_id = l.thread_id
    WHERE l.thread_id = ?1 AND l.key = ?2 AND ${replySlot("m")} = ?2 ORDER BY l.position DESC LIMIT 1`).get(threadId, key);
  const last = unfilledRows(db(), "lookup_rows");
  const after = Math.max(Number(row?.position ?? 0), last ?? 0);
  // The unfinished page remembers its side replies until a deletion can reuse their positions.
  if (key === "slot:") row = db().prepare(`SELECT m.rowid AS position, m.json FROM messages m NOT INDEXED
    WHERE m.rowid > max(?2, (SELECT max(rowid) FROM messages) / ${ASK_BATCH} * ${ASK_BATCH}) AND m.thread_id = ?1
      AND m.rowid NOT IN lookup_replies AND ${replySlot("m")} = 'slot:' ORDER BY m.rowid DESC LIMIT 1`).get(threadId, after) ?? row;
  if (last && Number(row?.position ?? 0) < last) return undefined;
  return row ? [rowToMessage({ json: String(row.json) })] : [];
}

export function roomEntries(threadId: string, ids: string[]): Message[] {
  const handle = db();
  const source = unfilledRows(handle, "lookup_rows")
    ? "FROM messages m WHERE m.thread_id = ?"
    : "FROM lookup_rows l CROSS JOIN messages m ON m.rowid = l.position AND m.thread_id = l.thread_id WHERE l.thread_id = ? AND l.key = 'entry'";
  const rows = handle.prepare(`SELECT m.json ${source} AND json_extract(m.json, '$.roomEntryId') IN (SELECT value FROM json_each(?)) ORDER BY m.rowid`)
    .all(threadId, JSON.stringify(ids));
  return rows.map(row => rowToMessage({ json: String(row.json) }));
}

export function roomEntryAbove(threadId: string, id: string): string | undefined {
  const row = db().prepare(`SELECT json_extract(m.json, '$.roomEntryId') AS entry FROM lookup_rows l
    CROSS JOIN messages m ON m.rowid = l.position AND m.thread_id = l.thread_id WHERE l.thread_id = ?1 AND l.key = 'entry'
    AND l.position < (SELECT rowid FROM messages WHERE thread_id = ?1 AND id = ?2)
    AND json_extract(m.json, '$.roomEntryId') <> '' ORDER BY l.position DESC LIMIT 1`).get(threadId, id);
  return row && String(row.entry);
}

/** otherOptionRows, but skips the questions by ask_rows alone: on a cold disk each one read is a wait of its own. */
export function quizRows(threadId: string): Message[] {
  // SAFETY: This projection selects the stored message JSON.
  const rows = db().prepare(`SELECT json FROM messages WHERE thread_id = ?1 AND kind = 'options' AND rowid NOT IN (SELECT position FROM ask_rows WHERE thread_id = ?1 AND key = ${ASK_KEYS.card}) ORDER BY rowid`).all(threadId) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** A thread's options rows but the questions ask_rows notes, oldest first: a long chat holds thousands of those. */
export function otherOptionRows(threadId: string): Message[] {
  // SAFETY: This projection selects the stored message JSON.
  const rows = db().prepare(`SELECT json FROM messages WHERE thread_id = ?1 AND kind = 'options' AND (${askCard("")}) IS NOT TRUE ORDER BY rowid`).all(threadId) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** The newest note saved for a mailbox delivery. No index holds the key, so it reads every keyed note: cold-thread-worker.ts runs it on its own handle. */
export function mailboxNoteOn(handle: DatabaseSync, key: string): string | undefined {
  const row = handle.prepare("SELECT id FROM messages WHERE kind = 'note' AND json_type(json, '$.mailbox.key') = 'text' AND json_extract(json, '$.mailbox.key') = ? ORDER BY at DESC LIMIT 1").get(key);
  return row && String(row.id);
}

export type OpenCredentialCard = { threadId: string; messageId: string };

export function openCredentialCardsOn(handle: DatabaseSync): OpenCredentialCard[] {
  return handle.prepare(
    "SELECT thread_id AS threadId, id AS messageId FROM messages WHERE kind = 'secret' " +
    "AND json_extract(json, '$.secret.provided') IS NOT 1 AND json_extract(json, '$.secret.dismissed') IS NOT 1",
  ).all() as OpenCredentialCard[];
}

/** A thread's stored rows that record file writes, oldest first; cold-thread-worker.ts runs it on its own handle. No index: building one locks out every write for seconds on a 3 GB database. */
export function writeRowsOn(handle: DatabaseSync, threadId: string): Message[] {
  // SAFETY: This projection selects the stored message JSON.
  const rows = handle.prepare("SELECT json FROM messages WHERE thread_id = ? AND kind = 'activity' AND json_extract(json, '$.tool.writes') IS NOT NULL ORDER BY rowid").all(threadId) as Array<{ json: string }>;
  return rows.map(rowToMessage);
}

/** A thread's stored rows since `from`, or only what the person typed, with those stored since the bot last wrote before it (a line that waited), oldest first; cold-thread-worker.ts runs it on its own handle. */
export function rowsSinceOn(handle: DatabaseSync, threadId: string, from: number, typed: boolean): Message[] {
  // SAFETY: This projection selects the stored message JSON.
  return Array.from(handle.prepare(`SELECT json FROM messages ${from ? `WHERE rowid IN (SELECT rowid FROM messages INDEXED BY messages_thread_at WHERE thread_id = ?1 AND at >= ?2
    UNION SELECT rowid FROM messages INDEXED BY messages_thread WHERE thread_id = ?1 AND rowid > coalesce((SELECT rowid FROM messages INDEXED BY messages_thread_at
      WHERE thread_id = ?1 AND at < ?2 AND role = 'bot' ORDER BY at DESC LIMIT 1), 0))` : "INDEXED BY messages_thread WHERE thread_id = ?1 AND at >= ?2"} ${typed ? "AND role = 'user' AND kind = 'text' " : ""}ORDER BY rowid`).iterate(threadId, from) as Iterable<{ json: string }>, rowToMessage);
}

/** Reads the next `limit` rows past a rowid, of those a thread holds now: the last one's rowid, and their user rows' sendIds, oldest first; cold-thread-worker.ts runs it on its own handle. */
export function sendIdsOn(handle: DatabaseSync, threadId: string, limit: number): (after: number) => SendIdRows {
  // sync can bring a new row's sendId after the row: one stored from here on stays past the cursor, where sentRow looks
  // SAFETY: An aggregate always yields one row, whose cursor is null for an empty thread.
  const top = (handle.prepare("SELECT MAX(rowid) AS cursor FROM messages INDEXED BY messages_thread WHERE thread_id = ?").get(threadId) as { cursor: number | null }).cursor ?? 0;
  const last = handle.prepare("SELECT MAX(position) AS cursor FROM (SELECT rowid AS position FROM messages INDEXED BY messages_thread WHERE thread_id = ? AND rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?)");
  const keyed = handle.prepare(
    "SELECT id, json_extract(json, '$.sendId') AS sendId FROM messages INDEXED BY messages_thread WHERE thread_id = ? AND rowid > ? AND rowid <= ? AND role = 'user' AND json_extract(json, '$.sendId') IS NOT NULL ORDER BY rowid",
  );
  return (after) => {
    // SAFETY: An aggregate always yields one row, whose cursor is null past the thread's end.
    const cursor = (last.get(threadId, after, top, limit) as { cursor: number | null }).cursor ?? after;
    // SAFETY: This projection selects the row id and the sendId string it carries.
    return { cursor, rows: keyed.all(threadId, after, cursor) as SendIdRows["rows"] };
  };
}

/** The first user row stored with this sendId, or null when there is none; undefined while sent_lines is not whole. */
export function sentByKey(threadId: string, sendId: string): Message | null | undefined {
  if (unfilledRows(db(), "sent_lines")) return undefined;
  // SAFETY: This projection selects the stored message JSON.
  const row = db().prepare(
    "SELECT m.json FROM sent_lines s CROSS JOIN messages m ON m.rowid = s.position WHERE s.thread_id = ? AND s.send_id = ? AND m.thread_id = s.thread_id AND m.role = 'user' AND json_extract(m.json, '$.sendId') = s.send_id ORDER BY s.position LIMIT 1",
  ).get(threadId, sendId) as { json: string } | undefined;
  return row ? rowToMessage(row) : null;
}

/** The newest stamp a send is clocked past, by sendClock's rule over every stored row: a row's time, or the later acted time of a row that did not wait. */
export function newestStampOn(handle: DatabaseSync, threadId: string): number {
  // SAFETY: Two aggregates always yield one row; each is null for an empty thread.
  const row = handle.prepare(
    "SELECT MAX(at) AS at, MAX(CASE WHEN json_type(json, '$.actedAt') IN ('integer', 'real') AND COALESCE(json_type(json, '$.waited'), 'null') IN ('null', 'false') THEN json_extract(json, '$.actedAt') END) AS acted FROM messages WHERE thread_id = ?",
  ).get(threadId) as { at: number | null; acted: number | null } | undefined;
  return Math.max(0, row?.at ?? 0, row?.acted ?? 0);
}

export function noQuickAsks(threadId: string): boolean {
  const handle = db();
  return !missingIndexes(handle).some(({ name }) => name === "messages_quick_ask")
    && !handle.prepare(`SELECT 1 FROM messages INDEXED BY messages_quick_ask WHERE thread_id = ? AND ${quickAskFilter}`).get(threadId);
}

/** A chat's unanswered quick asks on any of its branches, from their indexes. */
export function unansweredAsksOn(handle: DatabaseSync, threadId: string): Array<{ id: string; at: number }> {
  // SAFETY: The query selects the message table's typed ids and time.
  return handle.prepare(`SELECT id, at FROM messages WHERE thread_id = ? AND ${quickAskFilter}
    AND id NOT IN (SELECT json_extract(json, '$.quick.askId') FROM messages WHERE thread_id = ? AND role = 'bot' AND kind = 'text'
      AND json_extract(json, '$.quick.askId') IS NOT NULL)`).all(threadId, threadId) as Array<{ id: string; at: number }>;
}

/** A chat's unanswered quick asks on its active path, as quick-ask.ts recovers them after a restart. */
export function quickAsksOn(handle: DatabaseSync, threadId: string): Array<{ id: string; at: number }> {
  const found = unansweredAsksOn(handle, threadId);
  // without a saved leaf main reads the path whole (Store.activePath), so every ask stays
  if (!found.length) return found;
  // SAFETY: active_leaf_id is TEXT or NULL.
  const leaf = (handle.prepare("SELECT active_leaf_id AS leaf FROM thread_state WHERE thread_id = ?").get(threadId) as { leaf: string | null } | undefined)?.leaf;
  if (!leaf) return found;
  // only asks on the active path: main walks back until it sees each one, so an ask on a dropped branch would walk it to the root
  const onPath = storedPathOn(handle, threadId, leaf);
  return found.filter((row) => onPath.has(row.id));
}

/** Newest message time without loading the transcript. */
export function lastMessageAt(threadId: string): number | null {
  const database = db();
  const version = databaseVersion(database);
  if (version) {
    if (lastVersion !== version) lastTimes.clear();
    lastVersion = version;
    const known = lastTimes.get(threadId);
    if (known !== undefined) return known;
  }
  const row = database.prepare("SELECT MAX(at) AS at FROM messages WHERE thread_id = ?").get(threadId) as { at: number | null } | undefined;
  const at = row?.at ?? null;
  // a rollback would take the row back and leave its time here
  if (!database.isTransaction) lastTimes.set(threadId, at);
  return at;
}

/** Bot text replies between each pair of neighboring bounds. */
export const BOT_REPLIES_PER_DAY = "WITH day AS (SELECT value AS start, LEAD(value) OVER (ORDER BY key) AS end FROM json_each(?)) " +
  "SELECT (SELECT COUNT(*) FROM messages WHERE role = 'bot' AND kind = 'text' AND at >= start AND at < end) AS count " +
  "FROM day WHERE end IS NOT NULL ORDER BY start";

/** Bot text replies grouped by thread, room speaker and engine tag, all time. */
export const BOT_REPLIES_BY_ENGINE = "SELECT thread_id AS threadId, json_extract(json, '$.from.botId') AS botId, json_extract(json, '$.engine') AS engine, COUNT(*) AS count " +
  "FROM messages WHERE role = 'bot' AND kind = 'text' GROUP BY 1, 2, 3";

type EngineReplies = { threadId: string; botId: string | null; engine: string | null; count: number };

/** Both counts of bot text replies from one state of the store, on a thread of their own: they walk an index of the whole history, seconds from a cold drive. */
export async function botReplyCounts(bounds: readonly number[]): Promise<{ days: number[]; engines: EngineReplies[] }> {
  const reads: Array<[sql: string, ...params: string[]]> = [[BOT_REPLIES_PER_DAY, JSON.stringify(bounds)], [BOT_REPLIES_BY_ENGINE]];
  try {
    const counter = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
      const db = new (require("node:sqlite").DatabaseSync)(workerData.file, { readOnly: true });
      db.exec("BEGIN");
      const [days, engines] = workerData.reads.map(([sql, ...params]) => db.prepare(sql).all(...params));
      db.close();
      parentPort.postMessage({ days: days.map((row) => row.count), engines });`,
      { eval: true, workerData: { file: DB_FILE(), reads } },
    );
    counter.unref();
    // SAFETY: the worker's one message holds both reads, each with the columns its SELECT names.
    const [counts] = (await once(counter, "message")) as [{ days: number[]; engines: EngineReplies[] }];
    return counts;
  } catch (error) {
    console.error("reply counts failed off the server thread; it reads them itself", error);
    // db() would leave an empty file where the real one was moved away
    const file = new DatabaseSync(DB_FILE(), { readOnly: true });
    try {
      // SAFETY: as above.
      const [days, engines] = reads.map(([sql, ...params]) => file.prepare(sql).all(...params)) as [Array<{ count: number }>, EngineReplies[]];
      return { days: days.map((row) => row.count), engines };
    } finally { file.close(); }
  }
}

/** Time of the first bot text reply, or null before any. */
export function firstBotReplyAt(): number | null {
  // SAFETY: This SELECT list is one MIN over an INTEGER column.
  const row = db().prepare("SELECT MIN(at) AS at FROM messages WHERE role = 'bot' AND kind = 'text'").get() as { at: number | null } | undefined;
  return row?.at ?? null;
}

export function deleteThread(threadId: string): void {
  const deleted = withMessageTransaction((database) => {
    const rows = deleteRows(database, threadId);
    database.prepare("DELETE FROM thread_state WHERE thread_id = ?").run(threadId);
    return rows;
  });
  // An empty chat fires no row trigger to finish a previous failed sweep.
  if (!deleted && clearing) db().prepare("SELECT search_block_changed()").get();
}

/** A hit's at and rowid: an in-chat find page past it starts there even once its row is gone. */
export type FindPlace = { at: number; row: number };

export interface SearchHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  /** the matched text, trimmed to a window around the first hit */
  snippet: string;
  /** where the match sits inside `snippet`, for highlighting */
  matchStart: number;
  matchLength: number;
  /** copies of the query in the haystack; find steps through each */
  matches: number;
  /** room messages: which member said it */
  from?: string;
  /** with `at`, where the row sits in its chat: a find page goes on from there even once the row is gone */
  row: number;
}

// Same header and detail block the terminal row draws. Search must not outrun it.
const INPUT_HEADERS = new Set(["Bash", "Update", "Write"]);

type ToolBody = NonNullable<Message["tool"]>;
type ToolDetail = NonNullable<ToolBody["detail"]>;

function shownArgs(verb: string, summary: string | undefined, detail: ToolDetail | undefined, fallback?: string): string | undefined {
  return (INPUT_HEADERS.has(verb) ? detail?.input ?? summary : summary ?? detail?.input) ?? fallback;
}

/** Detail text the terminal row draws: header input, then the visible output or diff lines. */
function shownDetailLines(tool: ToolBody): string[] {
  const detail = tool.detail;
  const lines: string[] = [];
  const args = shownArgs(termVerb(tool.verb ?? tool.name), tool.summary, detail, tool.verb ? tool.name : undefined);
  if (args && (args === detail?.input || args === tool.summary)) lines.push(args);
  if (!detail || detail.outputHidden) return lines;
  const diff = tool.ok !== false && detail.diff?.length ? detail.diff : undefined;
  const body = diff ?? detail.output;
  if (!body?.length) return lines;
  if (!detail.more && diff && detail.input && !lines.includes(detail.input)) lines.push(detail.input);
  for (const line of body) {
    lines.push(diff && (line[0] === "+" || line[0] === "-") ? `${line[0]} ${line.slice(1)}` : line);
  }
  return lines;
}

/** Text a find hit may quote. A person's row reads as its bubble draws it; activity rows include only detail the terminal row draws; `chips` rows draw the name and summary. An error row has none: the chat says it in other words. */
export function searchHaystack(message: Pick<Message, "kind" | "text" | "tool" | "comm" | "council" | "answersCard"> & { role?: Message["role"] }, chips = false): string {
  if (message.kind !== "activity") {
    const verdict = message.council?.verdict;
    const text = shownAnswer({ role: "user", kind: message.kind, text: message.text, answersCard: message.answersCard });
    return [message.role === "user" ? drawnWords(text) : text, ...(verdict ? [verdict.decision, verdict.reason] : [])].join("\n");
  }
  const tool = message.tool;
  if (!tool?.name || tool.name.startsWith("error:")) return "";
  const lines = chips ? (tool.summary ? [tool.summary] : []) : shownDetailLines(tool);
  // a comm chip draws its message body under the label
  const detail = message.comm && message.text ? [...lines, message.text] : lines;
  return detail.length ? `${tool.name}\n${detail.join("\n")}` : tool.name;
}

const searchTextFields = "role, CASE WHEN kind = 'text' AND role = 'user' THEN json_extract(json, '$.council') END AS council_json, " +
  "CASE WHEN kind = 'text' THEN json_extract(json, '$.answersCard') END AS answers_card";
type SearchText = { role: Message["role"]; text: string | null; council_json: string | null; answers_card: string | null };

function textHaystack({ role, text, council_json, answers_card }: SearchText): string {
  // SAFETY: council_json is the $.council object from a stored Message envelope.
  const council = council_json ? JSON.parse(council_json) as Message["council"] : undefined;
  return searchHaystack({ kind: "text", role, text: text ?? "", council, answersCard: answers_card ?? undefined });
}

/** Visible detail text for one activity hit, from the tool object SQLite extracted. `body` is a comm chip's text. */
function activityHaystack(toolJson: string | null, body: string | null, chips: boolean): string {
  if (!toolJson) return "";
  // SAFETY: tool_json is the $.tool object from a stored Message envelope.
  const tool = redactToolMessage({ tool: JSON.parse(toolJson) as ToolBody }).tool;
  const shown = searchHaystack({ kind: "activity", tool }, chips);
  return shown && body ? `${shown}\n${body}` : shown;
}

/** Window around the first case-insensitive hit, with offsets after whitespace folding. */
export function searchSnippet(haystack: string, needle: string): Pick<SearchHit, "snippet" | "matchStart" | "matchLength" | "matches"> {
  const lower = haystack.toLowerCase();
  const hitAt = Math.max(0, lower.indexOf(needle));
  let matches = 0;
  for (let at = lower.indexOf(needle); needle && at >= 0; at = lower.indexOf(needle, at + needle.length)) matches++;
  const start = Math.max(0, hitAt - 60);
  const end = Math.min(haystack.length, hitAt + needle.length + 90);
  const head = start > 0 ? "…" : "";
  const body = haystack.slice(start, end).replace(/\s+/g, " ").trim();
  const snippet = head + body + (end < haystack.length ? "…" : "");
  const folded = needle.replace(/\s+/g, " ");
  const matchStart = snippet.toLowerCase().indexOf(folded);
  return {
    snippet,
    matchStart: matchStart < 0 ? head.length : matchStart,
    matchLength: matchStart < 0 ? 0 : folded.length,
    matches,
  };
}

type SearchNeedle = string | { words: string };

/** Case-insensitive substring search. Across chats, text messages rank
 * ahead of tool rows so a real line is not crowded out by newer paths that
 * repeat it; inside one chat (find bar) it stays newest first, so next and
 * previous follow the transcript. One ordered LIKE scan, deliberately: local
 * transcripts are usually megabytes, and it needs no FTS extension to exist;
 * a gigabyte chat scans for seconds, so an in-chat find runs off the server
 * thread (searchMessagesOn). In one chat, `before` pages past that hit, at
 * its `place` when given, and `ids` limits the scan to those rows.
 * `skip` threads never count toward `limit`, and a scan throws once `dropped` says so.
 * With an `index`, a search over all chats scans only the rows it lacks. */
export function searchMessages(
  query: SearchNeedle,
  limit = 40,
  threadId?: string,
  options: { before?: string; place?: FindPlace; chips?: boolean; skip?: ReadonlySet<string>; ids?: readonly string[] } = {},
): SearchHit[] {
  return searchMessagesOn(db(), query, limit, threadId, options);
}

/** searchMessages on `handle`; cold-thread-worker.ts runs every scan on its own handle, since a gigabyte of chats scans for seconds. */
export function searchMessagesOn(
  handle: DatabaseSync,
  query: SearchNeedle,
  limit = 40,
  threadId?: string,
  options: { before?: string; place?: FindPlace; chips?: boolean; skip?: ReadonlySet<string>; ids?: readonly string[]; dropped?: () => boolean; index?: SearchIndex; forBot?: { phrase?: string; branch?: RecallBranch } } = {},
): SearchHit[] {
  const { before, place, chips = false, skip, ids, dropped, index, forBot } = options;
  const phrase = (typeof query === "string" ? query : query.words).trim().toLowerCase();
  if (!phrase) return [];
  const go = () => {
    if (dropped?.()) throw new Error("search dropped");
    return 1;
  };
  // the ordered scan runs whole inside its first step, so only a function it calls can end it
  if (dropped) handle.function("search_goes_on", go);
  // LIKE handles ASCII case. Use a literal run for the scan and check the full Unicode phrase on the visible row.
  const longest = (runs: string[]) => runs.reduce((best, run) => run.length > best.length ? run : best, "");
  const words = typeof query === "string" ? undefined : phrase.split(/\s+/);
  const needle = words ? longest(words) : phrase;
  const like = (text: string) => `%${text.replace(/([\\%_])/g, "\\$1")}%`;
  // The gate reads the shown fields as JSON without keys, so it can only match a run JSON never escapes.
  // oxlint-disable-next-line no-control-regex -- JSON escapes control characters
  const fragment = longest(needle.split(/[\s"\\\x00-\x1f\x7f]+/));
  // İ lowers to two characters and K lowers to ASCII k.
  const variable = /[ik\u0307]|(?![a-z])\p{Lowercase}/u;
  const literal = (text: string) => longest(text.split(variable));
  const part = literal(fragment);
  const letter = part ? "" : needle.match(variable)?.[0] ?? "";
  // Capitals and titlecase forms that do not round-trip through lower then upper.
  const extra = letter && [..."İǅǈǋǲϴẞᾈᾉᾊᾋᾌᾍᾎᾏᾘᾙᾚᾛᾜᾝᾞᾟᾨᾩᾪᾫᾬᾭᾮᾯᾼῌῼΩKÅ"].find((c) => c.toLowerCase().includes(letter));
  const upper = letter.toUpperCase();
  const pair = extra && upper.length === 1 && !/[ik]/.test(letter);
  const patterns = letter
    ? [like(letter), pair ? `*[${upper}${extra}]*` : like(extra || upper)]
    : [like(literal(needle)), like(part)];
  const match = (field: string, slot = 1) => letter
    ? `(${field} LIKE ?1 OR ${field} ${pair ? "GLOB" : "LIKE"} ?2)`
    : `${field} LIKE ?${slot} ESCAPE '\\'`;
  // A fragment that can match JSON syntax also needs the decoded check, or every row reaches the visible check.
  const decoded = !fragment || /[[\],]/.test(fragment) || "null".includes(fragment)
    ? ` AND (${match("ifnull(json_extract(json, '$.tool.name'), '')")} ` +
      `   OR ${match("ifnull(json_extract(json, '$.tool.summary'), '')")} ` +
      `   OR ${match("ifnull(json_extract(json, '$.tool.detail.input'), '')")} ` +
      `   OR EXISTS (SELECT 1 FROM json_each(messages.json, '$.tool.detail.output') WHERE ${match("value")}) ` +
      // diff lines draw as "+ line", so match them the way they show
      "   OR EXISTS (SELECT 1 FROM json_each(messages.json, '$.tool.detail.diff') " +
      `     WHERE ${match("CASE WHEN substr(value, 1, 1) IN ('+', '-') THEN substr(value, 1, 1) || ' ' || substr(value, 2) ELSE value END")}))`
    : "";
  // SAFETY: This projection selects at and SQLite's rowid.
  const cursor = !threadId || !before ? undefined
    : place ?? handle.prepare("SELECT at, rowid AS row FROM messages WHERE thread_id = ? AND id = ?").get(threadId, before) as { at: number; row: number } | undefined;
  if (before && !cursor) return [];
  const after = cursor ? "(at < ?4 OR (at = ?4 AND rowid < ?5)) AND " : "";
  // `ids` reads just those rows by key: the unary + keeps SQLite off the chat's (thread_id, at) index, which walks every row
  const scope = !threadId ? (dropped ? "(rowid % 1024 OR search_goes_on()) AND " : "")
    : ids ? `+thread_id = ?3 AND rowid IN (SELECT rowid FROM messages WHERE thread_id = ?3 AND id IN (SELECT value FROM json_each(?${cursor ? 6 : 4}))) AND ${after}`
    : `thread_id = ?3 AND ${after}`;
  const order = threadId ? "" : "CASE WHEN kind = 'text' THEN 0 ELSE 1 END, ";
  // Text matches its text. Activity matches the fields a row can draw, then
  // the visible detail only; a default-skin chip draws its name and summary. Engine
  // summaries never match. The raw json check first spares most rows a parse.
  const gate = chips
    ? `(${match("ifnull(json_extract(json, '$.tool.name'), '')")} OR ${match("ifnull(json_extract(json, '$.tool.summary'), '')")})`
    : `${match("json_extract(json, '$.tool.name', '$.tool.summary', '$.tool.detail.input', '$.tool.detail.output', '$.tool.detail.diff')", 2)}${decoded}`;
  // A tag escapes its name, so the visible check reads it after decoding.
  const named = /["<>&]/.test(needle) ? " OR (role = 'user' AND instr(text, '<attached-file') > 0)" : "";
  // Sorts row ids only; the hit loop reads each row once it needs it.
  const matching = (scope: string) => handle.prepare(
    "SELECT rowid AS row, thread_id, at, kind = 'text' AS text FROM messages " +
      `WHERE ${scope}((kind = 'text' AND ((text IS NOT NULL AND (${match("text")}${named}) AND json_extract(json, '$.summarized') IS NOT 1) ` +
      // the card under a question draws its written verdict; only a line with a tag gets one, so other rows' JSON stays unread
      "   OR (role = 'user' AND instr(text, '@') > 0 AND instr(json, '\"council\":') > 0 " +
      `     AND ${match("(json_extract(json, '$.council.verdict.decision') || char(10) || json_extract(json, '$.council.verdict.reason'))")}))) ` +
      `   OR (kind = 'activity' AND ((text IS NOT NULL AND json_extract(json, '$.comm') IS NOT NULL AND ${match("text")}) ` +
      `     OR (${match("json", 2)} AND ${gate})))) ORDER BY ${order}at DESC, rowid DESC`,
  );
  const fetch = handle.prepare(
    "SELECT thread_id, id, at, kind, CASE WHEN kind != 'activity' OR json_extract(json, '$.comm') IS NOT NULL THEN text END AS text, " +
      "CASE WHEN kind = 'activity' THEN json_extract(json, '$.tool') END AS tool_json, json_extract(json, '$.from.name') AS from_name, " +
      `${searchTextFields} FROM messages WHERE rowid = ?`,
  );
  type Row = SearchText & {
    thread_id: string;
    id: string;
    at: number;
    kind: string;
    tool_json: string | null;
    from_name: string | null;
  };
  const hits: SearchHit[] = [];
  const args = [...patterns, ...(threadId ? [threadId] : []), ...(cursor ? [cursor.at, cursor.row] : []), ...(threadId && ids ? [JSON.stringify(ids)] : [])];
  const one = matching("rowid = ?3 AND ");
  const check = (row: number) => go() && one.get(...args, row);
  // SAFETY: matching selects a FoundRow.
  // SQLite ends a text at NUL and stores a lone surrogate as another letter, so only the scan finds what those match
  const rows = index && !threadId && !/\p{Cs}/u.test(needle) && !needle.includes("\0")
    ? index.hits(words ? [needle, ...words] : [needle], (from, to) => matching(`rowid >= ?3 AND rowid < ?4 AND ${scope}`).iterate(...args, from, to) as unknown as Iterator<FoundRow>, check as (row: number) => FoundRow | undefined)
    : matching(scope).iterate(...args);
  const path = forBot && threadId ? recallPathOn(handle, threadId, forBot.branch) : undefined;
  const hidden = path && handle.prepare("SELECT 1 FROM messages WHERE rowid = ? AND (kind <> 'text' OR json_extract(json, '$.takenBack') IS 1 OR json_extract(json, '$.summarized') IS 1)");
  for (const { row: rowid, thread_id } of rows) {
    go();
    if (skip?.has(String(thread_id))) continue;
    if (path && (!path.has(Number(rowid)) || hidden?.get(rowid))) continue;
    // SAFETY: fetch selects the stored row and the fields used for visible text.
    const row = fetch.get(rowid) as Row;
    const haystack = row.kind === "activity" ? activityHaystack(row.tool_json, row.text, chips)
      : textHaystack(row);
    const lower = haystack.toLowerCase();
    const exact = lower.includes(phrase);
    if (!exact && !words?.every((word) => lower.includes(word))) continue;
    if (forBot?.phrase && !lower.includes(forBot.phrase) && !hasNoun(lower, needle)) continue;
    const hit: SearchHit = {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      kind: row.kind,
      ...searchSnippet(haystack, exact ? phrase : needle),
      row: Number(rowid),
    };
    // The snippet marks a word, but matches counts copies of the whole phrase.
    if (!exact) hit.matches = 0;
    if (row.from_name) hit.from = row.from_name;
    hits.push(hit);
    if (hits.length >= limit) break;
  }
  if (!hits.length && !threadId && !forBot && !words && /\s/.test(phrase)) {
    return searchMessagesOn(handle, { words: phrase }, limit, threadId, options);
  }
  return hits;
}

/** A block's rows for the search index, with the words the search above matches in each. */
export function searchBlockRows(handle: DatabaseSync, block: number): BlockRow[] {
  return handle.prepare(
    "SELECT rowid AS row, thread_id AS thread, id, at, kind, CASE WHEN kind = 'text' OR (kind = 'activity' AND json_extract(json, '$.comm') IS NOT NULL) THEN text END AS text, " +
      "CASE WHEN kind = 'activity' THEN json_extract(json, '$.tool') END AS tool_json, " +
      `${searchTextFields}, ` +
      "json_extract(json, '$.parentId') AS parent, json_type(json, '$.parentId') IS NULL AS flat FROM messages WHERE rowid >= ? AND rowid < ? ORDER BY rowid",
  ).all(block * BLOCK_ROWS, (block + 1) * BLOCK_ROWS).map((stored) => {
    // SAFETY: the SELECT list names these columns.
    const row = stored as SearchText & { row: number; thread: string; id: string; at: number; kind: string; tool_json: string | null; parent: string | null; flat: number };
    const words = row.kind === "activity" ? activityHaystack(row.tool_json, row.text, false) : textHaystack(row);
    return { row: row.row, thread: row.thread, id: row.id, at: row.at, text: row.kind === "text", words: words.toLowerCase(), parent: row.parent, flat: row.flat === 1 };
  });
}

/** Vouches for a block of the search index until one of its rows changes; stamp it before the block is read. */
export function stampSearchBlock(block: number, stamp: string): void {
  db().prepare("INSERT OR REPLACE INTO search_blocks VALUES (?, ?)").run(block, stamp);
}

/** search_my_chats' read of one chat: `phrase` and `terms` lowercased, `before` the row it stops short of, `until` the clock time its scan stops at. */
export type RecallBranch = { head?: string | null; roots?: string[]; roomOrder?: boolean };
export type RecallRead = { phrase: string; terms: string[]; limit: number; before?: string; until: number; branch?: RecallBranch };
/** A text row or question card scored by how many `terms` it holds, one more than all of them when it holds the phrase, half a point for a noun it holds only inside a longer word; `replyId` is the bot's answer to an ask. A card and its answers are one hit: `cardId` the card, `messageId` its newest answer, else what the person said next to a card that holds no answer of its own, else the card. */
export type RecallHit = { messageId: string; at: number; score: number; replyId?: string; cardId?: string; linked?: true };

/** `total` counts the rows that matched, shown or not; `open` when rows were left unread, so there can be more. */
export type RecallHits = { hits: RecallHit[]; total: number; open: boolean; through?: number };

type BestRows<Row> = { best: Array<RecallHit & { row: Row; ask: boolean }>; total: number; open: boolean; through?: number };

/** The best of `rows`, which come newest first, by RecallHit's score, and how many matched, a card and its answers as one; `idOf` names a row, or skips one that is hidden. */
export function bestRows<Row>(
  rows: Iterable<readonly [row: Row, at: number, role: string, text: string, ...rest: unknown[]]>,
  { phrase, terms, limit, until }: Omit<RecallRead, "before">,
  idOf: (row: Row) => Pick<RecallHit, "messageId" | "cardId"> | undefined,
): BestRows<Row> {
  const whole = terms.length + 1;
  const noun = loneNoun(terms);
  // 계약은 finds 계약서 as 계약 does; 내 계약 needs the word itself
  const inside = phrase.includes(" ") && terms.length === 1 ? phrase : noun;
  // a lone term must stand as a word: "my cat" is not the cat in "vacation"
  const word = terms.length === 1 ? new RegExp(`(?<![\\p{L}\\p{N}])${terms[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u") : undefined;
  const best: BestRows<Row>["best"] = [];
  const cards = new Set<string>();
  let through: number | undefined;
  let seen = 0;
  let total = 0;
  let open = false;
  for (const [row, at, role, text] of rows) {
    // the newest rows that hold the phrase: nothing older outranks them
    open = best.length === limit && best.at(-1)?.score === whole;
    if (open) break;
    // a chat no page cache holds reads at disk speed, 13 s for 352k rows: the scan stops at its time, every row newer than `through` read
    if (++seen % 512 === 0 && Date.now() > until) {
      through = at;
      open = true;
      break;
    }
    const attached = role === "user" && text.includes("<attached-");
    const lower = (attached ? cleanExcerpt(drawnWords(text)) : text).toLowerCase();
    const typed = lower.includes(phrase);
    let score = noun && !hasNoun(lower, noun) ? Number(lower.includes(inside!)) / 2 : typed ? whole : noun ? 1 : word ? Number(word.test(lower)) : terms.filter((term) => lower.includes(term)).length;
    if (!score) continue;
    if (attached && !cleanExcerpt(text)) score /= 2;
    const found = idOf(row);
    if (!found) continue;
    if (!found.cardId || !cards.has(found.cardId)) total++;
    if (found.cardId) cards.add(found.cardId);
    const same = found.cardId ? best.findIndex((hit) => hit.cardId === found.cardId) : -1;
    if (same >= 0 ? score <= best[same]!.score : best.length === limit && score <= best.at(-1)!.score) continue;
    if (same >= 0) best.splice(same, 1);
    const index = best.findIndex((hit) => hit.score < score);
    best.splice(index < 0 ? best.length : index, 0, { ...found, at, score, row, ask: role === "user" });
    best.length = Math.min(best.length, limit);
  }
  return { best, total, open, through };
}

/** One chat's best text rows and question cards for search_my_chats, newest first among equals, reading each row's text once: a scan per word took a 352k-row chat past 18 s. `through` is the stamp of the first row left unread when `until` came first. */
export function recallHitsOn(handle: DatabaseSync, threadId: string, { before, ...search }: RecallRead): RecallHits {
  const path = recallPathOn(handle, threadId, search.branch);
  const cursor = before === undefined ? undefined : rowCursor(threadId, before, handle);
  // the last column is the card a person's row answers; GLOB skips to each "C", so JSON is read only where a card is named
  const rows = handle.prepare(
    "SELECT rowid, at, role, ifnull(text, json_extract(json, '$.card.subtitle')), " +
      "CASE WHEN role = 'user' AND json GLOB '*Card\":\"*' THEN json_extract(json, '$.answersCard') END FROM messages " +
      "WHERE thread_id = ? AND ((kind = 'text' AND text IS NOT NULL) OR (kind = 'options' AND json_extract(json, '$.card.askUser') = 1 AND json_extract(json, '$.card.subtitle') IS NOT NULL))" +
      " ORDER BY at DESC, rowid DESC",
  );
  // arrays, not objects: a long chat is hundreds of thousands of rows
  rows.setReturnArrays(true);
  const read = handle.prepare(
    "SELECT id, json_extract(json, '$.summarized') IS 1 OR json_extract(json, '$.takenBack') IS 1 AS hidden, json_extract(json, '$.from') IS NOT NULL AS sent, CASE WHEN kind = 'options' THEN id ELSE json_extract(json, '$.answersCard') END AS cardId, " +
      "json_extract(json, '$.card.answered') IS NOT NULL OR json_extract(json, '$.card.dismissed') IS 1 AS closed, json_extract(json, '$.card.answeredBy') AS answeredBy, " +
      "json_extract(json, '$.replySource') AS replySource, json_extract(json, '$.replyTurnId') AS turnId FROM messages WHERE rowid = ?",
  );
  // SAFETY: These are the names and types of the SELECT list above.
  const rowAt = (row: number) => read.get(row) as { id: string; hidden: number; sent: number; cardId: string | null; closed: number; answeredBy: string | null; replySource?: string; turnId: string | null };
  // SAFETY: This SELECT list is rowid, at, role, a non-null text and the card column, read as arrays.
  const found = rows.iterate(threadId) as unknown as Iterable<[number, number, string, string, string | null]>;
  // newest first, so a card's newest answer is read before the card
  const answers = new Map<string, number>();
  const linked = new Set<string>();
  function* withAnswers() {
    for (const each of found) {
      const [row, , , , answersCard] = each;
      if (answersCard) linked.add(answersCard);
      if (answersCard && !answers.has(answersCard) && path.has(row, cursor)) {
        const { sent, hidden } = rowAt(row);
        if (!sent && !hidden) answers.set(answersCard, row);
      }
      yield each;
    }
  }
  const { best, total, open, through } = bestRows(withAnswers(), search, (row) => {
    if (!path.has(row, cursor)) return;
    const { id, hidden, cardId } = rowAt(row);
    if (hidden) return;
    return { messageId: id, ...(cardId && (cardId === id || path.holds(cardId)) ? { cardId } : {}) };
  });
  // a reply typed in the chat names no card: what the person said next stands in, unless the card holds its own answer
  const next = handle.prepare("SELECT rowid AS row, json_extract(json, '$.answersCard') AS cardId FROM messages WHERE thread_id = ? AND role = 'user' AND kind = 'text' AND rowid > ? AND rowid <= ? " +
    "AND json_extract(json, '$.from') IS NULL AND json_extract(json, '$.summarized') IS NOT 1 AND json_extract(json, '$.takenBack') IS NOT 1 ORDER BY rowid LIMIT 1");
  const byId = handle.prepare("SELECT rowid AS row FROM messages WHERE thread_id = ? AND id = ? AND json_extract(json, '$.takenBack') IS NOT 1 AND json_extract(json, '$.summarized') IS NOT 1");
  const hits = best.map(({ row, ask, ...hit }) => {
    let newest = hit.cardId ? answers.get(hit.cardId) : undefined;
    if (newest === undefined && hit.cardId === hit.messageId) {
      const card = rowAt(row);
      const by = card.answeredBy && byId.get(threadId, card.answeredBy);
      if (by && path.has(Number(by.row), cursor)) newest = Number(by.row);
      else if (card.answeredBy || !card.closed) {
        const said = path.next(next, row, cursor);
        if (said && !said.cardId) newest = Number(said.row);
      }
    }
    if (newest !== undefined) [hit.messageId, row, ask] = [rowAt(newest).id, newest, true];
    const note = ask ? undefined : rowAt(row);
    const replyId = !note || (note.turnId && isWorkingNote(note)) ? replyIdOn(handle, threadId, row, path, cursor, note) : undefined;
    if (hit.cardId === hit.messageId && linked.has(hit.cardId)) hit.linked = true;
    return replyId ? { ...hit, replyId } : hit;
  });
  return through === undefined ? { hits, total, open } : { hits, total, open, through };
}

/** The bot's answer to the ask at `row`: its next turn past any tool rows, unless someone spoke first. Read by rowid, so a reply a page of tool rows away is found in a chat no store holds. For the working `note` at `row` it is the answer of its own turn. */
export function replyIdOn(handle: DatabaseSync, threadId: string, row: number, path = recallPathOn(handle, threadId), before?: number, note?: { turnId: string | null }): string | undefined {
  const next = handle.prepare(
    "SELECT rowid AS row, id, role, kind, text, ifnull(json_extract(json, '$.replySource'), '') AS replySource, json_extract(json, '$.replyTurnId') AS turnId FROM messages WHERE thread_id = ? AND rowid > ? AND rowid <= ? AND json_extract(json, '$.takenBack') IS NOT 1 AND (role = 'user' OR (role = 'bot' AND kind = 'text' AND trim(ifnull(text, '')) != '' " +
      "AND json_extract(json, '$.summarized') IS NOT 1)) ORDER BY rowid LIMIT 1",
  );
  // SAFETY: These are the names and types of the SELECT list above.
  const after = (at: number) => path.next(next, at, before) as { row: number; id: string; role: string; kind: string; text: string; replySource: string; turnId: string | null } | undefined;
  const turn: Array<NonNullable<ReturnType<typeof after>>> = [];
  // another bot's lines can stand between a turn's notes and its answer
  for (let said = after(row); said?.role === "bot"; said = !turn.length || isWorkingNote(turn.at(-1)!) ? after(said.row) : undefined) if (said.turnId === (note ?? turn[0] ?? said).turnId) turn.push(said);
  return (note ? turn.find(isNewReply) : answerRows(turn)[0])?.id;
}

/** Test/shutdown hook — closes the handle so a wiped DATA_DIR starts clean. */
export function closeMessageDb(): void {
  for (const open of moves) Atomics.wait(open, 0, 1, 5_000);
  try {
    handle?.close();
  } catch {}
  handle = null;
  handlePath = null;
}
