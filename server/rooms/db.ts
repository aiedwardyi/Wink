// rooms.db: team rooms this PC hosts, their people and the append-only room
// log. PC-local, never synced or backed up. Opened only once a hosted room
// exists, so a Wink with no team room never creates the file.
import { chmodSync, closeSync, existsSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { AskEnd, AskWhy } from "../../shared/ask-end.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { cleanRoomText, ROOM_TEXT_MAX, roomTextTooLong } from "../../shared/room-routing.ts";
import { isVisitor, type RoomJoin } from "../../shared/visitors.ts";
import { DATA_DIR } from "../config.ts";
import { newId } from "../contracts.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import { failedStops } from "./failed-stops.ts";
import { checkedRoomName, joinerName } from "./names.ts";
import { createTranslationTables, translationStore } from "./translation-store.ts";
import { chainHalted, type RoomStop } from "./turn-root.ts";
import { PINNED_GUEST, readable, sqlMember, sqlVisitor } from "./visitor-lines.ts";

export type RoomGrant = "words" | "work";

export interface RoomAuthor {
  kind: "host" | "person" | "bot";
  id: string;
  name: string;
  /** The person whose own bot this is, on a teammate's PC. */
  owner?: string;
}

export interface RoomRecord {
  id: string;
  name: string;
  createdAt: number;
}

export interface RoomPerson {
  id: string;
  name: string;
  joinedAt: number;
  /** The older per-person switch: on, the host's bots nobody shared or unshared yet work for them. */
  works: boolean;
  guestLinks?: true;
  host?: true;
  /** The version of their Settings photo, when they sent one. */
  photo?: string;
}

/** A picture or file on a room entry; the bytes live in room-files. */
export interface RoomFile {
  id: string;
  name: string;
  type: string;
  bytes: number;
  sha256: string;
  deleted?: boolean;
}

export interface RoomEntry {
  seq: number;
  id: string;
  at: number;
  author: RoomAuthor;
  seat?: string;
  text: string;
  replyToId?: string;
  turnRootId?: string;
  /** Requests that may pass work to the next bot. An empty list marks a read-only turn. */
  requestIds?: string[];
  /** A person's line, including an empty list when nobody was asked. Older lines have no decision. */
  responderIds?: string[];
  askId?: string;
  /** An ask's line that ended it without an answer. */
  askEnd?: AskEnd;
  /** Who stopped it, or why it failed. */
  askWhy?: AskWhy;
  grant?: RoomGrant;
  clean?: boolean;
  files?: RoomFile[];
  /** The words that address anyone, when `text` shows an unshared file by its name or a bot's answer takes several lines. */
  typed?: string;
  /** A bot's line that traces back to a webhook: a bot it wakes shares no linked files. */
  unshared?: boolean;
}

/** `id`: made from the sender's own key, so a line sent twice is found by it. */
export type RoomEntryDraft = Omit<RoomEntry, "seq" | "id" | "at"> & { id?: string };

export { ROOM_TEXT_MAX };

export class RoomError extends Error {
  readonly status: 400 | 404 | 409 | 413;
  constructor(status: 400 | 404 | 409 | 413, message: string) {
    super(message);
    this.status = status;
  }
}

const DB_FILE = () => join(DATA_DIR, "rooms.db");
const withdrawals = failedStops(DB_FILE);

let handle: DatabaseSync | null = null;
let handlePath: string | null = null;

export const hasRoomsDb = () => handle !== null || statSync(DB_FILE(), { throwIfNoEntry: false }) !== undefined;

function open(): DatabaseSync {
  const file = DB_FILE();
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS people (
      room_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      -- retired: every member is a full collaborator; older files keep it NOT NULL
      level TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, id)
    );
    CREATE TABLE IF NOT EXISTS room_host_seats (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      person_id TEXT NOT NULL,
      host_name TEXT NOT NULL,
      PRIMARY KEY (room_id, person_id)
    );
    CREATE TABLE IF NOT EXISTS room_joins (
      room_id TEXT NOT NULL,
      person_id TEXT NOT NULL,
      name TEXT NOT NULL,
      at INTEGER NOT NULL,
      after_seq INTEGER,
      PRIMARY KEY (room_id, person_id)
    );
    CREATE TABLE IF NOT EXISTS log (
      room_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      id TEXT NOT NULL UNIQUE,
      at INTEGER NOT NULL,
      author_kind TEXT NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      text TEXT NOT NULL,
      reply_to_id TEXT,
      ask_id TEXT,
      grant_kind TEXT,
      clean INTEGER,
      files TEXT,
      PRIMARY KEY (room_id, seq)
    );
    CREATE TABLE IF NOT EXISTS unfinished_posts (
      room_id TEXT NOT NULL, person_id TEXT NOT NULL, send_id TEXT NOT NULL,
      entry_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
      PRIMARY KEY (room_id, person_id, send_id)
    );
    CREATE TABLE IF NOT EXISTS room_file_deletions (
      room_id TEXT NOT NULL,
      id TEXT NOT NULL,
      PRIMARY KEY (room_id, id)
    );
    CREATE TRIGGER IF NOT EXISTS log_append_only BEFORE UPDATE ON log
    BEGIN SELECT RAISE(ABORT, 'the room log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS log_no_delete BEFORE DELETE ON log
    BEGIN SELECT RAISE(ABORT, 'the room log is append-only'); END;
  `);
  createTranslationTables(db, "rooms", "id");
  if (!db.prepare("PRAGMA table_info(room_joins)").all().some((column) => column.name === "after_seq")) db.exec("ALTER TABLE room_joins ADD COLUMN after_seq INTEGER");
  for (const table of ["visitor_links", "visitors", "visitor_names"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (table !== "visitor_names" && columns.length && !columns.some((column) => column.name === "after_join")) db.exec(`ALTER TABLE ${table} ADD COLUMN after_join INTEGER NOT NULL DEFAULT 0`);
    if (columns.length && !columns.some((column) => column.name === "made_by")) db.exec(`ALTER TABLE ${table} ADD COLUMN made_by TEXT`);
  }
  const columns = (db.prepare("PRAGMA table_info(log)").all() as Array<{ name: string }>).map((column) => column.name);
  if (!columns.includes("files")) db.exec("ALTER TABLE log ADD COLUMN files TEXT");
  if (!columns.includes("author_owner")) db.exec("ALTER TABLE log ADD COLUMN author_owner TEXT");
  if (!columns.includes("author_seat")) db.exec("ALTER TABLE log ADD COLUMN author_seat TEXT");
  if (!columns.includes("typed")) db.exec("ALTER TABLE log ADD COLUMN typed TEXT");
  if (!columns.includes("ask_end")) db.exec("ALTER TABLE log ADD COLUMN ask_end TEXT");
  if (!columns.includes("ask_why")) db.exec("ALTER TABLE log ADD COLUMN ask_why TEXT");
  if (!columns.includes("request_ids")) db.exec("ALTER TABLE log ADD COLUMN request_ids TEXT");
  if (!columns.includes("responder_ids")) db.exec("ALTER TABLE log ADD COLUMN responder_ids TEXT");
  if (!columns.includes("unshared")) db.exec("ALTER TABLE log ADD COLUMN unshared INTEGER");
  const peopleColumns = db.prepare("PRAGMA table_info(people)").all().map((column) => String(column.name));
  // DEFAULT 1 keeps everyone already in a room at full power; every join inserts 0.
  if (!peopleColumns.includes("works")) db.exec("ALTER TABLE people ADD COLUMN works INTEGER NOT NULL DEFAULT 1");
  if (!peopleColumns.includes("portrait")) db.exec("ALTER TABLE people ADD COLUMN portrait TEXT");
  if (!peopleColumns.includes("portrait_v")) db.exec("ALTER TABLE people ADD COLUMN portrait_v TEXT");
  // The host's own Settings photo, for the rooms this PC hosts; `source` is the Settings path it was made from.
  db.exec("CREATE TABLE IF NOT EXISTS host_portrait (id INTEGER PRIMARY KEY CHECK (id = 1), source TEXT NOT NULL, portrait TEXT NOT NULL, v TEXT NOT NULL)");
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

/** The open rooms.db handle, for tables kept beside the log in one transaction. */
export const roomsDatabase = (): DatabaseSync => db();

export function closeRoomsDb(): void {
  try {
    handle?.close();
  } catch {}
  handle = null;
  handlePath = null;
}

export function createRoom(name: string): RoomRecord {
  const room = { id: newId(), name, createdAt: Date.now() };
  db().prepare("INSERT INTO rooms (id, name, created_at) VALUES (?, ?, ?)").run(room.id, room.name, room.createdAt);
  return room;
}

export function roomById(id: string): RoomRecord | null {
  const row = db().prepare("SELECT id, name, created_at FROM rooms WHERE id = ?").get(id) as
    | { id: string; name: string; created_at: number }
    | undefined;
  return row ? { id: row.id, name: row.name, createdAt: row.created_at } : null;
}

export function roomHostSeats(roomId: string): string[] {
  return (db().prepare("SELECT person_id FROM room_host_seats WHERE room_id = ? ORDER BY person_id").all(roomId) as Array<{ person_id: string }>).map((row) => row.person_id);
}

/** Inside the seat's transaction. A join occupies a gap without advancing the message cursor. */
export function recordRoomJoin(database: DatabaseSync, roomId: string, person: Pick<RoomPerson, "id" | "name" | "joinedAt">): void {
  database.prepare(`
    INSERT OR IGNORE INTO room_joins (room_id, person_id, name, at, after_seq)
    VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(seq), 0) FROM log WHERE room_id = ?1))
  `).run(roomId, person.id, person.name, person.joinedAt);
}

export function roomJoins(roomId: string): RoomJoin[] {
  const rows = db().prepare(`
    SELECT j.person_id AS personId, j.name, j.at, j.after_seq, l.id AS afterId FROM room_joins j
    LEFT JOIN log l ON l.room_id = j.room_id AND l.seq = j.after_seq
    LEFT JOIN room_host_seats h ON h.room_id = j.room_id AND h.person_id = j.person_id
    WHERE j.room_id = ? AND h.person_id IS NULL ORDER BY j.rowid
  `).all(roomId) as Array<{ personId: string; name: string; at: number; after_seq: number | null; afterId: string | null }>;
  return rows.map(({ personId, name, at, after_seq, afterId }) => ({ personId, name, at, ...(after_seq === null ? {} : { afterId }) }));
}

export function roomPeople(roomId: string, includeHostSeats = false): RoomPerson[] {
  const managers = hasTable(db(), "room_link_managers")
    ? new Set(db().prepare("SELECT person_id FROM room_link_managers WHERE room_id = ?").all(roomId).map((row) => row.person_id))
    : undefined;
  const rows = db().prepare(`
    SELECT p.id, p.name, p.joined_at, p.works, p.portrait_v, h.person_id AS host FROM people p
    LEFT JOIN room_host_seats h ON h.room_id = p.room_id AND h.person_id = p.id
    WHERE p.room_id = ? AND (? OR h.person_id IS NULL) ORDER BY p.joined_at, p.rowid
  `).all(roomId, Number(includeHostSeats)) as Array<{ id: string; name: string; joined_at: number; works: number; portrait_v: string | null; host: string | null }>;
  return rows.map((row) => ({ id: row.id, name: row.name, joinedAt: row.joined_at, works: row.works === 1, ...(managers?.has(row.id) ? { guestLinks: true as const } : {}), ...(row.host ? { host: true as const } : {}), ...(row.portrait_v ? { photo: row.portrait_v } : {}) }));
}

/** A person's own Settings photo, already checked; null clears it. False when nothing changed. */
export function setPersonPortrait(roomId: string, personId: string, portrait: string | null, version: string | null): boolean {
  return db().prepare("UPDATE people SET portrait = ?, portrait_v = ? WHERE room_id = ? AND id = ? AND portrait_v IS NOT ?")
    .run(portrait, version, roomId, personId, version).changes > 0;
}

export function personPortrait(roomId: string, personId: string): string | null {
  const row = db().prepare("SELECT portrait FROM people WHERE room_id = ? AND id = ?").get(roomId, personId) as { portrait: string | null } | undefined;
  return row?.portrait ?? null;
}

/** The host's photo, only while Settings still shows the picture it was made from. */
export function hostPortrait(source: string | undefined): { portrait: string; v: string } | null {
  if (!source) return null;
  const row = db().prepare("SELECT source, portrait, v FROM host_portrait WHERE id = 1").get() as { source: string; portrait: string; v: string } | undefined;
  return row && row.source === source ? { portrait: row.portrait, v: row.v } : null;
}

/** False when nothing changed. */
export function setHostPortrait(source: string, portrait: string, version: string): boolean {
  const row = db().prepare("SELECT source, v FROM host_portrait WHERE id = 1").get() as { source: string; v: string } | undefined;
  if (row?.source === source && row.v === version) return false;
  db().prepare("INSERT INTO host_portrait (id, source, portrait, v) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET source = excluded.source, portrait = excluded.portrait, v = excluded.v").run(source, portrait, version);
  return true;
}

/** Host only: whether this person's requests may make the room's bots work. */
export function setPersonWorks(roomId: string, personId: string, on: boolean): boolean {
  return db().prepare("UPDATE people SET works = ? WHERE room_id = ? AND id = ?").run(Number(on), roomId, personId).changes > 0;
}

export function setPersonGuestLinks(roomId: string, personId: string, on: boolean): boolean {
  const person = roomPeople(roomId).find((each) => each.id === personId);
  if (!person) return false;
  if (Boolean(person.guestLinks) === on) return true;
  const database = makeTable(db(), "room_link_managers", "room_id TEXT NOT NULL, person_id TEXT NOT NULL, PRIMARY KEY (room_id, person_id), FOREIGN KEY (room_id, person_id) REFERENCES people(room_id, id) ON DELETE CASCADE");
  database.prepare(on ? "INSERT INTO room_link_managers VALUES (?, ?)" : "DELETE FROM room_link_managers WHERE room_id = ? AND person_id = ?").run(roomId, personId);
  return true;
}

export function renameRoomPerson(roomId: string, personId: string, value: string, taken: readonly string[]): string {
  const name = joinerName(value, [...taken, ...roomPeople(roomId).filter((person) => person.id !== personId).map((person) => person.name)]);
  db().prepare("UPDATE people SET name = ? WHERE room_id = ? AND id = ?").run(name, roomId, personId);
  return name;
}

/** `taken` is the host's and the bots' names; people are checked here. */
export function addPerson(roomId: string, name: unknown, taken: readonly string[]): RoomPerson {
  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    if (!roomById(roomId)) throw new RoomError(404, "no such room");
    const checked = checkedRoomName(name, [...taken, ...roomPeople(roomId).map((person) => person.name)]);
    if (!checked.ok) throw new RoomError(400, checked.error);
    const person = { id: newId(), name: checked.name, joinedAt: Date.now(), works: false };
    database.prepare("INSERT INTO people (room_id, id, name, level, joined_at, works) VALUES (?, ?, ?, 'member', ?, 0)")
      .run(roomId, person.id, person.name, person.joinedAt);
    database.exec("COMMIT");
    return person;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

type LogRow = {
  seq: number; id: string; at: number; author_kind: RoomAuthor["kind"]; author_id: string; author_name: string; text: string;
  reply_to_id: string | null; ask_id: string | null; grant_kind: RoomGrant | null; clean: number | null; files: string | null; author_owner: string | null;
  host_name?: string | null;
  author_seat: string | null;
  typed: string | null;
  ask_end: AskEnd | null;
  ask_why: AskWhy | null;
  request_ids: string | null;
  responder_ids: string | null;
  unshared: number | null;
};

const LOG_COLUMNS = "seq, id, at, author_kind, author_id, author_name, text, reply_to_id, ask_id, grant_kind, clean, files, author_owner, author_seat, typed, ask_end, ask_why, request_ids, responder_ids, unshared";
const READ_LOG_COLUMNS = `${LOG_COLUMNS}, (SELECT host_name FROM room_host_seats WHERE room_id = log.room_id AND person_id = log.author_id AND log.author_kind = 'person') AS host_name`;

// An unquoted host bot answer uses the existing reply link with no ask or clean quote.
const turnLink = (row: LogRow) => row.author_kind === "bot" && !row.ask_id && row.clean === 0;

let answerOf: ((roomId: string, entryId: string, text: string) => string) | null = null;
/** Older versions wrote an answer into the log with its private question; the log never changes, so every read cuts it. */
export function readAnswersWith(read: typeof answerOf): void {
  answerOf = read;
}

function lineText(row: LogRow): string {
  if (!answerOf || row.author_kind === "bot" || !row.text.startsWith("Re: “")) return row.text;
  const { room_id } = db().prepare("SELECT room_id FROM log WHERE id = ?").get(row.id) as { room_id: string };
  return answerOf(room_id, row.id, row.text);
}

const wholeLine = (row: LogRow): RoomEntry => ({
  seq: row.seq,
  id: row.id,
  at: row.at,
  author: row.host_name ? { kind: "host", id: "host", name: row.host_name } : { kind: row.author_kind, id: row.author_id, name: row.author_name, ...(row.author_owner ? { owner: row.author_owner } : {}) },
  ...(row.host_name ? { seat: row.author_id } : row.author_seat ? { seat: row.author_seat } : {}),
  text: lineText(row),
  ...(row.reply_to_id ? turnLink(row) ? { turnRootId: row.reply_to_id } : { replyToId: row.reply_to_id } : {}),
  ...(row.request_ids ? { requestIds: JSON.parse(row.request_ids) as string[] } : {}),
  ...(row.responder_ids ? { responderIds: JSON.parse(row.responder_ids) as string[] } : {}),
  ...(row.ask_id ? { askId: row.ask_id } : {}),
  ...(row.ask_end ? { askEnd: row.ask_end } : {}),
  ...(row.ask_end && row.ask_why ? { askWhy: row.ask_why } : {}),
  ...(row.grant_kind ? { grant: row.grant_kind } : {}),
  ...(row.clean === null ? {} : { clean: row.clean === 1 }),
  ...(row.files ? { files: (JSON.parse(row.files) as RoomFile[]).map((file) => ({
    ...file,
    ...(db().prepare("SELECT 1 FROM room_file_deletions WHERE id = ? AND room_id = (SELECT room_id FROM log WHERE id = ?)").get(file.id, row.id) ? { deleted: true } : {}),
  })) } : {}),
  ...(row.typed === null ? {} : { typed: row.typed }),
  ...(row.unshared ? { unshared: true } : {}),
});

const rowToEntry = (row: LogRow): RoomEntry => readable(wholeLine(row));

/** A guest's line with its words, for a person's eyes: a screen, a teammate's PC, a guest's own page. Null for any other line. */
export function visitorLine(id: string): RoomEntry | null {
  const row = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE id = ?`).get(id) as LogRow | undefined;
  return row && isVisitor({ kind: row.author_kind, id: row.author_id }) ? wholeLine(row) : null;
}

