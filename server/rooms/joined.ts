// joined.db: team rooms this PC joined on someone else's PC. Never groups, so
// no bot, routine or continuation here sees host content, except this PC's own
// bot in the room, and only when this PC's person asks it. The guest key lives
// only in this file and is dropped once the room ends.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { offersChoice } from "../../shared/chat-options.ts";
import type { RoomCouncil } from "../../shared/council.ts";
import type { RoomModel } from "../../shared/room-model.ts";
import { postedFiles, type PostedFile } from "../../shared/room-media.ts";
import { mentionPositions, moveMentionPicks, placedMentions } from "../../shared/mention-picks.ts";
import { EVERYONE_MENTION, HOST_LABELS, type RoomRule } from "../../shared/room-routing.ts";
import { isVisitor, type RoomJoin, type VisitorMark, type VisitorsHere } from "../../shared/visitors.ts";
import { DATA_DIR } from "../config.ts";
import { deleteGroupLessons, keepLessonsOf, openLessons } from "../group-lessons.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import type { OwnerAnswer, OwnerAsk } from "../owner-search.ts";
import { questionText } from "./alerts.ts";
import { committedRoomText } from "./db.ts";
import { failedStops } from "./failed-stops.ts";
import { dropOlderMedia, olderMedia, replaceOlderMedia } from "./older-media.ts";
import { isOwnerRoomCode } from "./seat-key.ts";
import { createTranslationTables, translationStore } from "./translation-store.ts";
import { readable, sqlMember, sqlVisitor, VISITOR_STAND_IN } from "./visitor-lines.ts";

export interface JoinedEntry {
  seq: number;
  id: string;
  at: number;
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  seat?: string;
  text: string;
  standIn?: true;
  replyToId?: string;
  turnRootId?: string;
  /** Every request a host bot's line answers; an older host sends none. */
  requestIds?: string[];
  responderIds?: string[];
  files?: JoinedFile[];
  /** From a host that shows an unshared file by name; an older host sends none. */
  typed?: string;
  /** An ask's line that ended it without an answer; an older host sends none. */
  askEnd?: "failed" | "cancelled";
  /** Beside askEnd: who stopped it, or why it failed. */
  askWhy?: string;
  /** A bot's line that traces back to a webhook: a bot it wakes shares no linked files. */
  unshared?: boolean;
  /** `by` as the door sends it: "host", "person:<id>" or "bot:<id>". */
  reactions?: JoinedMark[];
  /** The room's copies of files the line links, by the href as written; an older host sends none. */
  links?: Record<string, JoinedFile>;
  /** What several bots answered to this line; an older host sends none. */
  card?: RoomCouncil;
}

export interface JoinedMark {
  emoji: string;
  by: string;
}

export interface JoinedFile {
  id: string;
  name: string;
  type: string;
  bytes: number;
  sha256: string;
  deleted?: boolean;
}

export interface JoinedState {
  version: number;
  picture?: string;
  notice?: { entryId: string; by: string; at: number; text?: string };
  roomName: string;
  instructions: string;
  answers?: RoomRule;
  host: string;
  me: { id: string; name: string; host?: true; pinned?: boolean; guestLinks?: true };
  removed?: Array<{ id: string; name: string }>;
  hostSeats?: string[];
  joins?: RoomJoin[];
  botSyncIds?: Record<string, string>;
  /** What teammates taught the host's bots, waiting for their owner, only on the owner's own PCs. */
  lessons?: OwnerAsk[];
  /** Settings photo versions; absent from an older host. */
  hostPhoto?: string;
  /** `works`: some bot of the host's works for them; absent from an older host. */
  people: Array<{ id: string; name: string; works?: boolean; guestLinks?: true; photo?: string }>;
  /** People the older per-person switch is on for; absent from a host that can't share a bot with everyone. */
  workers?: string[];
  /** `model`: each bot's engine and model name; absent from an older host or PC. `shared`: its owner's Share with everyone, absent until used. */
  bots: Array<{ id: string; name: string; color: string; mascotStyle?: string; photo?: string; model?: RoomModel; shared?: boolean }>;
  /** While people outside the team can read along; absent from an older host. */
  visitors?: VisitorsHere;
  /** Only from a host that takes teammates' bots. */
  teamBots?: Array<{ id: string; name: string; color: string; owner: string; portrait?: string; mascotStyle?: string; model?: RoomModel; shared?: boolean }>;
}

/** One of this PC's bots in a joined room: the host's id for it, and its hidden room task. */
export interface MyRoomBot {
  id: string;
  botId: string;
  threadId: string | null;
  seenSeq: number;
}

/** `removed` and `left` rooms are read-only. */
type JoinedStatus = "joined" | "removed" | "left";

export interface JoinedRoom {
  roomId: string;
  relayHost: string;
  me: JoinedState["me"];
  status: JoinedStatus;
  state: JoinedState | null;
  joinedAt: number;
}

type RoomRow = {
  room_id: string; relay_host: string; person_id: string; person_name: string; status: JoinedStatus; state: string | null; joined_at: number;
  code: string | null; own: string;
};

const DB_FILE = () => join(DATA_DIR, "joined.db");
const withdrawals = failedStops(DB_FILE);
export { DB_FILE as joinedDbFile };

const guestStandIn = (entry: JoinedEntry) => entry.text === VISITOR_STAND_IN && entry.author.name === "Guest" && isVisitor(entry.author);
const standInVersion = () => process.env.OMB_APP_VERSION || "dev";

let handle: DatabaseSync | null = null;
let handlePath: string | null = null;

const hasJoinedDb = () => handle !== null || statSync(DB_FILE(), { throwIfNoEntry: false }) !== undefined;

