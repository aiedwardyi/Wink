// joined.db: team rooms this PC joined on someone else's PC. Never groups, so
// no bot, routine or continuation here sees host content, except this PC's own
// bot in the room, and only when this PC's person asks it. The guest key lives
// only in this file and is dropped once the room ends.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { RoomModel } from "../../shared/room-model.ts";
import type { RoomRule } from "../../shared/room-routing.ts";
import { DATA_DIR } from "../config.ts";

export interface JoinedEntry {
  seq: number;
  id: string;
  at: number;
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  seat?: string;
  text: string;
  replyToId?: string;
  turnRootId?: string;
  /** Every request a host bot's line answers; an older host sends none. */
  requestIds?: string[];
  files?: JoinedFile[];
  /** From a host that shows an unshared file by name; an older host sends none. */
  typed?: string;
  /** An ask's line that ended it without an answer; an older host sends none. */
  askEnd?: "failed" | "cancelled";
  /** Beside askEnd: who stopped it, or why it failed. */
  askWhy?: string;
  /** `by` as the door sends it: "host", "person:<id>" or "bot:<id>". */
  reactions?: JoinedMark[];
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
  me: { id: string; name: string; host?: true; pinned?: boolean };
  hostSeats?: string[];
  botSyncIds?: Record<string, string>;
  /** Settings photo versions; absent from an older host. */
  hostPhoto?: string;
  /** `works` is the host's "Can make bots work" switch; absent from an older host. */
  people: Array<{ id: string; name: string; works?: boolean; photo?: string }>;
  /** `model`: each bot's engine and model name; absent from an older host or PC. */
  bots: Array<{ id: string; name: string; color: string; mascotStyle?: string; model?: RoomModel }>;
  /** Only from a host that takes teammates' bots. */
  teamBots?: Array<{ id: string; name: string; color: string; owner: string; portrait?: string; mascotStyle?: string; model?: RoomModel }>;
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
};

const DB_FILE = () => join(DATA_DIR, "joined.db");

let handle: DatabaseSync | null = null;
let handlePath: string | null = null;

function open(): DatabaseSync {
  const file = DB_FILE();
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  const upgrade = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'people_works'").get();
  const unmarked = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'left_rooms'").get();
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
    CREATE TABLE IF NOT EXISTS joined_receipts (
      room_id TEXT NOT NULL,
      receipt TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (room_id, receipt),
      FOREIGN KEY (room_id, seq) REFERENCES entries(room_id, seq) ON DELETE CASCADE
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
    CREATE TABLE IF NOT EXISTS translations (
      room_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      lang TEXT NOT NULL,
      text TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (room_id, entry_id, lang)
    );
    CREATE TRIGGER IF NOT EXISTS joined_translations_delete AFTER DELETE ON joined
    BEGIN DELETE FROM translations WHERE room_id = OLD.room_id; END;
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

const COLUMNS = "room_id, relay_host, person_id, person_name, status, state, joined_at";

const rowToRoom = (row: RoomRow): JoinedRoom => {
  const state = row.state ? ({ bots: [], ...JSON.parse(row.state) } as JoinedState) : null;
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
    database.prepare("DELETE FROM entries WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM room_reads WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM sent_names WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM deleted_counts WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM translations WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM reactions WHERE room_id = ?").run(roomId);
    database.prepare("DELETE FROM left_rooms WHERE room_id = ?").run(roomId);
    // The host keeps a returning person's bots, so this PC keeps its record of them.
    const before = database.prepare("SELECT person_id FROM joined WHERE room_id = ?").get(roomId) as { person_id: string } | undefined;
    if (before?.person_id !== me.id) {
      database.prepare("DELETE FROM my_room_bots WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM people_works WHERE room_id = ?").run(roomId);
    }
    database.prepare(`
      INSERT OR REPLACE INTO joined (room_id, relay_host, person_id, person_name, key, status, state, version, cursor, joined_at)
      VALUES (?, ?, ?, ?, ?, 'joined', NULL, 0, 0, ?)
    `).run(roomId, relayHost, me.id, me.name, key, joinedAt);
    if (code) database.prepare("INSERT OR REPLACE INTO joined_codes (room_id, code) VALUES (?, ?)").run(roomId, code);
  });
  return { roomId, relayHost, me, status: "joined", state: null, joinedAt };
}