/** Any line, a guest's with its words. */
export const openLine = (entry: RoomEntry): RoomEntry => (isVisitor(entry.author) ? visitorLine(entry.id) ?? entry : entry);

export function roomEntry(roomId: string, id: string): RoomEntry | null {
  const row = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND id = ?`).get(roomId, id) as LogRow | undefined;
  return row ? rowToEntry(row) : null;
}

export function roomEntriesById(roomId: string, ids: readonly string[]): Map<string, RoomEntry> {
  const rows = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND id IN (SELECT value FROM json_each(?))`).all(roomId, JSON.stringify(ids)) as LogRow[];
  return new Map(rows.map((row) => [row.id, rowToEntry(row)]));
}

export function roomBotReplies(roomId: string, botId: string, after: number): RoomEntry[] {
  const rows = db().prepare(`SELECT ${LOG_COLUMNS} FROM log
    WHERE room_id = ? AND seq > ? AND author_kind = 'bot' AND author_id = ? AND reply_to_id IS NOT NULL`)
    .all(roomId, after, botId) as LogRow[];
  return rows.map(rowToEntry);
}

/** The newest line after `after` that is older than `at`; `after` when there is none. */
export function roomSeqBefore(roomId: string, after: number, at: number): number {
  const row = db().prepare("SELECT seq FROM log WHERE room_id = ? AND seq > ? AND at < ? ORDER BY seq DESC LIMIT 1").get(roomId, after, at) as { seq: number } | undefined;
  return row?.seq ?? after;
}