function open(): DatabaseSync {
  const file = DB_FILE();
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  // stands in for the file's own table until the first tap makes it: SQLite looks in the file first
  db.exec("ATTACH ':memory:' AS unmade; CREATE TABLE unmade.my_bot_shares (room_id TEXT, id TEXT, shared INTEGER)");
  const upgrade = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'people_works'").get();
  const unmarked = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'left_rooms'").get();
  const receipts = db.prepare("SELECT name FROM pragma_table_info('joined_receipts')").all();
  const indexFiles = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entry_files'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS joined (
      room_id TEXT PRIMARY KEY,
      relay_host TEXT NOT NULL,
      person_id TEXT NOT NULL,
      person_name TEXT NOT NULL,
      key TEXT,
      status TEXT NOT NULL,
      state TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      cursor INTEGER NOT NULL DEFAULT 0,
      joined_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS entries (
      room_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (room_id, seq)
    );
    CREATE TABLE IF NOT EXISTS joined_codes (
      room_id TEXT PRIMARY KEY,
      code TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS room_reads (
      room_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sent_names (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deleted_counts (
      room_id TEXT PRIMARY KEY,
      count INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS entries_id ON entries(room_id, json_extract(body, '$.id'));
    CREATE TABLE IF NOT EXISTS unread_counts (
      room_id TEXT PRIMARY KEY, through_seq INTEGER NOT NULL, own_kind TEXT NOT NULL, own_id TEXT NOT NULL, unread INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS entries_count AFTER INSERT ON entries
    BEGIN
      UPDATE unread_counts SET unread = unread + 1
      WHERE room_id = NEW.room_id AND through_seq < NEW.seq
        AND NOT (json_extract(NEW.body, '$.author.kind') = own_kind AND json_extract(NEW.body, '$.author.id') = own_id);
    END;
    CREATE TRIGGER IF NOT EXISTS entries_recount AFTER UPDATE OF body ON entries
    WHEN json_extract(NEW.body, '$.author') IS NOT json_extract(OLD.body, '$.author')
    BEGIN DELETE FROM unread_counts WHERE room_id = OLD.room_id; END;
    CREATE TRIGGER IF NOT EXISTS entries_uncount AFTER DELETE ON entries
    BEGIN DELETE FROM unread_counts WHERE room_id = OLD.room_id; END;
    CREATE TABLE IF NOT EXISTS reactions (
      room_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      marks TEXT NOT NULL,
      PRIMARY KEY (room_id, entry_id)
    );
    CREATE TABLE IF NOT EXISTS my_room_bots (
      room_id TEXT NOT NULL,
      id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      thread_id TEXT,
      seen_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (room_id, id)
    );
    CREATE TABLE IF NOT EXISTS joined_outbox (
      room_id TEXT NOT NULL, send_id TEXT NOT NULL, body TEXT, at INTEGER NOT NULL, failed INTEGER NOT NULL DEFAULT 0, edited INTEGER NOT NULL DEFAULT 0, picks TEXT,
      PRIMARY KEY (room_id, send_id)
    );
    CREATE TABLE IF NOT EXISTS joined_uploads (
      room_id TEXT NOT NULL, id TEXT NOT NULL, upload_id TEXT NOT NULL, file TEXT NOT NULL, hosted TEXT,
      PRIMARY KEY (room_id, id), UNIQUE (room_id, upload_id)
    );
    CREATE TABLE IF NOT EXISTS bot_answers (
      room_id TEXT NOT NULL,
      id TEXT NOT NULL,
      send_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      FOREIGN KEY (room_id, id) REFERENCES my_room_bots(room_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS answers_by_room ON bot_answers(room_id);
    CREATE TABLE IF NOT EXISTS room_task_threads (thread_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS pictures (
      room_id TEXT NOT NULL,
      id TEXT NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (room_id, id)
    );
    CREATE TABLE IF NOT EXISTS people_works (
      room_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      works INTEGER NOT NULL,
      PRIMARY KEY (room_id, person_id)
    );
    -- rooms the user left by hand; kept after Remove, so sync never seats this PC there again
    CREATE TABLE IF NOT EXISTS left_rooms (room_id TEXT PRIMARY KEY);
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('joined_outbox') WHERE name = 'picks'").get()) db.exec("ALTER TABLE joined_outbox ADD COLUMN picks TEXT");
  createTranslationTables(db, "joined", "room_id");
  if (!hasTable(db, "stand_ins")) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE stand_ins (
        room_id TEXT NOT NULL, seq INTEGER NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY (room_id, seq),
        FOREIGN KEY (room_id, seq) REFERENCES entries(room_id, seq) ON DELETE CASCADE
      );
    `);
    // Before the flag, only a hidden guest had this name and text together.
    const old = db.prepare("SELECT room_id, seq, body FROM entries WHERE instr(body, ?)");
    const mark = db.prepare("INSERT INTO stand_ins VALUES (?, ?, '')");
    for (const row of old.iterate(VISITOR_STAND_IN) as Iterable<{ room_id: string; seq: number; body: string }>) {
      if (guestStandIn(JSON.parse(row.body))) mark.run(row.room_id, row.seq);
    }
    db.exec("COMMIT");
  }
  // Index only references. The entry remains authoritative for deleted files.
  // Install and backfill together so an interrupted upgrade cannot hide pictures.
  if (indexFiles) db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS entry_files (
      room_id TEXT NOT NULL, file_id TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY (room_id, file_id, seq)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO entry_files
      SELECT room_id, json_extract(file.value, '$.id'), seq FROM entries, json_each(body, '$.files') AS file;
    CREATE TRIGGER IF NOT EXISTS entries_files_insert AFTER INSERT ON entries
    BEGIN
      INSERT OR IGNORE INTO entry_files
        SELECT NEW.room_id, json_extract(value, '$.id'), NEW.seq FROM json_each(NEW.body, '$.files');
    END;
    CREATE TRIGGER IF NOT EXISTS entries_files_delete AFTER DELETE ON entries
    BEGIN
      DELETE FROM entry_files WHERE room_id = OLD.room_id AND seq = OLD.seq
        AND file_id IN (SELECT json_extract(value, '$.id') FROM json_each(OLD.body, '$.files'));
    END;
    COMMIT;
  `);
  const nameLines = (fresh: string) => {
    db.exec(fresh);
    // Lines and waiting answers from before receipts named their line keep counting as this PC's.
    const add = db.prepare("INSERT OR IGNORE INTO joined_receipts (room_id, receipt, seq, line) VALUES (?, ?, ?, ?)");
    const held = db.prepare(`SELECT room_id, person_id, seq, body FROM entries JOIN joined USING(room_id)
      WHERE person_id IN (json_extract(body, '$.author.id'), json_extract(body, '$.author.owner'), json_extract(body, '$.seat'))`);
    for (const row of held.all() as Array<{ room_id: string; person_id: string; seq: number; body: string }>) {
      const entry = JSON.parse(row.body) as JoinedEntry;
      if (writerOf(entry) === row.person_id) add.run(row.room_id, `held:${row.seq}`, row.seq, linesOf(entry)[0]!);
    }
    for (const row of db.prepare("SELECT room_id, body FROM bot_answers").all() as Array<{ room_id: string; body: string }>) {
      add.run(row.room_id, `line:${receiptOf(row.body)}`, null, botLineKey(JSON.parse(row.body)));
    }
    db.exec("COMMIT");
  };
  if (!receipts.some((column) => column.name === "line")) {
    const columns = "(room_id TEXT NOT NULL, receipt TEXT NOT NULL, seq INTEGER, line TEXT, PRIMARY KEY (room_id, receipt))";
    const old = (into: string) => (receipts.length ? `INSERT INTO ${into} (room_id, receipt, seq) SELECT room_id, receipt, seq FROM main.joined_receipts;` : "");
    try {
      nameLines(`
        BEGIN IMMEDIATE;
        CREATE TABLE line_receipts ${columns};
        ${old("line_receipts")}
        DROP TABLE IF EXISTS joined_receipts;
        ALTER TABLE line_receipts RENAME TO joined_receipts;
        CREATE INDEX receipts_by_line ON joined_receipts(room_id, line);
      `);
    } catch (error) {
      // No room left on the drive, or another process writes to the file: this run keeps them in memory, under the same name, and the next open tries again.
      console.warn("joined db: could not rebuild the receipts; will retry on next open", error);
      if (db.isTransaction) db.exec("ROLLBACK");
      nameLines(`
        PRAGMA temp_store = MEMORY;
        BEGIN;
        CREATE TEMP TABLE joined_receipts ${columns};
        ${old("temp.joined_receipts")}
        CREATE INDEX temp.receipts_by_line ON joined_receipts(room_id, line);
      `);
    }
  }
  if (unmarked) db.exec("INSERT OR IGNORE INTO left_rooms (room_id) SELECT room_id FROM joined WHERE status = 'left'");
  // Everyone already in a joined room keeps full power with this PC's bots; anyone seen later starts off.
  if (upgrade) {
    db.exec(`
      INSERT OR IGNORE INTO people_works (room_id, person_id, works)
      SELECT room_id, 'host', 1 FROM joined WHERE state IS NOT NULL
      UNION ALL
      SELECT j.room_id, json_extract(p.value, '$.id'), 1 FROM joined j, json_each(j.state, '$.people') p
      WHERE j.state IS NOT NULL AND json_extract(p.value, '$.id') != j.person_id
    `);
  }
  return db;
}

function db(): DatabaseSync {
  if (handle && handlePath === DB_FILE() && existsSync(DB_FILE())) return handle;
  try {
    handle?.close();
  } catch {}
  handle = open();
  handlePath = DB_FILE();
  return handle;
}

export function closeJoinedDb(): void {
  try {
    handle?.close();
  } catch {}
  handle = null;
  handlePath = null;
}

function transaction<T>(work: (database: DatabaseSync) => T): T {
  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

/** `own`: this PC's bots in the room, each with its owner's Share with everyone; null until used. */
const COLUMNS = `room_id, relay_host, person_id, person_name, status, state, joined_at,
  (SELECT code FROM joined_codes AS codes WHERE codes.room_id = joined.room_id) AS code,
  (SELECT json_group_object(bots.id, (SELECT shared FROM my_bot_shares AS shares WHERE shares.room_id = bots.room_id AND shares.id = bots.id))
    FROM my_room_bots AS bots WHERE bots.room_id = joined.room_id) AS own`;

const rowToRoom = (row: RoomRow): JoinedRoom => {
  const state = row.state ? ({ bots: [], ...JSON.parse(row.state) } as JoinedState) : null;
  if (state && !isOwnerRoomCode(row.code)) {
    // somebody else's word about this PC's own bots never counts, not even before addBot has saved the new one
    const own = new Map(Object.entries(JSON.parse(row.own) as Record<string, number | null>).map(([id, shared]) => [id, shared === null ? undefined : shared === 1]));
    for (const bot of [...state.bots, ...(state.teamBots ?? [])]) {
      if (own.has(bot.id) || ("owner" in bot && bot.owner === row.person_id)) bot.shared = own.get(bot.id);
    }
  }
  return {
    roomId: row.room_id, relayHost: row.relay_host,
    me: { id: row.person_id, name: row.person_name, ...(state?.me.host ? { host: true } : {}) },
    status: row.status, state, joinedAt: row.joined_at,
  };
};

/** A fresh join replaces any earlier copy of the room. */
export function saveJoined(roomId: string, relayHost: string, me: { id: string; name: string }, key: string, code?: string): JoinedRoom {
  const joinedAt = Date.now();
  transaction((database) => {
    dropEntries(database, roomId);
    dropGap(database, roomId);
    database.prepare("DELETE FROM room_reads WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM sent_names WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM deleted_counts WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM translations WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM reactions WHERE room_id = ?").run(roomId);
    dropLinks(database, roomId);
    dropVisitorMarks(database, roomId);
    dropCouncils(database, roomId);
    database.prepare("DELETE FROM left_rooms WHERE room_id = ?").run(roomId);
    // The host keeps a returning person's bots, so this PC keeps its record of them.
    const before = database.prepare("SELECT person_id FROM joined WHERE room_id = ?").get(roomId) as { person_id: string } | undefined;
    if (before?.person_id !== me.id) {
      deleteGroupLessons(roomId);
      database.prepare("DELETE FROM joined_outbox WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM joined_uploads WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM joined_receipts WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM my_room_bots WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM people_works WHERE room_id = ?").run(roomId);
    }
    database.prepare(`
      INSERT OR REPLACE INTO joined (room_id, relay_host, person_id, person_name, key, status, state, version, cursor, joined_at)
      VALUES (?, ?, ?, ?, ?, 'joined', NULL, 0, 0, ?)
    `).run(roomId, relayHost, me.id, me.name, key, joinedAt);
    if (code) database.prepare("INSERT OR REPLACE INTO joined_codes (room_id, code) VALUES (?, ?)").run(roomId, code);
  });
  withdrawals.forget(db(), roomId);
  return { roomId, relayHost, me, status: "joined", state: null, joinedAt };
}

export function joinedRooms(): JoinedRoom[] {
  if (!hasJoinedDb()) return [];
  return (db().prepare(`SELECT ${COLUMNS} FROM joined ORDER BY joined_at, rowid`).all() as RoomRow[]).map(rowToRoom);
}

export function joinedRoom(roomId: string): JoinedRoom | null {
  const row = db().prepare(`SELECT ${COLUMNS} FROM joined WHERE room_id = ?`).get(roomId) as RoomRow | undefined;
  return row ? rowToRoom(row) : null;
}

export function joinedSentName(roomId: string): string | null {
  return (db().prepare("SELECT name FROM sent_names WHERE room_id = ?").get(roomId) as { name: string } | undefined)?.name ?? null;
}

export function setJoinedSentName(roomId: string, name: string): void {
  db().prepare("INSERT OR REPLACE INTO sent_names (room_id, name) VALUES (?, ?)").run(roomId, name);
}

/** How many of the host's file deletions this PC has applied, so a reconnect asks only for newer ones. */
export function joinedDeletedCount(roomId: string): number {
  return (db().prepare("SELECT count FROM deleted_counts WHERE room_id = ?").get(roomId) as { count: number } | undefined)?.count ?? 0;
}

export function setJoinedDeletedCount(roomId: string, count: number): void {
  db().prepare("INSERT OR REPLACE INTO deleted_counts (room_id, count) VALUES (?, ?)").run(roomId, count);
}

/** The host's PC answered this room and key under another relay name, so every later call and a rejoin go there. */
export function moveJoined(roomId: string, key: string, relayHost: string): void {
  transaction((database) => {
    const moved = database.prepare("UPDATE joined SET relay_host = ? WHERE room_id = ? AND key = ? AND status = 'joined'").run(relayHost, roomId, key).changes > 0;
    const code = moved ? joinedCode(roomId) : null;
    if (code) saveJoinedCode(roomId, code.replace(/^wkr1:[^:]+/, () => `wkr1:${relayHost}`));
  });
}

/** Only the guest client reads this. */
export function joinedKey(roomId: string): { relayHost: string; key: string } | null {
  const row = db().prepare("SELECT relay_host, key FROM joined WHERE room_id = ? AND status = 'joined' AND key IS NOT NULL").get(roomId) as
    | { relay_host: string; key: string }
    | undefined;
  return row ? { relayHost: row.relay_host, key: row.key } : null;
}

const receiptOf = (body: string) => createHash("sha256").update(body).digest("base64url");

const writerOf = (entry: JoinedEntry) => (entry.author.kind === "bot" ? entry.author.owner : entry.seat ?? entry.author.id);

const lineKey = (writer: string, text: string, replyToId: string | undefined, files: readonly string[] | number, starterLimited = false, typed?: string) =>
  receiptOf(JSON.stringify([writer, text, replyToId ?? null, files, starterLimited, ...(typed === undefined ? [] : [typed])]));

/** What a person's line says, as this PC sends it and an honest host stores it. */
export const personLineKey = (text: string, replyToId?: string, fileIds: readonly string[] = []) => lineKey("", text, replyToId, fileIds);

/** The same for a bot's post, which the host masks. It also names an uploaded picture, so only the count of files is known here. */
export const botLineKey = (post: { botId: string; text: string; replyToId?: string; starterLimited?: boolean; typed?: string }, files = 0) =>
  lineKey(post.botId, committedRoomText("bot", post.text), post.replyToId, files, post.starterLimited, post.typed === undefined ? undefined : committedRoomText("bot", post.typed));

/** The sends a held line can come from: a bot's with or without the starter's right, a bare choice the host put behind its list. */
function linesOf({ author, text, replyToId, files, typed }: JoinedEntry): string[] {
  if (author.kind === "bot") return [false, true].map((starterLimited) => lineKey(author.id, text, replyToId, files?.length ?? 0, starterLimited, typed));
  const fileIds = files?.map((file) => file.id);
  return [personLineKey(text, replyToId, fileIds), ...(typed === "" && replyToId ? [personLineKey(text, undefined, fileIds)] : [])];
}

/** Kept before the post leaves: the stream can bring the line ahead of the reply, and the reply can get lost. */
export function keepSentLine(roomId: string, body: string, line: string): boolean {
  const receipt = `line:${receiptOf(body)}`;
  const added = db().prepare("INSERT OR IGNORE INTO joined_receipts (room_id, receipt, line) VALUES (?, ?, ?)").run(roomId, receipt, line);
  // An unposted file may have expired on the host and come back under a new id.
  if (!added.changes) db().prepare("UPDATE joined_receipts SET line = ? WHERE room_id = ? AND receipt = ? AND seq IS NULL").run(line, roomId, receipt);
  return Boolean(added.changes);
}

export function unsentLine(roomId: string, body: string): void {
  db().prepare("DELETE FROM joined_receipts WHERE room_id = ? AND receipt = ? AND seq IS NULL").run(roomId, `line:${receiptOf(body)}`);
}

export function retiredJoinedPost(roomId: string, sendId: string): boolean {
  return Boolean(db().prepare("SELECT 1 FROM joined_outbox WHERE room_id = ? AND send_id = ? AND body IS NULL").get(roomId, sendId));
}

export function canChangePost(roomId: string, sendId: string): boolean {
  const row = db().prepare("SELECT body FROM joined_outbox WHERE room_id = ? AND send_id = ? AND body IS NOT NULL AND NOT failed").get(roomId, sendId);
  return Boolean(row && !db().prepare("SELECT 1 FROM joined_receipts WHERE room_id = ? AND receipt = ?").get(roomId, `line:${receiptOf(String(row.body))}`));
}

/** Which send of this PC a line under its person's or one of its bots' names is; null when this PC never sent it. */
export function sentLine(roomId: string, entry: JoinedEntry): string | null {
  if (entry.turnRootId || (entry.typed && entry.author.kind !== "bot") || writerOf(entry) !== joinedRoom(roomId)?.me.id) return null;
  const sent = db().prepare("SELECT 1 FROM joined_receipts WHERE room_id = ? AND line = ? AND seq = ?");
  const lines = linesOf(entry);
  const line = lines.find((key) => sent.get(roomId, key, entry.seq));
  if (!line) return null;
  if (entry.author.kind === "bot" || line === lines[0]) return line;
  const quote = joinedEntry(roomId, entry.replyToId!);
  return quote?.author.kind === "bot" && offersChoice(quote.text, entry.text) && (writerOf(quote) !== writerOf(entry) || sentLine(roomId, quote)) ? line : null;
}

/** Whether one of this PC's bots posted the line for someone who may make it work. */
export const sentForStarter = (roomId: string, entry: JoinedEntry) => sentLine(roomId, entry) === linesOf(entry)[0];

/** A page can lose the reply even though this PC already has the accepted line. */
export function joinedReceipt(roomId: string, body: string): JoinedEntry | null {
  const row = db().prepare("SELECT body FROM joined_receipts JOIN entries USING(room_id, seq) WHERE room_id = ? AND receipt = ?")
    .get(roomId, receiptOf(body)) as { body: string } | undefined;
  return row ? read(row.body) : null;
}

export interface JoinedPost {
  sendId: string;
  text: string;
  replyToId?: string;
  fileIds?: string[];
  mentionIds?: string[];
  mentionAt?: number[];
  responderIds?: string[];
  questionId?: string;
}

export function joinedUploadBytes(roomId: string): number {
  const row = db().prepare("SELECT COALESCE(SUM(json_extract(file, '$.bytes')), 0) AS bytes FROM joined_uploads WHERE room_id = ?").get(roomId);
  return Number(row!.bytes);
}

export function saveJoinedUpload(roomId: string, uploadId: string, file: JoinedFile): JoinedFile {
  const inserted = db().prepare("INSERT OR IGNORE INTO joined_uploads (room_id, id, upload_id, file) VALUES (?, ?, ?, ?)").run(roomId, file.id, uploadId, JSON.stringify(file));
  if (inserted.changes) return file;
  return JSON.parse(String(db().prepare("SELECT file FROM joined_uploads WHERE room_id = ? AND upload_id = ?").get(roomId, uploadId)!.file));
}

export function joinedUpload(roomId: string, id: string): { file: JoinedFile; hosted: string | null } | undefined {
  const row = db().prepare("SELECT file, hosted FROM joined_uploads WHERE room_id = ? AND id = ?").get(roomId, id) as { file: string; hosted: string | null } | undefined;
  return row && { file: JSON.parse(row.file), hosted: row.hosted };
}

export function noteHostedUpload(roomId: string, id: string, hosted: string | null): void {
  db().prepare("UPDATE joined_uploads SET hosted = ? WHERE room_id = ? AND id = ?").run(hosted, roomId, id);
}

function waitingPicks(roomId: string, post: JoinedPost) {
  if (!post.mentionIds?.length) return;
  const state = joinedRoom(roomId)?.state;
  if (!state) return;
  const host = [state.host, ...HOST_LABELS].map((name) => ({ id: "host", name }));
  const members = [...host, ...state.people, ...state.bots, ...state.teamBots ?? [], EVERYONE_MENTION];
  const picks = placedMentions(post.text, post.mentionIds, post.mentionAt);
  return moveMentionPicks(picks, post.text, post.text, members);
}

/** An edit or takeback keeps its id so a phone that lost the reply cannot put the old words back. */
export function keepJoinedPost(roomId: string, post: JoinedPost): boolean {
  const picks = waitingPicks(roomId, post);
  return Boolean(db().prepare("INSERT OR IGNORE INTO joined_outbox (room_id, send_id, body, at, picks) VALUES (?, ?, ?, ?, ?)")
    .run(roomId, post.sendId, JSON.stringify(post), Date.now(), picks ? JSON.stringify(picks) : null).changes);
}

export function nextJoinedPost(roomId: string): JoinedPost | undefined {
  const row = db().prepare("SELECT body FROM joined_outbox WHERE room_id = ? AND body IS NOT NULL AND NOT failed ORDER BY rowid LIMIT 1")
    .get(roomId) as { body: string } | undefined;
  return row && JSON.parse(row.body);
}

export function* pendingBoxPosts(roomId: string): Generator<JoinedPost> {
  const posts = db().prepare("SELECT send_id FROM joined_outbox WHERE room_id = ? AND body IS NOT NULL AND NOT failed ORDER BY rowid").all(roomId);
  const current = db().prepare("SELECT body FROM joined_outbox WHERE room_id = ? AND send_id = ? AND body IS NOT NULL AND NOT failed");
  for (const post of posts) {
    const row = current.get(roomId, post.send_id!);
    if (row) yield JSON.parse(String(row.body));
  }
}

const boxes = () => makeTable(db(), "joined_boxes", "room_id TEXT PRIMARY KEY, seat TEXT, pk TEXT, seen INTEGER DEFAULT 0");

export function joinedBox(roomId: string) {
  return boxes().prepare("SELECT pk, seen FROM joined_boxes JOIN joined USING(room_id) WHERE room_id = ? AND seat = person_id AND status = 'joined'")
    .get(roomId) as { pk: string; seen: number } | undefined;
}

export function pinJoinedBox(roomId: string, pk: string) {
  boxes().prepare(`INSERT INTO joined_boxes (room_id, seat, pk) SELECT room_id, person_id, ? FROM joined WHERE room_id = ? AND status = 'joined'
    ON CONFLICT(room_id) DO UPDATE SET seat = excluded.seat, pk = excluded.pk, seen = 0 WHERE seat <> excluded.seat OR pk <> excluded.pk`).run(pk, roomId);
}

export function readJoinedBox(roomId: string, seq: number) {
  return boxes().prepare("UPDATE joined_boxes SET seen = ? WHERE room_id = ? AND seen < ?").run(seq, roomId, seq).changes > 0;
}

export function boxPeople(roomId: string, people: JoinedState["people"]) {
  return db().prepare("UPDATE joined SET state = json_set(state, '$.people', json(?)) WHERE room_id = ? AND state IS NOT NULL AND status = 'joined'")
    .run(JSON.stringify(people), roomId);
}

export function joinedOutbox(roomId: string) {
  const rows = db().prepare("SELECT body, at, failed FROM joined_outbox WHERE room_id = ? AND body IS NOT NULL ORDER BY rowid")
    .all(roomId) as Array<{ body: string; at: number; failed: number }>;
  if (!rows.length) return [];
  // The stream can show the accepted line while the post still needs its receipt.
  const shown = db().prepare("SELECT 1 FROM joined_receipts JOIN entries USING(room_id, seq) WHERE room_id = ? AND receipt = ?");
  return rows.filter(({ body }) => !shown.get(roomId, `line:${receiptOf(body)}`)).map(({ body, at, failed }) => {
    const { sendId, text, fileIds } = JSON.parse(body) as JoinedPost;
    const files = fileIds?.flatMap((id) => joinedUpload(roomId, id)?.file ?? []);
    return { sendId, text, at, ...(files?.length && { files }), ...(failed && { failed: true }) };
  });
}

export function changeJoinedPost(roomId: string, sendId: string, text: string): boolean {
  const row = db().prepare("SELECT body, picks FROM joined_outbox WHERE room_id = ? AND send_id = ? AND body IS NOT NULL AND NOT failed").get(roomId, sendId);
  if (!row) return false;
  const post = JSON.parse(String(row.body)) as JoinedPost;
  const before: ReturnType<typeof waitingPicks> = row.picks ? JSON.parse(String(row.picks)) : waitingPicks(roomId, post);
  const kept = before && moveMentionPicks(before, post.text, text, []);
  if (kept) {
    post.mentionIds = kept.map((pick) => pick.id);
    post.mentionAt = mentionPositions(kept, text);
    if (!post.mentionIds.length) delete post.mentionIds;
  }
  if (text !== post.text) delete post.responderIds;
  post.text = text;
  return Boolean(db().prepare("UPDATE joined_outbox SET edited = 1, body = ?, picks = ? WHERE room_id = ? AND send_id = ?").run(JSON.stringify(post), kept ? JSON.stringify(kept) : null, roomId, sendId).changes);
}

export function finishJoinedPost(roomId: string, sendId: string, end: "sent" | "cancelled" | "failed" | "refused"): string[] {
  return transaction((database) => {
    const files = end === "sent" || end === "cancelled" ? database.prepare(`DELETE FROM joined_uploads WHERE room_id = ? AND id IN (
      SELECT value FROM joined_outbox, json_each(body, '$.fileIds') WHERE room_id = ? AND send_id = ?
    ) RETURNING id`).all(roomId, roomId, sendId).map((row) => String(row.id)) : [];
    const edited = end === "sent" && database.prepare("SELECT 1 FROM joined_outbox WHERE room_id = ? AND send_id = ? AND edited").get(roomId, sendId);
    const change = end === "cancelled" || edited ? "UPDATE joined_outbox SET body = NULL, picks = NULL" : end === "failed" ? "UPDATE joined_outbox SET failed = 1" : "DELETE FROM joined_outbox";
    database.prepare(`${change} WHERE room_id = ? AND send_id = ?`).run(roomId, sendId);
    return files;
  });
}

/** Same-seq entries are kept as held. Only snapshot and stream move `cursor`: a send reply can be ahead of unseen entries. */
export function addJoinedEntries(roomId: string, entries: readonly JoinedEntry[], cursor?: number, sentBody?: string): number {
  return transaction((database) => {
    const insert = database.prepare("INSERT OR IGNORE INTO entries (room_id, seq, body) VALUES (?, ?, ?)");
    let added = 0;
    const me = (database.prepare("SELECT person_id FROM joined WHERE room_id = ?").get(roomId) as { person_id: string } | undefined)?.person_id;
    // Each send vouches for one line. A send whose line is no longer held can take it again after a reset.
    const claim = database.prepare(`UPDATE joined_receipts SET seq = ?1 WHERE room_id = ?2 AND receipt = (
      SELECT receipt FROM joined_receipts AS sent WHERE room_id = ?2 AND line = ?3
        AND (seq IS NULL OR seq = ?1 OR NOT EXISTS (SELECT 1 FROM entries WHERE entries.room_id = ?2 AND entries.seq = sent.seq))
      ORDER BY seq IS NOT ?1 LIMIT 1)`);
    for (const entry of entries) {
      if (!insert.run(roomId, entry.seq, JSON.stringify(entry)).changes) continue;
      if (entry.standIn || guestStandIn(entry)) database.prepare("INSERT INTO stand_ins VALUES (?, ?, ?)").run(roomId, entry.seq, standInVersion());
      added += 1;
      if (writerOf(entry) === me) linesOf(entry).some((line) => claim.run(entry.seq, roomId, line).changes);
    }
    if (sentBody && entries.length === 1) database.prepare("INSERT OR IGNORE INTO joined_receipts (room_id, receipt, seq) VALUES (?, ?, ?)").run(roomId, receiptOf(sentBody), entries[0]!.seq);
    if (cursor !== undefined) database.prepare("UPDATE joined SET cursor = MAX(cursor, ?) WHERE room_id = ?").run(cursor, roomId);
    return added;
  });
}

export function joinedStandIns(roomId: string, limit: number): JoinedEntry[] {
  const rows = db().prepare(`
    SELECT body FROM stand_ins CROSS JOIN entries USING (room_id, seq)
    WHERE room_id = ? AND version != ? ORDER BY seq DESC LIMIT ?
  `).all(roomId, standInVersion(), limit) as Array<{ body: string }>;
  return rows.map((row) => read(row.body));
}

/** A missing or withheld line stays in place until another build can ask. */
export function fillJoinedStandIns(roomId: string, asked: JoinedEntry[], entries: JoinedEntry[]): boolean {
  return transaction((database) => {
    const mark = database.prepare("UPDATE stand_ins SET version = ?1 WHERE room_id = ?2 AND seq = ?3 AND version != ?1");
    const drop = database.prepare("DELETE FROM entries WHERE room_id = ? AND seq = ? AND json_extract(body, '$.id') = ?");
    const put = database.prepare("INSERT INTO entries (room_id, seq, body) VALUES (?, ?, ?)");
    let changed = false;
    for (const { id, seq, author } of asked) {
      if (!mark.run(standInVersion(), roomId, seq).changes) continue;
      const line = entries.find((entry) => entry.seq === seq && entry.id === id);
      if (!line || line.standIn || guestStandIn(line) || line.author.kind !== author.kind || line.author.id !== author.id) continue;
      // The delete and insert triggers rebuild file references and invalidate the count together.
      if (!drop.run(roomId, seq, id).changes) continue;
      put.run(roomId, seq, JSON.stringify(line));
      database.prepare("DELETE FROM translations WHERE room_id = ? AND entry_id = ?").run(roomId, id);
      changed = true;
    }
    return changed;
  });
}

/** Flags the host's deleted files on every held entry; the count of entries changed. */
export function markJoinedFilesDeleted(roomId: string, ids: readonly string[]): number {
  const gone = new Set(ids);
  return transaction((database) => {
    const rows = database.prepare(`
      SELECT seq, body FROM entries WHERE room_id = ? AND seq IN (
        SELECT seq FROM entry_files WHERE room_id = ? AND file_id IN (SELECT value FROM json_each(?))
      )
    `).all(roomId, roomId, JSON.stringify(ids)) as Array<{ seq: number; body: string }>;
    const update = database.prepare("UPDATE entries SET body = ? WHERE room_id = ? AND seq = ?");
    let changed = dropOlderMedia(database, roomId, ids);
    for (const row of rows) {
      const entry = JSON.parse(row.body) as JoinedEntry;
      if (!entry.files?.some((file) => gone.has(file.id) && !file.deleted)) continue;
      update.run(JSON.stringify({ ...entry, files: entry.files.map((file) => (gone.has(file.id) ? { ...file, deleted: true } : file)) }), roomId, row.seq);
      changed += 1;
    }
    return changed;
  });
}

/** What this PC sent stays known, so its lines count as its own when the host lists them again. */
function dropEntries(database: DatabaseSync, roomId: string): void {
  dropOlderMedia(database, roomId);
  database.prepare("DELETE FROM entries WHERE room_id = ?").run(roomId);
  database.prepare("DELETE FROM joined_receipts WHERE room_id = ? AND line IS NULL").run(roomId);
}

/** Drops the local copy, so the next connect starts from a snapshot. Translations stay: an entry id never changes text. */
export function resetJoined(roomId: string): void {
  transaction((database) => {
    makeTable(database, "missed_lines", "room_id TEXT PRIMARY KEY, after_seq INTEGER NOT NULL, through_seq INTEGER")
      .prepare("INSERT INTO missed_lines (room_id, after_seq) SELECT room_id, cursor FROM joined WHERE room_id = ? ON CONFLICT(room_id) DO UPDATE SET through_seq = NULL").run(roomId);
    dropEntries(database, roomId);
    database.prepare("UPDATE joined SET state = NULL, version = 0, cursor = 0 WHERE room_id = ?").run(roomId);
  });
}

/** The newest lines are here: what lies between the ones held before a reset and them still has to be asked for. */
export function endJoinedGap(roomId: string): void {
  if (!hasTable(db(), "missed_lines")) return;
  db().prepare("UPDATE missed_lines SET through_seq = (SELECT COALESCE(MAX(seq), 0) FROM entries WHERE room_id = ?1) WHERE room_id = ?1 AND through_seq IS NULL").run(roomId);
  db().prepare("DELETE FROM missed_lines WHERE room_id = ? AND after_seq >= through_seq").run(roomId);
}

export function joinedGap(roomId: string): { after: number; through: number } | undefined {
  if (!hasTable(db(), "missed_lines")) return undefined;
  return db().prepare("SELECT after_seq AS after, through_seq AS through FROM missed_lines WHERE room_id = ? AND through_seq IS NOT NULL").get(roomId) as { after: number; through: number } | undefined;
}

/** The requests up to `seq` are kept as jobs. */
export function closeJoinedGap(roomId: string, seq: number): void {
  db().prepare("UPDATE missed_lines SET after_seq = ? WHERE room_id = ?").run(seq, roomId);
  db().prepare("DELETE FROM missed_lines WHERE room_id = ? AND after_seq >= through_seq").run(roomId);
}

function dropGap(database: DatabaseSync, roomId: string): void {
  if (hasTable(database, "missed_lines")) database.prepare("DELETE FROM missed_lines WHERE room_id = ?").run(roomId);
}

/** The row keeps what a guest wrote; `joinedVisitorLine` opens it. */
const read = (body: string): JoinedEntry => readable(JSON.parse(body) as JoinedEntry);

const AUTHOR = ["json_extract(entries.body, '$.author.kind')", "json_extract(entries.body, '$.author.id')"] as const;

/** The newest `limit` entries below `before`, oldest first, each with its reactions and linked files. */
export const joinedEntries = (roomId: string, limit: number, before?: number): JoinedEntry[] => newestEntries(roomId, limit, before);

/** The team's alone: guests can write as many as they like and push none of them out. */
export const joinedTeamEntries = (roomId: string, limit: number, before?: number): JoinedEntry[] => newestEntries(roomId, limit, before, `AND NOT ${sqlVisitor(...AUTHOR)}`);

function newestEntries(roomId: string, limit: number, before = Number.MAX_SAFE_INTEGER, which = ""): JoinedEntry[] {
  const rows = db().prepare(`
    SELECT entries.body, reactions.marks, entry_links.links, entry_councils.card FROM entries
    LEFT JOIN reactions ON reactions.room_id = entries.room_id AND reactions.entry_id = json_extract(entries.body, '$.id')
    LEFT JOIN ${hasTable(db(), "entry_links") ? "entry_links" : "(SELECT NULL AS room_id, NULL AS entry_id, NULL AS links) AS entry_links"} ON entry_links.room_id = entries.room_id AND entry_links.entry_id = json_extract(entries.body, '$.id')
    LEFT JOIN ${hasTable(db(), "entry_councils") ? "entry_councils" : "(SELECT NULL AS room_id, NULL AS entry_id, NULL AS card) AS entry_councils"} ON entry_councils.room_id = entries.room_id AND entry_councils.entry_id = json_extract(entries.body, '$.id')
    WHERE entries.room_id = ? AND entries.seq < ? ${which} ORDER BY entries.seq DESC LIMIT ?
  `).all(roomId, before, limit) as Array<{ body: string; marks: string | null; links: string | null; card: string | null }>;
  return rows.reverse().map((row) => {
    const entry = botLine(read(row.body));
    return {
      ...entry,
      ...(row.marks ? { reactions: JSON.parse(row.marks) as JoinedMark[] } : {}),
      ...(row.links ? { links: JSON.parse(row.links) as Record<string, JoinedFile> } : {}),
      ...(row.card ? { card: JSON.parse(row.card) as RoomCouncil } : {}),
    };
  });
}

function dropLinks(database: DatabaseSync, roomId: string): void {
  if (hasTable(database, "entry_links")) database.prepare("DELETE FROM entry_links WHERE room_id = ?").run(roomId);
}

/** A `reset` set replaces every line's linked files; otherwise only the lines listed. */
export function setJoinedLinks(roomId: string, lines: ReadonlyArray<{ id: string; links: Record<string, JoinedFile> }>, reset = false): void {
  // made at the first link, so a drive with no room left still opens the file
  if (!hasTable(db(), "entry_links") && !lines.some((line) => Object.keys(line.links).length)) return;
  transaction((database) => {
    makeTable(database, "entry_links", "room_id TEXT NOT NULL, entry_id TEXT NOT NULL, links TEXT NOT NULL, PRIMARY KEY (room_id, entry_id)");
    if (reset) dropLinks(database, roomId);
    const put = database.prepare("INSERT OR REPLACE INTO entry_links (room_id, entry_id, links) VALUES (?, ?, ?)");
    const drop = database.prepare("DELETE FROM entry_links WHERE room_id = ? AND entry_id = ?");
    for (const line of lines) {
      if (Object.keys(line.links).length) put.run(roomId, line.id, JSON.stringify(line.links));
      else drop.run(roomId, line.id);
    }
  });
}

function dropCouncils(database: DatabaseSync, roomId: string): void {
  if (hasTable(database, "entry_councils")) database.prepare("DELETE FROM entry_councils WHERE room_id = ?").run(roomId);
}

/** A `reset` set replaces every card; otherwise only the lines listed. Who still thinks is never saved. */
export function setJoinedCouncils(roomId: string, lines: readonly RoomCouncil[], reset = false): void {
  if (!hasTable(db(), "entry_councils") && !lines.length) return;
  transaction((database) => {
    makeTable(database, "entry_councils", "room_id TEXT NOT NULL, entry_id TEXT NOT NULL, card TEXT NOT NULL, PRIMARY KEY (room_id, entry_id)");
    if (reset) dropCouncils(database, roomId);
    const put = database.prepare("INSERT OR REPLACE INTO entry_councils (room_id, entry_id, card) VALUES (?, ?, ?)");
    const drop = database.prepare("DELETE FROM entry_councils WHERE room_id = ? AND entry_id = ?");
    for (const { live: _, ...card } of lines) {
      if (card.council.seats.length) put.run(roomId, card.id, JSON.stringify(card));
      else drop.run(roomId, card.id);
    }
  });
}

/** A `reset` set replaces every line's marks; otherwise only the lines listed. */
export function setJoinedReactions(roomId: string, lines: ReadonlyArray<{ id: string; marks: JoinedMark[] }>, reset = false): void {
  transaction((database) => {
    if (reset) database.prepare("DELETE FROM reactions WHERE room_id = ?").run(roomId);
    const put = database.prepare("INSERT OR REPLACE INTO reactions (room_id, entry_id, marks) VALUES (?, ?, ?)");
    const drop = database.prepare("DELETE FROM reactions WHERE room_id = ? AND entry_id = ?");
    for (const line of lines) {
      if (line.marks.length) put.run(roomId, line.id, JSON.stringify(line.marks));
      else drop.run(roomId, line.id);
    }
  });
}

function dropVisitorMarks(database: DatabaseSync, roomId: string): void {
  if (hasTable(database, "visitor_marks")) database.prepare("DELETE FROM visitor_marks WHERE room_id = ?").run(roomId);
}

/** What guests reacted with. Not in the entry: this PC's bots read those. */
export function setJoinedVisitorMarks(roomId: string, lines: ReadonlyArray<{ id: string; marks: VisitorMark[] }>, reset = false): void {
  if (!hasTable(db(), "visitor_marks") && !lines.some((line) => line.marks.length)) return;
  transaction((database) => {
    makeTable(database, "visitor_marks", "room_id TEXT NOT NULL, entry_id TEXT NOT NULL, marks TEXT NOT NULL, PRIMARY KEY (room_id, entry_id)");
    if (reset) dropVisitorMarks(database, roomId);
    const put = database.prepare("INSERT OR REPLACE INTO visitor_marks (room_id, entry_id, marks) VALUES (?, ?, ?)");
    const drop = database.prepare("DELETE FROM visitor_marks WHERE room_id = ? AND entry_id = ?");
    for (const line of lines) {
      if (line.marks.length) put.run(roomId, line.id, JSON.stringify(line.marks));
      else drop.run(roomId, line.id);
    }
  });
}

/** The lines as this PC's windows show them. */
export function withVisitorMarks<L extends { id: string }>(roomId: string, lines: L[]): Array<L & { visitorMarks?: VisitorMark[] }> {
  if (!hasTable(db(), "visitor_marks")) return lines;
  const rows = db().prepare("SELECT entry_id AS id, marks FROM visitor_marks WHERE room_id = ? AND entry_id IN (SELECT value FROM json_each(?))").all(roomId, JSON.stringify(lines.map((line) => line.id))) as Array<{ id: string; marks: string }>;
  const marks = new Map(rows.map((row) => [row.id, JSON.parse(row.marks) as VisitorMark[]]));
  return lines.map((line) => (marks.has(line.id) ? { ...line, visitorMarks: marks.get(line.id) } : line));
}

// A copy held from before bot lines stored each bot as the host's person alias.
function botLine(entry: JoinedEntry): JoinedEntry {
  const { author } = entry;
  return author.kind === "person" && author.id.startsWith("bot-") ? { ...entry, author: { kind: "bot", id: author.id.slice(4), name: author.name } } : entry;
}

export function joinedSummary(room: JoinedRoom): { unread: number; lastEntry?: JoinedEntry } {
  // A read marker or seat change starts a new count. Between them the insert
  // trigger counts exactly the rows SQLite accepts, including late history.
  const database = db();
  const kind = room.me.host ? "host" : "person";
  const id = room.me.host ? "host" : room.me.id;
  const cached = database.prepare(`
    SELECT unread FROM unread_counts WHERE room_id = ? AND own_kind = ? AND own_id = ?
      AND through_seq = COALESCE((SELECT seq FROM room_reads WHERE room_id = ?), 0)
  `).get(room.roomId, kind, id, room.roomId);
  const { unread } = (cached ?? database.prepare(`
    INSERT OR REPLACE INTO unread_counts (room_id, through_seq, own_kind, own_id, unread)
    SELECT ?, marker, ?, ?, (SELECT COUNT(*) FROM entries WHERE room_id = ? AND seq > marker
      AND NOT (json_extract(body, '$.author.kind') = ? AND json_extract(body, '$.author.id') = ?))
    FROM (SELECT COALESCE((SELECT seq FROM room_reads WHERE room_id = ?), 0) AS marker)
    RETURNING unread
  `).get(room.roomId, kind, id, room.roomId, kind, id, room.roomId)) as { unread: number };
  const lastEntry = joinedEntries(room.roomId, 1)[0];
  return { unread, ...(lastEntry ? { lastEntry } : {}) };
}

export function joinedReadThrough(roomId: string): number {
  const read = db().prepare("SELECT seq FROM room_reads WHERE room_id = ?").get(roomId);
  return Number(read?.seq ?? 0);
}

export function readJoined(roomId: string, seq: number): boolean {
  return db().prepare(`
    INSERT INTO room_reads (room_id, seq) VALUES (?, ?)
    ON CONFLICT(room_id) DO UPDATE SET seq = excluded.seq WHERE excluded.seq > room_reads.seq
  `).run(roomId, seq).changes > 0;
}

/** A held line, or the copy a waiting question or request keeps of it. */
function heldLine(roomId: string, entryId: string): JoinedEntry | null {
  const row = (db().prepare("SELECT body FROM entries WHERE room_id = ? AND json_extract(body, '$.id') = ? LIMIT 1").get(roomId, entryId)
    ?? ["owner_asks", "my_bot_jobs"].map((table) => hasTable(db(), table) && db().prepare(`SELECT line.value AS body FROM ${table}, json_each(lines) AS line WHERE room_id = ? AND json_extract(line.value, '$.id') = ? LIMIT 1`).get(roomId, entryId)).find(Boolean)) as { body: string } | undefined;
  return row ? JSON.parse(row.body) as JoinedEntry : null;
}

export function joinedEntry(roomId: string, entryId: string): JoinedEntry | null {
  const line = heldLine(roomId, entryId);
  return line && readable(line);
}

/** A guest's line with its words, for a person's eyes and for the bot a member shows it to. Null for any other line. */
export function joinedVisitorLine(roomId: string, entryId: string): JoinedEntry | null {
  const line = heldLine(roomId, entryId);
  return line && isVisitor(line.author) ? line : null;
}

/** Any line, a guest's with its words. */
export const openJoined = (roomId: string, line: JoinedEntry): JoinedEntry => (isVisitor(line.author) ? { ...line, ...joinedVisitorLine(roomId, line.id) } : line);

/** The newest held line after `after` that is older than `at`; `after` when there is none. */
export function joinedSeqBefore(roomId: string, after: number, at: number): number {
  const row = db().prepare("SELECT seq FROM entries WHERE room_id = ? AND seq > ? AND json_extract(body, '$.at') < ? ORDER BY seq DESC LIMIT 1")
    .get(roomId, after, at) as { seq: number } | undefined;
  return row?.seq ?? after;
}

/** The first held line after `after` of the host or a member. */
export function joinedSpoken(roomId: string, after: number): number | undefined {
  const row = db().prepare(`SELECT seq FROM entries WHERE room_id = ? AND seq > ? AND ${sqlMember(...AUTHOR)} ORDER BY seq LIMIT 1`)
    .get(roomId, after) as { seq: number } | undefined;
  return row?.seq;
}

export function joinedBotReplies(roomId: string, botId: string, after: number): JoinedEntry[] {
  const rows = db().prepare(`SELECT body FROM entries WHERE room_id = ? AND seq > ?
    AND json_extract(body, '$.author.kind') = 'bot' AND json_extract(body, '$.author.id') = ? ORDER BY seq`)
    .all(roomId, after, botId) as Array<{ body: string }>;
  return rows.map((row) => read(row.body));
}

export const joinedTranslations = translationStore(db);

/** The host's copies of the files a held line links, by the href as written. */
export function joinedLinks(roomId: string, entryId: string): Record<string, JoinedFile> {
  if (!hasTable(db(), "entry_links")) return {};
  const row = db().prepare("SELECT links FROM entry_links WHERE room_id = ? AND entry_id = ?").get(roomId, entryId) as { links: string } | undefined;
  return row ? JSON.parse(row.links) as Record<string, JoinedFile> : {};
}

export function joinedLinkedFile(roomId: string, fileId: string): JoinedFile | null {
  if (!hasTable(db(), "entry_links")) return null;
  const row = db().prepare(`
    SELECT file.value AS file FROM entry_links JOIN json_each(entry_links.links) AS file
    WHERE entry_links.room_id = ? AND json_extract(file.value, '$.id') = ? LIMIT 1
  `).get(roomId, fileId) as { file: string } | undefined;
  return row ? JSON.parse(row.file) as JoinedFile : null;
}

/** Read just the lines with a file or a link, including those above the open chat. */
export function joinedMedia(roomId: string) {
  const database = db();
  const first = database.prepare("SELECT MIN(seq) AS seq FROM entries WHERE room_id = ?").get(roomId);
  const rows = database.prepare(`SELECT body FROM entries WHERE room_id = ? AND seq IN
    (SELECT seq FROM entry_files WHERE room_id = ?)`).all(roomId, roomId);
  const linked = hasTable(database, "entry_links") ? database.prepare(`
    SELECT e.body, l.links FROM entry_links l JOIN entries e ON e.room_id = l.room_id AND json_extract(e.body, '$.id') = l.entry_id
    WHERE l.room_id = ?
  `).all(roomId) : [];
  const lines = [...rows, ...linked].map(row => ({
    ...JSON.parse(String(row.body)) as JoinedEntry,
    links: row.links ? JSON.parse(String(row.links)) as Record<string, JoinedFile> : undefined,
  }));
  return { before: Number(first?.seq), files: postedFiles(lines, olderMedia(database, roomId)) };
}

export const keepOlderMedia = (roomId: string, files: PostedFile<JoinedFile>[]) =>
  transaction(database => replaceOlderMedia(database, roomId, files));

/** A file some held entry of this room carries or links, including the host's index of older lines. */
export function joinedFile(roomId: string, fileId: string): JoinedFile | null {
  const row = db().prepare(`
    SELECT file.value AS file FROM entry_files AS ref
    CROSS JOIN entries ON entries.room_id = ref.room_id AND entries.seq = ref.seq
    JOIN json_each(entries.body, '$.files') AS file
    WHERE ref.room_id = ? AND ref.file_id = ? AND json_extract(file.value, '$.id') = ref.file_id LIMIT 1
  `).get(roomId, fileId) as { file: string } | undefined;
  const file = row ? (JSON.parse(row.file) as JoinedFile) : joinedLinkedFile(roomId, fileId);
  if (file) return file.deleted ? null : file;
  return joinedKey(roomId) ? olderMedia(db(), roomId, fileId)[0] ?? null : null;
}

export function joinedPictureFile(roomId: string): JoinedFile | null {
  const id = joinedRoom(roomId)?.state?.picture;
  if (!id) return null;
  const row = db().prepare("SELECT body FROM pictures WHERE room_id = ? AND id = ?").get(roomId, id) as { body: string } | undefined;
  return row ? JSON.parse(row.body) as JoinedFile : null;
}

export function keepJoinedPicture(roomId: string, file: JoinedFile): void {
  db().prepare("INSERT OR REPLACE INTO pictures (room_id, id, body) VALUES (?, ?, ?)").run(roomId, file.id, JSON.stringify(file));
}

/** The seq the stream resumes after. */
export function joinedCursor(roomId: string): number {
  return (db().prepare("SELECT cursor FROM joined WHERE room_id = ?").get(roomId) as { cursor: number } | undefined)?.cursor ?? 0;
}

/** The last held line with no gap after the stream cursor: this PC's own answers are held before the stream sends them. */
export function joinedHeldThrough(roomId: string): number {
  // SAFETY: MAX without GROUP BY always gives exactly one row.
  return (db().prepare(`
    WITH RECURSIVE held(seq) AS (
      SELECT cursor FROM joined WHERE room_id = ?
      UNION ALL SELECT held.seq + 1 FROM held WHERE EXISTS (SELECT 1 FROM entries WHERE room_id = ? AND seq = held.seq + 1)
    ) SELECT MAX(seq) AS seq FROM held
  `).get(roomId, roomId) as { seq: number | null }).seq ?? 0;
}

/** Equal versions can fill fields an older build did not keep. */
export function setJoinedState(roomId: string, state: JoinedState): boolean {
  return transaction((database) => {
    const row = database.prepare("SELECT state, version FROM joined WHERE room_id = ? AND person_id = ? AND status = 'joined'")
      .get(roomId, state.me.id) as { state: string | null; version: number } | undefined;
    if (!row || row.version > state.version) return false;
    const held: JoinedState | null = row.state ? JSON.parse(row.state) : null;
    const previous = held?.me.host && held.me.id === state.me.id ? held.me.pinned : undefined;
    let pinned = state.me.host ? state.me.pinned ?? previous : undefined;
    if (held && row.version === state.version) {
      const fillsRoster = !held.bots || (!held.teamBots && state.teamBots) || (!held.botSyncIds && state.botSyncIds) || (!held.workers && state.workers) || (!held.removed && state.removed)
        || (state.bots.some((bot) => bot.photo) && !held.bots.some((bot) => bot.photo));
      const fillsPin = held.me.host && previous === undefined && pinned !== undefined;
      if (!fillsRoster && !fillsPin) return false;
      if (!fillsRoster) state = held;
      if (!fillsPin) pinned = state.me.host ? previous : undefined;
    }
    const next = { ...state, me: { ...state.me, pinned } };
    const changed = database.prepare("UPDATE joined SET state = ?, version = ?, person_name = ? WHERE room_id = ?")
      .run(JSON.stringify(next), state.version, state.me.name, roomId).changes > 0;
    if (changed && state.hostSeats?.length) database.prepare(`
      UPDATE entries SET body = json_set(body, '$.seat', json_extract(body, '$.author.id'), '$.author', json_object('kind', 'host', 'id', 'host', 'name', ?))
      WHERE room_id = ? AND json_extract(body, '$.author.kind') = 'person'
        AND json_extract(body, '$.author.id') IN (SELECT value FROM json_each(?))
    `).run(state.host, roomId, JSON.stringify(state.hostSeats));
    if (changed) dropSettledAsks(roomId);
    return changed;
  });
}

/** This PC's own record decides for a bot it brought, except where the same person's other PC hosts: only their own sync brings an owner's code. */
export const keepsBotShare = (roomId: string, botId: string): boolean =>
  !isOwnerRoomCode(joinedCode(roomId)) && myRoomBots(roomId).some((bot) => bot.id === botId);

/** The owner's own change holds here at once: in this PC's own record, or else until the host's next state carries it too. */
export function setJoinedBotShared(roomId: string, botId: string, on: boolean): void {
  transaction((database) => {
    if (keepsBotShare(roomId, botId)) {
      makeTable(database, "my_bot_shares", "room_id TEXT NOT NULL, id TEXT NOT NULL, shared INTEGER NOT NULL, PRIMARY KEY (room_id, id), FOREIGN KEY (room_id, id) REFERENCES my_room_bots(room_id, id) ON DELETE CASCADE")
        .prepare("INSERT OR REPLACE INTO my_bot_shares (room_id, id, shared) VALUES (?, ?, ?)").run(roomId, botId, Number(on));
      return;
    }
    const state = joinedRoom(roomId)?.state;
    const bot = [...(state?.bots ?? []), ...(state?.teamBots ?? [])].find((each) => each.id === botId);
    if (!bot) return;
    bot.shared = on;
    database.prepare("UPDATE joined SET state = ? WHERE room_id = ?").run(JSON.stringify(state), roomId);
  });
}

/** Read-only from here on; the key is gone. A leave is the user's own, so it outlives Remove. */
export function endJoined(roomId: string, status: "removed" | "left"): boolean {
  return transaction((database) => {
    const ended = database.prepare("UPDATE joined SET status = ?, key = NULL WHERE room_id = ? AND status = 'joined'").run(status, roomId).changes > 0;
    if (ended) database.prepare("DELETE FROM bot_answers WHERE room_id = ? AND json_extract(body, '$.owed') IS NULL").run(roomId);
    if (ended) database.prepare("UPDATE joined_outbox SET failed = 1 WHERE room_id = ?").run(roomId);
    if (ended && status === "left") database.prepare("INSERT OR IGNORE INTO left_rooms (room_id) VALUES (?)").run(roomId);
    return ended;
  });
}

/** This PC holds a seat in the room, read-only too, or the user once left it here; only a join by hand clears that. */
export function seatTaken(roomId: string): boolean {
  return Boolean(db().prepare("SELECT 1 FROM joined WHERE room_id = ? UNION ALL SELECT 1 FROM left_rooms WHERE room_id = ?").get(roomId, roomId));
}

/** The user left the room here by hand, even if its row is gone since. */
export function leftByHand(roomId: string): boolean {
  return Boolean(db().prepare("SELECT 1 FROM left_rooms WHERE room_id = ?").get(roomId));
}

export function joinedCode(roomId: string): string | null {
  return (db().prepare("SELECT code FROM joined_codes WHERE room_id = ?").get(roomId) as { code: string } | undefined)?.code ?? null;
}

export function saveJoinedCode(roomId: string, code: string): void {
  db().prepare("INSERT OR REPLACE INTO joined_codes (room_id, code) VALUES (?, ?)").run(roomId, code);
}

export function removeJoined(roomId: string): boolean {
  const dropped = transaction((database) => {
    const removed = database.prepare("DELETE FROM joined WHERE room_id = ? AND status != 'joined'").run(roomId).changes > 0;
    if (removed) {
      dropOlderMedia(database, roomId);
      deleteGroupLessons(roomId);
      database.prepare("DELETE FROM joined_outbox WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM joined_uploads WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM entries WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM joined_receipts WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM room_reads WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM joined_codes WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM sent_names WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM deleted_counts WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM reactions WHERE room_id = ?").run(roomId);
      dropLinks(database, roomId);
      dropVisitorMarks(database, roomId);
      dropCouncils(database, roomId);
      dropGap(database, roomId);
      database.prepare("DELETE FROM my_room_bots WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM people_works WHERE room_id = ?").run(roomId);
    }
    return removed;
  });
  if (dropped) withdrawals.forget(db(), roomId);
  return dropped;
}

/** Who may make this PC's bots work in the room: "host" or a person id. */
export function joinedWorks(roomId: string): Set<string> {
  return new Set((db().prepare("SELECT person_id FROM people_works WHERE room_id = ? AND works = 1").all(roomId) as Array<{ person_id: string }>).map((row) => row.person_id));
}

/** This PC's older per-person switch for the host or someone else in the room. */
export function setJoinedWorks(roomId: string, personId: string, on: boolean): boolean {
  const room = joinedRoom(roomId);
  if (room?.status !== "joined" || personId === room.me.id || (personId !== "host" && !room.state?.people.some((person) => person.id === personId))) return false;
  db().prepare("INSERT OR REPLACE INTO people_works (room_id, person_id, works) VALUES (?, ?, ?)").run(roomId, personId, Number(on));
  return true;
}

export interface JoinedBotGroup {
  roomId: string;
  name: string;
  roomBotId: string;
  syncId?: string;
  status: JoinedStatus;
}

/** Joined rooms this PC's `botId` belongs to, active and read-only, by the host's room name and bot id. */
export function joinedBotGroups(botId: string, localBotId?: (syncId: string) => string | undefined): JoinedBotGroup[] {
  if (!existsSync(DB_FILE())) return [];
  const out: JoinedBotGroup[] = [];
  for (const room of joinedRooms()) {
    const name = room.state?.roomName?.trim();
    if (!name) continue;
    const member = syncedRoomBots(room, localBotId).find((bot) => bot.botId === botId);
    if (member) {
      out.push({ roomId: room.roomId, name, roomBotId: member.id, syncId: member.syncId, status: room.status });
      continue;
    }
    const listed = new Set(room.state?.teamBots?.filter((bot) => bot.owner === room.me.id).map((bot) => bot.id));
    const own = myRoomBots(room.roomId).find((bot) => bot.botId === botId && listed.has(bot.id));
    if (own) out.push({ roomId: room.roomId, name, roomBotId: own.id, status: room.status });
  }
  return out;
}

export function syncedRoomBots(room: JoinedRoom, localBotId?: (syncId: string) => string | undefined) {
  const ids = room.state?.botSyncIds;
  if (!ids || !localBotId || !room.me.host || !room.state?.hostSeats?.includes(room.me.id)) return [];
  return room.state.bots.flatMap(({ id }) => {
    const syncId = ids[id];
    const botId = syncId && localBotId(syncId);
    return botId ? [{ id, botId, syncId }] : [];
  });
}

export function myRoomBots(roomId: string): MyRoomBot[] {
  const rows = db().prepare("SELECT id, bot_id, thread_id, seen_seq FROM my_room_bots WHERE room_id = ? ORDER BY rowid").all(roomId) as
    Array<{ id: string; bot_id: string; thread_id: string | null; seen_seq: number }>;
  return rows.map((row) => ({ id: row.id, botId: row.bot_id, threadId: row.thread_id, seenSeq: row.seen_seq }));
}

/** The room whose turns run in this task thread, with the host's id for the bot. */
export function threadRoom(threadId: string): { room: JoinedRoom; id: string } | undefined {
  if (!hasJoinedDb()) return undefined;
  // SAFETY: the query names these two text columns.
  const row = db().prepare("SELECT room_id, id FROM my_room_bots WHERE thread_id = ?").get(threadId) as { room_id: string; id: string } | undefined;
  const room = row && joinedRoom(row.room_id);
  return room ? { room, id: row!.id } : undefined;
}

export function saveMyRoomBot(roomId: string, id: string, botId: string): void {
  db().prepare("INSERT OR REPLACE INTO my_room_bots (room_id, id, bot_id) VALUES (?, ?, ?)").run(roomId, id, botId);
}

export function dropMyRoomBot(roomId: string, id: string): void {
  db().prepare("DELETE FROM my_room_bots WHERE room_id = ? AND id = ?").run(roomId, id);
  keepLessonsOf(roomId, myRoomBots(roomId).map((bot) => bot.id));
}

// `waiting` names the queued answer, so a refused one takes its echo along; NULL once the host took it.
const echoTable = (database: DatabaseSync) => makeTable(database, "answer_echoes", "send_id TEXT PRIMARY KEY, waiting TEXT REFERENCES bot_answers(send_id) ON DELETE CASCADE, echo TEXT NOT NULL");

/** A teammate's question to my bot that waits for my yes; one for a person and a bot. */
export function holdMyBotAsk(roomId: string, id: string, seat: string, entryId: string): void {
  const entry = joinedEntry(roomId, entryId);
  const lines = JSON.stringify([entry, entry?.replyToId ? heldLine(roomId, entry.replyToId) : null].filter(Boolean));
  transaction((database) => {
    makeTable(database, "owner_asks", `
      ask_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      id TEXT NOT NULL,
      seat TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      lines TEXT NOT NULL, -- the question and the line it answers: a long catch-up drops both from entries
      said TEXT NOT NULL DEFAULT '', -- my answer so far: 'share' while the host is told, 'yes' until the turn it starts has ended
      FOREIGN KEY (room_id, id) REFERENCES my_room_bots(room_id, id) ON DELETE CASCADE
    `);
    const older = "room_id = ? AND id = ? AND seat = ?";
    database.prepare(`DELETE FROM owner_asks WHERE ${older} AND said = ''`).run(roomId, id, seat);
    database.prepare(`UPDATE owner_asks SET said = 'yes' WHERE ${older} AND said = 'share'`).run(roomId, id, seat);
    database.prepare("INSERT INTO owner_asks (ask_id, room_id, id, seat, entry_id, lines) VALUES (?, ?, ?, ?, ?, ?)").run(randomUUID(), roomId, id, seat, entryId, lines);
  });
}

/** What waits for this PC's person about their own bots; a question whose person or line is gone is dropped. */
export function myBotAsks(room: JoinedRoom): OwnerAsk[] {
  const { roomId, state } = room;
  if (room.status !== "joined" || !state || !hasTable(db(), "owner_asks")) return [];
  const rows = db().prepare("SELECT ask_id, id, seat, entry_id FROM owner_asks WHERE room_id = ? AND said = '' ORDER BY rowid").all(roomId) as Array<{ ask_id: string; id: string; seat: string; entry_id: string }>;
  return rows.flatMap((row) => {
    const entry = joinedEntry(roomId, row.entry_id);
    const bot = state.teamBots?.find((each) => each.id === row.id && each.owner === room.me.id);
    if (!entry || !bot || !(row.seat === "host" || state.people.some((person) => person.id === row.seat))) {
      takeMyBotAsk(roomId, row.ask_id, "deny");
      return [];
    }
    return [{ id: row.ask_id, botId: row.id, person: { id: row.seat, name: entry.author.name }, text: questionText(entry, entry.replyToId ? heldLine(roomId, entry.replyToId) : null) }];
  });
}

/** What teammates taught this PC's bots that are still in the group. */
export const myBotLessons = ({ roomId, me, state }: JoinedRoom, notesOf: (botId: string) => string): OwnerAsk[] =>
  openLessons(roomId, (id) => {
    const bot = myRoomBots(roomId).find((each) => each.id === id);
    return bot ? notesOf(bot.botId) : "";
  }).filter((lesson) => state?.teamBots?.some((bot) => bot.id === lesson.botId && bot.owner === me.id));

/** Call as each change is saved: a person who left ends what waits even when they are back before anybody looks. */
function dropSettledAsks(roomId: string): void {
  const room = joinedRoom(roomId);
  if (room) myBotAsks(room);
}

/** The question an answer is for, once: null when another screen gave one first. */
export function takeMyBotAsk(roomId: string, askId: string, answer: OwnerAnswer): { id: string; entryId: string } | null {
  if (!hasTable(db(), "owner_asks")) return null;
  const take = answer === "deny" ? "DELETE FROM owner_asks" : `UPDATE owner_asks SET said = '${answer === "share" ? "share" : "yes"}'`;
  const row = db().prepare(`${take} WHERE room_id = ? AND ask_id = ? AND said = '' RETURNING id, entry_id`).get(roomId, askId) as { id: string; entry_id: string } | undefined;
  return row ? { id: row.id, entryId: row.entry_id } : null;
}

/** Sharing these bots is my yes to every question that waits for one, oldest first; `askId` is the one I shared from. */
export function takeSharedAsks(roomId: string, ids: readonly string[], askId = ""): Array<{ id: string; entryId: string }> {
  if (!ids.length || !hasTable(db(), "owner_asks")) return [];
  const rows = db().prepare("UPDATE owner_asks SET said = 'yes' WHERE room_id = ? AND id IN (SELECT value FROM json_each(?)) AND (said = '' OR ask_id = ?) RETURNING rowid AS place, id, entry_id")
    .all(roomId, JSON.stringify(ids), askId) as Array<{ place: number; id: string; entry_id: string }>;
  return rows.sort((a, b) => a.place - b.place).map((row) => ({ id: row.id, entryId: row.entry_id }));
}

/** The host's word on my Share: a refused one waits again, unless a newer question of that person took its place. */
export function endMyShare(askId: string, shared: boolean): void {
  if (!shared) db().prepare("DELETE FROM owner_asks WHERE ask_id = ? AND said = 'yes'").run(askId);
  db().prepare("UPDATE owner_asks SET said = ? WHERE ask_id = ?").run(shared ? "yes" : "", askId);
}

/** Questions I said yes to whose turn has not ended. */
export function myYeses(): Array<{ roomId: string; id: string; entryId: string }> {
  if (!hasJoinedDb() || !hasTable(db(), "owner_asks")) return [];
  const rows = db().prepare("SELECT room_id, id, entry_id FROM owner_asks WHERE said != '' ORDER BY rowid").all() as Array<{ room_id: string; id: string; entry_id: string }>;
  return rows.map((row) => ({ roomId: row.room_id, id: row.id, entryId: row.entry_id }));
}

export function dropMyYes(roomId: string, id: string, entryId: string): void {
  if (hasTable(db(), "owner_asks")) db().prepare("DELETE FROM owner_asks WHERE room_id = ? AND id = ? AND entry_id = ? AND said != ''").run(roomId, id, entryId);
}

export function stopJoinedRoom(roomId: string, seq: number, by: string): void {
  const database = db();
  try {
    makeTable(database, "joined_person_stops", "room_id TEXT NOT NULL REFERENCES joined(room_id) ON DELETE CASCADE, person_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (room_id, person_id)")
      .prepare("INSERT INTO joined_person_stops VALUES (?, ?, ?) ON CONFLICT(room_id, person_id) DO UPDATE SET seq = MAX(seq, excluded.seq)").run(roomId, by, seq);
  } catch (error) {
    withdrawals.keep(database, roomId, by, seq);
    throw error;
  }
}

export function joinedStops(roomId: string): Map<string, number> {
  const stops = new Map<string, number>();
  if (hasTable(db(), "joined_stops")) {
    const old = db().prepare("SELECT seq FROM joined_stops WHERE room_id = ?").get(roomId);
    if (old) stops.set("host", Number(old.seq));
  }
  if (hasTable(db(), "joined_person_stops")) {
    for (const row of db().prepare("SELECT person_id, seq FROM joined_person_stops WHERE room_id = ?").all(roomId)) {
      stops.set(String(row.person_id), Number(row.seq));
    }
  }
  withdrawals.merge(db(), roomId, stops);
  return stops;
}

/** A request one of my bots has not ended, so the next start knows of it. */
export function keepMyBotJob(roomId: string, id: string, entry: JoinedEntry, running: boolean, came: readonly JoinedEntry[] = [], { answer, cardId }: { answer?: string; cardId?: string } = {}): void {
  const lines = JSON.stringify(cardId ? [entry, { answer, cardId }] : [entry, ...came, came.length || !entry.replyToId ? null : heldLine(roomId, entry.replyToId)].filter(Boolean));
  makeTable(db(), "my_bot_jobs", `
    room_id TEXT NOT NULL,
    id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    lines TEXT NOT NULL, -- the request and the line it answers, as in owner_asks; a missed one's with the lines before it
    running INTEGER NOT NULL,
    PRIMARY KEY (room_id, id, entry_id),
    FOREIGN KEY (room_id, id) REFERENCES my_room_bots(room_id, id) ON DELETE CASCADE
  `).prepare("INSERT INTO my_bot_jobs (room_id, id, entry_id, lines, running) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET running = excluded.running")
    .run(roomId, id, cardId ?? entry.id, lines, Number(running));
}

/** Requests the last run left, oldest first; `answer` is what this PC's person said to a question, waiting for its turn. */
export function myBotJobs(): Array<{ roomId: string; id: string; entry: JoinedEntry; running: boolean; answer?: string; cardId?: string }> {
  if (!hasJoinedDb() || !hasTable(db(), "my_bot_jobs")) return [];
  const rows = db().prepare("SELECT room_id, id, json_extract(lines, '$[0]') AS entry, json_extract(lines, '$[1].answer') AS answer, entry_id, running FROM my_bot_jobs ORDER BY rowid").all() as Array<{ room_id: string; id: string; entry: string; answer: string | null; entry_id: string; running: number }>;
  return rows.map((row) => ({ roomId: row.room_id, id: row.id, entry: read(row.entry), running: row.running === 1, ...(row.answer !== null && { answer: row.answer, cardId: row.entry_id }) }));
}

/** The lines kept with a request, without it. */
export function myBotJobLines(roomId: string, id: string, entryId: string): JoinedEntry[] {
  if (!hasTable(db(), "my_bot_jobs")) return [];
  const row = db().prepare("SELECT lines FROM my_bot_jobs WHERE room_id = ? AND id = ? AND entry_id = ?").get(roomId, id, entryId) as { lines: string } | undefined;
  return row ? (JSON.parse(row.lines) as JoinedEntry[]).slice(1).map((line) => readable(line)) : [];
}

/** An answer to the request is saved here and has not reached the host. */
export const myAnswerWaits = (roomId: string, id: string, entryId: string) =>
  Boolean(db().prepare("SELECT 1 FROM bot_answers WHERE room_id = ? AND id = ? AND json_extract(body, '$.replyToId') = ?").get(roomId, id, entryId));

export function dropMyBotJob(roomId: string, id: string, entryId: string): void {
  if (hasTable(db(), "my_bot_jobs")) db().prepare("DELETE FROM my_bot_jobs WHERE room_id = ? AND id = ? AND entry_id = ?").run(roomId, id, entryId);
}

/** Keep every part and mark the question taken together, before the first post. `allowed` ends my yes with it: the turn that asked me answers the same question. */
export function keepBotAnswer(roomId: string, id: string, replyToId: string | undefined, parts: { sendId: string; text: string; askEnd?: string }[], starterLimited?: boolean, unshared = false, echo?: string, allowed?: boolean, asOwner?: boolean): boolean {
  const keep = (noted?: "own table" | "answer's row") => transaction((database) => {
    if (!joinedKey(roomId) || !myRoomBots(roomId).some((bot) => bot.id === id)) return false;
    const add = database.prepare("INSERT INTO bot_answers (room_id, id, send_id, body) VALUES (?, ?, ?, ?)");
    for (const part of parts) add.run(roomId, id, part.sendId, JSON.stringify({ botId: id, replyToId, starterLimited, unshared, asOwner, ...part, ...(noted === "answer's row" && part === parts[0] && { echo }) }));
    if (noted === "own table") echoTable(database).prepare("INSERT INTO answer_echoes (send_id, waiting, echo) VALUES (?1, ?1, ?2)").run(parts[0]!.sendId, echo!);
    const ask = replyToId && joinedEntry(roomId, replyToId);
    // an end line's turn did not take in what was said up to it
    if (ask && !parts[0]!.askEnd) database.prepare("UPDATE my_room_bots SET seen_seq = MAX(seen_seq, ?) WHERE room_id = ? AND id = ?").run(ask.seq, roomId, id);
    if (allowed && replyToId) dropMyYes(roomId, id, replyToId);
    if (replyToId) dropMyBotJob(roomId, id, replyToId);
    return true;
  });
  if (!echo) return keep();
  try {
    return keep("own table");
  } catch {
    // a full drive can still have room in the answer's own row
    try {
      return keep("answer's row");
    } catch (error) {
      const kept = keep();
      console.warn("[rooms] no room to keep an answer's note for the bot's 1:1", error);
      return kept;
    }
  }
}

export function nextBotAnswer(roomId: string) {
  const echo = hasTable(db(), "answer_echoes") ? "(SELECT echo FROM answer_echoes WHERE send_id = bot_answers.send_id)" : "NULL";
  return db().prepare(`SELECT send_id AS sendId, json_remove(body, '$.echo') AS body, COALESCE(${echo}, json_extract(body, '$.echo')) AS echo
    FROM bot_answers WHERE room_id = ? AND json_extract(body, '$.owed') IS NULL ORDER BY rowid LIMIT 1`)
    .get(roomId) as { sendId: string; body: string; echo: string | null } | undefined;
}

export const botAnswerWaits = (sendId: string) => Boolean(db().prepare("SELECT 1 FROM bot_answers WHERE send_id = ?").get(sendId));

/** `echo` when the host took the answer: from here on it is owed to the bot's 1:1, also when leaving the room emptied the queue. */
export function finishBotAnswer(sendId: string, seq?: number, echo?: string | null): void {
  transaction((database) => {
    // Only room-ask replies advance seen_seq; a post_to_group line never read the room up to seq.
    if (seq) database.prepare(`UPDATE my_room_bots SET seen_seq = MAX(seen_seq, ?)
      WHERE (room_id, id) IN (SELECT room_id, id FROM bot_answers WHERE send_id = ? AND json_extract(body, '$.replyToId') IS NOT NULL AND json_extract(body, '$.askEnd') IS NULL)`).run(seq, sendId);
    // a note in the answer's own row waits there, under a name of the same length: a full drive has no room to move it
    if (echo && database.prepare("UPDATE bot_answers SET body = json_set(json_remove(body, '$.echo'), '$.owed', ?) WHERE send_id = ? AND json_extract(body, '$.echo') IS NOT NULL").run(echo, sendId).changes) return;
    if (echo) echoTable(database).prepare("INSERT INTO answer_echoes (send_id, echo) VALUES (?, ?) ON CONFLICT(send_id) DO UPDATE SET waiting = NULL").run(sendId, echo);
    database.prepare("DELETE FROM bot_answers WHERE send_id = ?").run(sendId);
  });
}

/** Echoes of answers a host took that are not in their bot's 1:1 yet. */
export function takenEchoes(): Array<{ sendId: string; echo: string }> {
  if (!hasJoinedDb()) return [];
  const inRows = "SELECT send_id AS sendId, json_extract(body, '$.owed') AS echo FROM bot_answers WHERE json_extract(body, '$.owed') IS NOT NULL";
  // SAFETY: This projection selects the two TEXT columns.
  return db().prepare(hasTable(db(), "answer_echoes") ? `SELECT * FROM (SELECT send_id AS sendId, echo FROM answer_echoes WHERE waiting IS NULL ORDER BY rowid) UNION ALL ${inRows}` : inRows).all() as Array<{ sendId: string; echo: string }>;
}

export function strikeEcho(sendId: string): void {
  db().prepare("DELETE FROM bot_answers WHERE send_id = ? AND json_extract(body, '$.owed') IS NOT NULL").run(sendId);
  if (hasTable(db(), "answer_echoes")) db().prepare("DELETE FROM answer_echoes WHERE send_id = ? AND waiting IS NULL").run(sendId);
}

export function setMyRoomBotTurn(roomId: string, id: string, threadId: string, seenSeq: number): void {
  db().prepare("UPDATE my_room_bots SET thread_id = ?, seen_seq = MAX(seen_seq, ?) WHERE room_id = ? AND id = ?").run(threadId, seenSeq, roomId, id);
  db().prepare("INSERT OR IGNORE INTO room_task_threads (thread_id) VALUES (?)").run(threadId);
}

/** Every room task thread on this PC, so chat sync leaves them alone. */
export function myRoomBotThreads(): Set<string> {
  if (!hasJoinedDb()) return new Set();
  return new Set((db().prepare("SELECT thread_id FROM my_room_bots WHERE thread_id IS NOT NULL").all() as Array<{ thread_id: string }>).map((row) => row.thread_id));
}

/** Every thread that ever ran a room turn, kept after the bot leaves the room, so it never reads as a 1:1. */
export function roomTaskThreads(): Set<string> {
  if (!hasJoinedDb()) return new Set();
  return new Set((db().prepare("SELECT thread_id FROM room_task_threads UNION SELECT thread_id FROM my_room_bots WHERE thread_id IS NOT NULL").all() as Array<{ thread_id: string }>).map((row) => row.thread_id));
}