export function joinedRooms(): JoinedRoom[] {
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

/** A page can lose the reply even though this PC already has the accepted line. */
export function joinedReceipt(roomId: string, body: string): JoinedEntry | null {
  const row = db().prepare("SELECT body FROM joined_receipts JOIN entries USING(room_id, seq) WHERE room_id = ? AND receipt = ?")
    .get(roomId, receiptOf(body)) as { body: string } | undefined;
  return row ? JSON.parse(row.body) as JoinedEntry : null;
}

/** Same-seq entries are kept as held. Only snapshot and stream move `cursor`: a send reply can be ahead of unseen entries. */
export function addJoinedEntries(roomId: string, entries: readonly JoinedEntry[], cursor?: number, sentBody?: string): number {
  return transaction((database) => {
    const insert = database.prepare("INSERT OR IGNORE INTO entries (room_id, seq, body) VALUES (?, ?, ?)");
    let added = 0;
    for (const entry of entries) added += Number(insert.run(roomId, entry.seq, JSON.stringify(entry)).changes);
    if (sentBody && entries.length === 1) database.prepare("INSERT OR IGNORE INTO joined_receipts (room_id, receipt, seq) VALUES (?, ?, ?)").run(roomId, receiptOf(sentBody), entries[0]!.seq);
    if (cursor !== undefined) database.prepare("UPDATE joined SET cursor = MAX(cursor, ?) WHERE room_id = ?").run(cursor, roomId);
    return added;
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
    let changed = 0;
    for (const row of rows) {
      const entry = JSON.parse(row.body) as JoinedEntry;
      if (!entry.files?.some((file) => gone.has(file.id) && !file.deleted)) continue;
      update.run(JSON.stringify({ ...entry, files: entry.files.map((file) => (gone.has(file.id) ? { ...file, deleted: true } : file)) }), roomId, row.seq);
      changed += 1;
    }
    return changed;
  });
}

/** Drops the local copy, so the next connect starts from a snapshot. Translations stay: an entry id never changes text. */
export function resetJoined(roomId: string): void {
  transaction((database) => {
    database.prepare("DELETE FROM entries WHERE room_id = ?").run(roomId);
    database.prepare("UPDATE joined SET state = NULL, version = 0, cursor = 0 WHERE room_id = ?").run(roomId);
  });
}

/** The newest `limit` entries below `before`, oldest first, each with its reactions. */
export function joinedEntries(roomId: string, limit: number, before = Number.MAX_SAFE_INTEGER): JoinedEntry[] {
  const rows = db().prepare(`
    SELECT entries.body, reactions.marks FROM entries
    LEFT JOIN reactions ON reactions.room_id = entries.room_id AND reactions.entry_id = json_extract(entries.body, '$.id')
    WHERE entries.room_id = ? AND entries.seq < ? ORDER BY entries.seq DESC LIMIT ?
  `).all(roomId, before, limit) as Array<{ body: string; marks: string | null }>;
  return rows.reverse().map((row) => {
    const entry = botLine(JSON.parse(row.body) as JoinedEntry);
    return row.marks ? { ...entry, reactions: JSON.parse(row.marks) as JoinedMark[] } : entry;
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

export function readJoined(roomId: string, seq: number): boolean {
  return db().prepare(`
    INSERT INTO room_reads (room_id, seq) VALUES (?, ?)
    ON CONFLICT(room_id) DO UPDATE SET seq = excluded.seq WHERE excluded.seq > room_reads.seq
  `).run(roomId, seq).changes > 0;
}

export function joinedEntry(roomId: string, entryId: string): JoinedEntry | null {
  const row = db().prepare("SELECT body FROM entries WHERE room_id = ? AND json_extract(body, '$.id') = ? LIMIT 1")
    .get(roomId, entryId) as { body: string } | undefined;
  return row ? JSON.parse(row.body) as JoinedEntry : null;
}

export function joinedBotReplies(roomId: string, botId: string, after: number): JoinedEntry[] {
  const rows = db().prepare(`SELECT body FROM entries WHERE room_id = ? AND seq > ?
    AND json_extract(body, '$.author.kind') = 'bot' AND json_extract(body, '$.author.id') = ?`)
    .all(roomId, after, botId) as Array<{ body: string }>;
  return rows.map((row) => JSON.parse(row.body) as JoinedEntry);
}

export function joinedTranslation(roomId: string, entryId: string, lang: string): string | undefined {
  return (db().prepare("SELECT text FROM translations WHERE room_id = ? AND entry_id = ? AND lang = ?")
    .get(roomId, entryId, lang) as { text: string } | undefined)?.text;
}

export function saveJoinedTranslation(roomId: string, entryId: string, lang: string, text: string): void {
  db().prepare("INSERT OR IGNORE INTO translations (room_id, entry_id, lang, text, at) VALUES (?, ?, ?, ?, ?)")
    .run(roomId, entryId, lang, text, Date.now());
}

/** A file some held entry of this room carries; nothing else can be fetched. */
export function joinedFile(roomId: string, fileId: string): JoinedFile | null {
  const row = db().prepare(`
    SELECT file.value AS file FROM entry_files AS ref
    CROSS JOIN entries ON entries.room_id = ref.room_id AND entries.seq = ref.seq
    JOIN json_each(entries.body, '$.files') AS file
    WHERE ref.room_id = ? AND ref.file_id = ? AND json_extract(file.value, '$.id') = ref.file_id LIMIT 1
  `).get(roomId, fileId) as { file: string } | undefined;
  const file = row ? (JSON.parse(row.file) as JoinedFile) : null;
  return file?.deleted ? null : file;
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
      const fillsRoster = !held.bots || (!held.teamBots && state.teamBots) || (!held.botSyncIds && state.botSyncIds);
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
    return changed;
  });
}

/** Read-only from here on; the key is gone. A leave is the user's own, so it outlives Remove. */
export function endJoined(roomId: string, status: "removed" | "left"): boolean {
  return transaction((database) => {
    const ended = database.prepare("UPDATE joined SET status = ?, key = NULL WHERE room_id = ? AND status = 'joined'").run(status, roomId).changes > 0;
    if (ended) database.prepare("DELETE FROM bot_answers WHERE room_id = ?").run(roomId);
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
  return transaction((database) => {
    const removed = database.prepare("DELETE FROM joined WHERE room_id = ? AND status != 'joined'").run(roomId).changes > 0;
    if (removed) {
      database.prepare("DELETE FROM entries WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM room_reads WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM joined_codes WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM sent_names WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM deleted_counts WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM reactions WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM my_room_bots WHERE room_id = ?").run(roomId);
      database.prepare("DELETE FROM people_works WHERE room_id = ?").run(roomId);
    }
    return removed;
  });
}

/** Who may make this PC's bots work in the room: "host" or a person id. */
export function joinedWorks(roomId: string): Set<string> {
  return new Set((db().prepare("SELECT person_id FROM people_works WHERE room_id = ? AND works = 1").all(roomId) as Array<{ person_id: string }>).map((row) => row.person_id));
}

/** This PC's "Can make bots work" switch for the host or someone else in the room. */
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

export function saveMyRoomBot(roomId: string, id: string, botId: string): void {
  db().prepare("INSERT OR REPLACE INTO my_room_bots (room_id, id, bot_id) VALUES (?, ?, ?)").run(roomId, id, botId);
}

export function dropMyRoomBot(roomId: string, id: string): void {
  db().prepare("DELETE FROM my_room_bots WHERE room_id = ? AND id = ?").run(roomId, id);
}

/** Keep every part and mark the question taken together, before the first post. */
export function keepBotAnswer(roomId: string, id: string, replyToId: string | undefined, parts: { sendId: string; text: string }[], starterLimited?: boolean): boolean {
  return transaction((database) => {
    if (!joinedKey(roomId) || !myRoomBots(roomId).some((bot) => bot.id === id)) return false;
    const add = database.prepare("INSERT INTO bot_answers (room_id, id, send_id, body) VALUES (?, ?, ?, ?)");
    for (const part of parts) add.run(roomId, id, part.sendId, JSON.stringify({ botId: id, replyToId, starterLimited, ...part }));
    const ask = replyToId && joinedEntry(roomId, replyToId);
    if (ask) database.prepare("UPDATE my_room_bots SET seen_seq = MAX(seen_seq, ?) WHERE room_id = ? AND id = ?").run(ask.seq, roomId, id);
    return true;
  });
}

export function nextBotAnswer(roomId: string) {
  return db().prepare("SELECT send_id AS sendId, body FROM bot_answers WHERE room_id = ? ORDER BY rowid LIMIT 1")
    .get(roomId) as { sendId: string; body: string } | undefined;
}

export function finishBotAnswer(sendId: string, seq?: number): void {
  transaction((database) => {
    // Only room-ask replies advance seen_seq; a post_to_group line never read the room up to seq.
    if (seq) database.prepare(`UPDATE my_room_bots SET seen_seq = MAX(seen_seq, ?)
      WHERE (room_id, id) IN (SELECT room_id, id FROM bot_answers WHERE send_id = ? AND json_extract(body, '$.replyToId') IS NOT NULL)`).run(seq, sendId);
    database.prepare("DELETE FROM bot_answers WHERE send_id = ?").run(sendId);
  });
}

export function setMyRoomBotTurn(roomId: string, id: string, threadId: string, seenSeq: number): void {
  db().prepare("UPDATE my_room_bots SET thread_id = ?, seen_seq = MAX(seen_seq, ?) WHERE room_id = ? AND id = ?").run(threadId, seenSeq, roomId, id);
  db().prepare("INSERT OR IGNORE INTO room_task_threads (thread_id) VALUES (?)").run(threadId);
}

/** Every room task thread on this PC, so chat sync leaves them alone. */
export function myRoomBotThreads(): Set<string> {
  return new Set((db().prepare("SELECT thread_id FROM my_room_bots WHERE thread_id IS NOT NULL").all() as Array<{ thread_id: string }>).map((row) => row.thread_id));
}

/** Every thread that ever ran a room turn, kept after the bot leaves the room, so it never reads as a 1:1. */
export function roomTaskThreads(): Set<string> {
  return new Set((db().prepare("SELECT thread_id FROM room_task_threads UNION SELECT thread_id FROM my_room_bots WHERE thread_id IS NOT NULL").all() as Array<{ thread_id: string }>).map((row) => row.thread_id));
}