export function roomBotLastSeq(roomId: string, botId: string): number {
  const row = db().prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM log WHERE room_id = ? AND author_kind = 'bot' AND author_id = ?").get(roomId, botId) as { seq: number };
  return row.seq;
}

export function roomBotEntries(roomId: string, botId: string, after: number): RoomEntry[] {
  // SAFETY: LOG_COLUMNS names every LogRow column.
  const rows = db().prepare(`SELECT ${LOG_COLUMNS} FROM log
    WHERE room_id = ? AND seq > ? AND author_kind = 'bot' AND author_id = ? ORDER BY seq`)
    .all(roomId, after, botId) as LogRow[];
  return rows.map(rowToEntry);
}

/** What a person's bot names as its request: the newest line they wrote, the host's from any of their PCs when no id is given. */
export function ownerRequest(roomId: string, personId?: string): string[] | undefined {
  const row = db().prepare(`SELECT id FROM log WHERE room_id = ?1 AND CASE WHEN ?2 IS NOT NULL THEN author_kind = 'person' AND author_id = ?2
    ELSE (author_kind = 'host' AND author_seat IS NULL) OR (author_kind <> 'bot' AND COALESCE(author_seat, author_id) IN (SELECT person_id FROM room_host_seats WHERE room_id = ?1))
    END ORDER BY seq DESC LIMIT 1`).get(roomId, personId ?? null) as { id: string } | undefined;
  return row && [row.id];
}

const NOTICE_CHARS = 300;

/** A pinned line's text rides in every state push, so only a preview; the line itself has the rest. */
export const noticeText = (text: string): string =>
  text.length > NOTICE_CHARS ? `${text.slice(0, NOTICE_CHARS).replace(/[\uD800-\uDBFF]$/, "")}…` : text;

export const pinnedText = (entry: RoomEntry): string => (isVisitor(entry.author) ? PINNED_GUEST : noticeText(entry.text));

export const roomTranslations = translationStore(db);

const BY_MEMBER = sqlMember("author_kind", "author_id");

export function lastRoomPersonLine(roomId: string): { id: string; seq: number } | undefined {
  return db().prepare(`SELECT id, seq FROM log WHERE room_id = ? AND ${BY_MEMBER} ORDER BY seq DESC LIMIT 1`)
    .get(roomId) as { id: string; seq: number } | undefined;
}

/** The newest `limit` entries, oldest first. */
export function recentRoomEntries(roomId: string, limit: number, before = Number.MAX_SAFE_INTEGER): RoomEntry[] {
  const rows = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(roomId, before, limit) as LogRow[];
  return rows.reverse().map(rowToEntry);
}

/** The newest `limit` lines of the team: guests can write as many as they like and push none of them out. */
export function recentTeamEntries(roomId: string, limit: number, before = Number.MAX_SAFE_INTEGER): RoomEntry[] {
  const rows = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND seq < ? AND NOT ${sqlVisitor("author_kind", "author_id")} ORDER BY seq DESC LIMIT ?`).all(roomId, before, limit) as LogRow[];
  return rows.reverse().map(rowToEntry);
}

/** Entries after `after`, oldest first, at most `limit`. */
export function roomEntriesAfter(roomId: string, after: number, limit: number): RoomEntry[] {
  const rows = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?`).all(roomId, after, limit) as LogRow[];
  return rows.map(rowToEntry);
}

/** File-bearing lines, including a bot's linked pictures and a guest's attachments. */
export function* roomMediaEntries(roomId: string, since: number, before: number, linked: string[]) {
  const rows = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND seq >= ? AND seq < ?
    AND (files IS NOT NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY seq DESC`);
  for (const row of rows.iterate(roomId, since, before, JSON.stringify(linked))) yield wholeLine(row as LogRow);
}

/** The lines from `from` on that carry this file, a guest's too, for a guest who asks for it. */
export function roomEntriesWithFile(roomId: string, fileId: string, from: number): RoomEntry[] {
  const rows = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND seq >= ? AND instr(files, ?) ORDER BY seq`).all(roomId, from, fileId) as LogRow[];
  // a file's name can hold another file's id
  return rows.map(wholeLine).filter((entry) => entry.files!.some((file) => file.id === fileId));
}

/** Lines that can wake a bot, no older than `since`: with a tag, or a member's reply. */
export function roomCallsAfter(roomId: string, after: number, through: number, since: number, limit: number): RoomEntry[] {
  const rows = db().prepare(`SELECT ${READ_LOG_COLUMNS} FROM log WHERE room_id = ? AND seq > ? AND seq <= ? AND at >= ?
    AND (instr(COALESCE(typed, text), '@') OR (${BY_MEMBER} AND reply_to_id IS NOT NULL)) ORDER BY seq LIMIT ?`).all(roomId, after, through, since, limit) as LogRow[];
  return rows.map(rowToEntry);
}

/** Keeps the newest line the room's Stop was pressed at. */
export function stopRoom(roomId: string, seq: number, by?: string): void {
  const database = db();
  try {
    if (by) {
      makeTable(database, "room_person_stops", "room_id TEXT NOT NULL, person_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (room_id, person_id)")
        .prepare("INSERT OR REPLACE INTO room_person_stops VALUES (?, ?, ?)").run(roomId, by, seq);
    } else {
      makeTable(database, "room_stops", "room_id TEXT PRIMARY KEY, seq INTEGER NOT NULL")
        .prepare("INSERT OR REPLACE INTO room_stops (room_id, seq) VALUES (?, ?)").run(roomId, seq);
    }
  } catch (error) {
    withdrawals.keep(database, roomId, by ?? "host", seq);
    throw error;
  }
  if (!hasTable(database, "host_line_jobs")) return;
  const jobs = database.prepare("SELECT DISTINCT entry_id FROM host_line_jobs WHERE room_id = ? AND seq <= ?").all(roomId, seq);
  for (const job of jobs) {
    const entry = roomEntry(roomId, String(job.entry_id));
    if (entry && chainHalted(entry, { seq, by }, id => roomEntry(roomId, id))) {
      database.prepare("DELETE FROM host_line_jobs WHERE room_id = ? AND entry_id = ?").run(roomId, entry.id);
    }
  }
}

export function roomStops(roomId: string): RoomStop[] {
  const database = db();
  const stops = new Map<string, number>();
  if (hasTable(database, "room_person_stops")) {
    for (const row of database.prepare("SELECT person_id, seq FROM room_person_stops WHERE room_id = ?").all(roomId)) {
      stops.set(String(row.person_id), Number(row.seq));
    }
  }
  withdrawals.merge(database, roomId, stops);
  const host = roomStop(roomId, stops.get("host"));
  stops.delete("host");
  const others = [...stops].map(([by, seq]) => ({ by, seq }));
  return host ? [host, ...others] : others;
}

function roomStop(roomId: string, pending?: number): RoomStop | undefined {
  const row = hasTable(db(), "room_stops") && db().prepare(`SELECT seq, (SELECT MIN(seq) FROM log WHERE room_id = room_stops.room_id AND seq > room_stops.seq AND ${BY_MEMBER}) AS until
    FROM room_stops WHERE room_id = ?`).get(roomId) as { seq: number; until: number | null } | undefined;
  if (row && (pending === undefined || row.seq >= pending)) return { seq: row.seq, ...(row.until === null ? {} : { until: row.until }) };
  if (pending === undefined) return undefined;
  const until = db().prepare(`SELECT MIN(seq) AS until FROM log WHERE room_id = ? AND seq > ? AND ${BY_MEMBER}`).get(roomId, pending)!.until;
  return until === null ? { seq: pending } : { seq: pending, until: Number(until) };
}

const ATTACHED = /<attached-/i;

/** The text exactly as committed: what every reader of the room sees. */
export function committedRoomText(author: RoomAuthor["kind"], text: string): string {
  const clean = cleanRoomText(text);
  if (author !== "bot") {
    if (ATTACHED.test(clean)) throw new RoomError(400, "team rooms don't take attachments");
    return clean.slice(0, ROOM_TEXT_MAX);
  }
  // Mask before the cap, so the cut can never leave half a secret unmasked.
  return botRoomText(clean).slice(0, ROOM_TEXT_MAX);
}

/** All of a bot's words, however long, as the room may show them. */
export const botRoomText = (text: string) => redactSecretsInText(cleanRoomText(text).replace(/<(attached-)/gi, "[$1"));

/** A host's or person's new line is never cut. */
export function checkRoomText(text: string): void {
  if (roomTextTooLong(text)) throw Object.assign(new RoomError(413, "too large"), { code: "ROOM_TEXT" });
}

/** Hosts cut a person's line at 4,000 before ROOM_TEXT_MAX, so a retry of one still finds its entry. */
const OLDER_TEXT_MAX = 4_000;
export function committedAs(entryText: string, text: string): boolean {
  const sent = committedRoomText("person", text);
  return entryText === sent || (entryText.length === OLDER_TEXT_MAX && sent.startsWith(entryText));
}

/** Pictures go into the log before the answer. Both use the same requests from dispatch. */
export const runningRequests = new Map<string, { ids: string[]; head: number }>();

/** The only insert into the room log. Entries are never updated. `at` is set only for carried history. */
export function appendRoomEntry(roomId: string, draft: RoomEntryDraft, at = Date.now()): RoomEntry {
  if (draft.author.kind !== "bot") checkRoomText(draft.text);
  const text = committedRoomText(draft.seat ? "person" : draft.author.kind, draft.text);
  if (!text && !draft.files?.length) throw new RoomError(400, "message is empty");
  if (!roomById(roomId)) throw new RoomError(404, "no such room");
  const parentId = draft.turnRootId ?? draft.replyToId;
  const requests = draft.requestIds ?? (draft.askId && draft.files?.length ? runningRequests.get(draft.askId)?.ids : undefined);
  if (parentId !== undefined && !roomEntry(roomId, parentId)) throw new RoomError(404, "no such message in this room");
  const row = db().prepare(`
    INSERT INTO log (room_id, seq, id, at, author_kind, author_id, author_name, text, reply_to_id, ask_id, grant_kind, clean, files, author_owner, author_seat, typed, ask_end, ask_why, request_ids, responder_ids, unshared)
    VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM log WHERE room_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${LOG_COLUMNS}
  `).get(
    roomId, roomId, draft.id ?? newId(), at, draft.author.kind, draft.author.id, draft.author.name, text,
    parentId ?? null, draft.askId ?? null, draft.grant ?? null, draft.turnRootId ? 0 : draft.clean === undefined ? null : Number(draft.clean),
    draft.files?.length ? JSON.stringify(draft.files) : null, draft.author.owner ?? null, draft.seat ?? null,
    draft.typed === undefined ? null : committedRoomText(draft.seat ? "person" : draft.author.kind, draft.typed),
    draft.askEnd ?? null,
    (draft.askEnd && draft.askWhy) ?? null,
    requests ? JSON.stringify(requests) : null,
    draft.responderIds ? JSON.stringify(draft.responderIds) : null,
    draft.unshared ? 1 : null,
  ) as LogRow;
  return rowToEntry(row);
}
