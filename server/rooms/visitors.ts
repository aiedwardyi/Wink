// Guest links of the groups this PC hosts, and the people who came in by one, in rooms.db beside the log.
// A link stands whole so it can be copied again; a guest's key and joinId only as SHA-256. They work while their row exists.
import { randomBytes, randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { GroupPlan } from "../../shared/group-steps.ts";
import { LINK_CODE_ALPHABET, LINK_CODE_LENGTH } from "../../shared/link-name.ts";
import { GUEST_LINKS_PER_PC, type GuestLinkName } from "../../shared/relay-protocol.ts";
import { steadyNow } from "../../shared/steady-time.ts";
import { friendHelloId, VISITOR_KEY_RE, type RoomJoin } from "../../shared/visitors.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import { mintToken, sameText, sha256 } from "../phone-devices.ts";
import { recordRoomJoin, roomsDatabase, type RoomEntry } from "./db.ts";

export interface Visitor {
  id: string;
  roomId: string;
  name: string;
  /** The first line they may read. */
  since: number;
  /** When their link was made. */
  linkAt: number;
  afterJoin: number;
  joinedAt: number;
  lastAt: number;
}

export interface VisitorLink {
  id: string;
  secret: string;
  madeAt: number;
  /** False once a guest was removed: it takes nobody new. */
  open: boolean;
}

const VISITOR = "id, room_id AS roomId, name, since, after_join AS afterJoin, COALESCE(link_at, joined_at) AS linkAt, joined_at AS joinedAt, last_at AS lastAt";
const SEEN_MS = 60_000;

const timed = new WeakSet<DatabaseSync>();
/** Guests of 1.0.357 were kept without the time of their link, links of 1.0.360 without the press that made them. */
function withLinkTimes(db: DatabaseSync): DatabaseSync {
  if (timed.has(db)) return db;
  if (!db.prepare("PRAGMA table_info(visitors)").all().some((column) => column.name === "link_at")) {
    db.exec("ALTER TABLE visitors ADD COLUMN link_at INTEGER");
    db.exec("UPDATE visitors SET link_at = (SELECT made_at FROM visitor_links l WHERE l.room_id = visitors.room_id AND l.since = visitors.since)");
  }
  if (!db.prepare("PRAGMA table_info(visitor_links)").all().some((column) => column.name === "press")) db.exec("ALTER TABLE visitor_links ADD COLUMN press TEXT");
  timed.add(db);
  return db;
}

/** Undefined while no link was ever made on this PC. */
function held(): DatabaseSync | undefined {
  const db = roomsDatabase();
  return hasTable(db, "visitor_links") ? withLinkTimes(db) : undefined;
}

function tables(): DatabaseSync {
  const db = roomsDatabase();
  makeTable(db, "visitors", "id TEXT PRIMARY KEY, room_id TEXT NOT NULL, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, join_hash TEXT, since INTEGER NOT NULL, after_join INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL, last_at INTEGER NOT NULL, link_at INTEGER, made_by TEXT");
  makeTable(db, "visitor_old_lines", "room_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (room_id, seq)");
  return withLinkTimes(makeTable(db, "visitor_links", "room_id TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, secret TEXT NOT NULL, since INTEGER NOT NULL, after_join INTEGER NOT NULL DEFAULT 0, made_at INTEGER NOT NULL, open INTEGER NOT NULL, made_by TEXT"));
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Makes the group's link, unless one that takes guests is there. A new one starts at the next line. */
export function makeVisitorLink(roomId: string, madeBy?: string, press?: string): void {
  if (visitorLink(roomId)?.open) return;
  tables().prepare(`
    INSERT OR REPLACE INTO visitor_links (room_id, id, secret, since, after_join, made_at, open, made_by, press)
    VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(seq), 0) + 1 FROM log WHERE room_id = ?1),
      (SELECT COALESCE(MAX(rowid), 0) FROM room_joins WHERE room_id = ?1), ?4, 1, ?5, ?6)
  `).run(roomId, randomBytes(9).toString("base64url"), randomBytes(32).toString("base64url"), steadyNow(), madeBy ?? null, press ?? null);
}

/** Only the last press on a start page may close its link again; nobody's once it was copied or asked for elsewhere. */
export function holdVisitorLink(roomId: string, press?: string): void {
  held()?.prepare("UPDATE visitor_links SET press = ? WHERE room_id = ? AND press IS NOT NULL").run(press ?? null, roomId);
}

export const unusedVisitorLink = (roomId: string, press: string): boolean =>
  Boolean(held()?.prepare("SELECT 1 FROM visitor_links WHERE room_id = ?1 AND press = ?2 AND NOT EXISTS (SELECT 1 FROM visitors WHERE room_id = ?1)").get(roomId, press));

export function visitorLink(roomId: string): VisitorLink | null {
  const row = held()?.prepare("SELECT id, secret, made_at, open FROM visitor_links WHERE room_id = ?").get(roomId) as { id: string; secret: string; made_at: number; open: number } | undefined;
  return row ? { id: row.id, secret: row.secret, madeAt: row.made_at, open: row.open === 1 } : null;
}

export function openVisitorWindow(roomId: string) {
  return held()?.prepare("SELECT id, since FROM visitor_links WHERE room_id = ? AND open = 1").get(roomId) as { id: string; since: number } | undefined;
}

export function visitorLinkRoom(id: string, secret: string): { roomId: string; open: boolean } | null {
  const row = held()?.prepare("SELECT room_id, secret, open FROM visitor_links WHERE id = ?").get(id) as { room_id: string; secret: string; open: number } | undefined;
  return row && sameText(sha256(row.secret), sha256(secret)) ? { roomId: row.room_id, open: row.open === 1 } : null;
}

/** Every short address a link ever had, an ended one too: its code still says so, and is no wrong try. */
function names(): DatabaseSync | undefined {
  const db = roomsDatabase();
  return hasTable(db, "visitor_names") ? db : undefined;
}

/** Gives the group's link a short address. The relay may know the tag, the rest of the code stays here. */
export function nameVisitorLink(roomId: string, name: string, tag: string): string | null {
  const db = makeTable(roomsDatabase(), "visitor_names", "name TEXT NOT NULL, code TEXT NOT NULL, room_id TEXT NOT NULL, link_id TEXT NOT NULL, made_by TEXT, ended INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, code)");
  const link = visitorLink(roomId);
  if (!link) return null;
  const held = openLinkNames();
  if (held.length >= GUEST_LINKS_PER_PC && !held.some((each) => each.name === name && each.tag === tag)) return null;
  const add = db.prepare("INSERT OR IGNORE INTO visitor_names (name, code, room_id, link_id, made_by) VALUES (?1, ?2, ?3, ?4, (SELECT made_by FROM visitor_links WHERE id = ?4))");
  for (;;) {
    const code = tag + Array.from({ length: LINK_CODE_LENGTH - tag.length }, () => LINK_CODE_ALPHABET[randomInt(LINK_CODE_ALPHABET.length)]).join("");
    if (add.run(name, code, roomId, link.id).changes) return code;
  }
}

export function unnameVisitorLink(name: string, code: string): void {
  names()?.prepare("DELETE FROM visitor_names WHERE name = ? AND code = ?").run(name, code);
}

export function visitorLinkName(linkId: string): { name: string; code: string } | null {
  return (names()?.prepare("SELECT name, code FROM visitor_names WHERE link_id = ? AND ended = 0").get(linkId) as { name: string; code: string } | undefined) ?? null;
}

/** What the relay is told. A link that takes nobody new stays: the guests inside still come by it. */
export const openLinkNames = (): GuestLinkName[] =>
  (names()?.prepare("SELECT name, substr(code, 1, 2) AS tag FROM visitor_names WHERE ended = 0 GROUP BY 1, 2 ORDER BY MAX(rowid) DESC LIMIT ?").all(GUEST_LINKS_PER_PC) ?? []).map((row) => ({ name: String(row.name), tag: String(row.tag) }));

/** `known`: a code that was right once. */
export function namedLinkRoom(name: string, code: string): { known: boolean; link: { roomId: string; open: boolean } | null } {
  const rows = (names()?.prepare("SELECT code, room_id, link_id, ended FROM visitor_names WHERE name = ?").all(name) ?? []) as Array<{ code: string; room_id: string; link_id: string; ended: number }>;
  const row = rows.find((each) => sameText(sha256(each.code), sha256(code)));
  const link = row && !row.ended ? visitorLink(row.room_id) : null;
  return { known: Boolean(row), link: link && row ? { roomId: row.room_id, open: link.open && link.id === row.link_id } : null };
}

const newKey = () => mintToken("visitor");

/** The key is returned once and never stored. */
export function addVisitor(roomId: string, name: string, joinId?: string): { visitor: Visitor; key: string } {
  const key = newKey();
  const now = Date.now();
  const db = tables();
  return transaction(db, () => {
    const visitor = db.prepare(`
      INSERT INTO visitors (id, room_id, name, key_hash, join_hash, since, after_join, link_at, joined_at, last_at, made_by)
      SELECT ?, room_id, ?, ?, ?, since, after_join, made_at, ?, ?, made_by FROM visitor_links WHERE room_id = ? RETURNING ${VISITOR}
    `).get(`visitor-${randomBytes(16).toString("base64url")}`, name, sha256(key), joinId === undefined ? null : sha256(joinId), now, now, roomId) as unknown as Visitor;
    recordRoomJoin(db, roomId, visitor);
    return { visitor, key };
  });
}

/** The guest an earlier try with this joinId let in; its answer got lost on the way. */
export function visitorByJoin(roomId: string, joinId: string): Visitor | null {
  const hash = sha256(joinId);
  const rows = held()?.prepare("SELECT id, join_hash FROM visitors WHERE room_id = ? AND join_hash IS NOT NULL").all(roomId) as Array<{ id: string; join_hash: string }> | undefined;
  const row = rows?.find((each) => sameText(each.join_hash, hash));
  return row ? visitorById(row.id) : null;
}

/** A new key for the same guest; the old one ends here. */
export function rekeyVisitor(id: string, name: string): { visitor: Visitor; key: string } {
  const key = newKey();
  return { visitor: tables().prepare(`UPDATE visitors SET key_hash = ?, name = ? WHERE id = ? RETURNING ${VISITOR}`).get(sha256(key), name, id) as unknown as Visitor, key };
}

export function visitorByKey(key: string): Visitor | null {
  if (!VISITOR_KEY_RE.test(key)) return null;
  return (held()?.prepare(`SELECT ${VISITOR} FROM visitors WHERE key_hash = ?`).get(sha256(key)) as Visitor | undefined) ?? null;
}

export function visitorById(id: string): Visitor | null {
  return (held()?.prepare(`SELECT ${VISITOR} FROM visitors WHERE id = ?`).get(id) as Visitor | undefined) ?? null;
}

export const roomVisitors = (roomId: string): Visitor[] =>
  (held()?.prepare(`SELECT ${VISITOR} FROM visitors WHERE room_id = ? ORDER BY joined_at, rowid`).all(roomId) ?? []) as unknown as Visitor[];

export function visitorSeen(visitor: Visitor): void {
  const now = Date.now();
  if (now - visitor.lastAt > SEEN_MS) held()?.prepare("UPDATE visitors SET last_at = ? WHERE id = ?").run(now, visitor.id);
}

/** Out by the team: the link goes with them, so they cannot come straight back in. */
export const removeVisitor = (roomId: string, id: string): EndedLinks => visitorGone(roomId, id, true);

export const visitorLeft = (roomId: string, id: string): EndedLinks => visitorGone(roomId, id, false);

function visitorGone(roomId: string, id: string, shut: boolean): EndedLinks {
  const db = held();
  if (!db) return { ids: [] };
  return transaction(db, () => {
    const gone = db.prepare("DELETE FROM visitors WHERE room_id = ? AND id = ?").run(roomId, id).changes > 0;
    if (gone && shut) db.prepare("UPDATE visitor_links SET open = 0 WHERE room_id = ?").run(roomId);
    return { ids: gone ? [id] : [], named: endEmptyNames(db, roomId) };
  });
}

/** An address that takes nobody new ends with the last guest who came before the open link. */
function endEmptyNames(db: DatabaseSync, roomId: string): boolean {
  return hasTable(db, "visitor_names") && db.prepare(`
    WITH now AS (SELECT id, made_at FROM visitor_links WHERE room_id = ?1 AND open = 1)
    UPDATE visitor_names SET ended = 1 WHERE room_id = ?1 AND ended = 0 AND link_id NOT IN (SELECT id FROM now)
      AND NOT EXISTS (SELECT 1 FROM visitors WHERE room_id = ?1 AND COALESCE(link_at, joined_at) IS NOT (SELECT made_at FROM now))
  `).run(roomId).changes > 0;
}

export interface EndedLinks { ids: string[]; link?: boolean; named?: boolean }

/** A replacement link can have a different maker from the one that let a guest in. */
export function endMemberLinks(db: DatabaseSync, roomId: string, personId: string): EndedLinks {
  if (!hasTable(db, "visitor_links")) return { ids: [] };
  const link = db.prepare("DELETE FROM visitor_links WHERE room_id = ? AND made_by = ?").run(roomId, personId).changes > 0;
  const ids = db.prepare("DELETE FROM visitors WHERE room_id = ? AND made_by = ? RETURNING id").all(roomId, personId).map((row) => String(row.id));
  return { ids, link, named: endLinkNames(db, roomId, personId) };
}

function endLinkNames(db: DatabaseSync, roomId: string, personId?: string): boolean {
  return hasTable(db, "visitor_names") && db.prepare("UPDATE visitor_names SET ended = 1 WHERE room_id = ?1 AND ended = 0 AND (?2 IS NULL OR made_by = ?2)").run(roomId, personId ?? null).changes > 0;
}

export function endVisitorLink(roomId: string): void {
  const db = held();
  if (db) transaction(db, () => {
    db.prepare("DELETE FROM visitor_links WHERE room_id = ?").run(roomId);
    db.prepare("DELETE FROM visitors WHERE room_id = ?").run(roomId);
    endLinkNames(db, roomId);
  });
}

/** The first line somebody outside the team reads or could read; undefined while nobody can. */
export function visitorsSince(roomId: string): number | undefined {
  const row = held()?.prepare(`SELECT MIN(since) AS since FROM (
    SELECT since FROM visitor_links WHERE room_id = ?1 AND open = 1 UNION ALL SELECT since FROM visitors WHERE room_id = ?1)`).get(roomId) as { since: number | null } | undefined;
  return row?.since ?? undefined;
}

export const visitorRooms = (): string[] =>
  (held()?.prepare("SELECT room_id FROM visitor_links UNION SELECT room_id FROM visitors").all() ?? []).map((row) => String(row.room_id));

/** A line the owner's other PC brings in late has a new number and old words. */
export function markOldLine(roomId: string, seq: number): void {
  held()?.prepare("INSERT OR IGNORE INTO visitor_old_lines (room_id, seq) VALUES (?, ?)").run(roomId, seq);
}

const oldLine = (roomId: string, seq: number) => Boolean(held()?.prepare("SELECT 1 FROM visitor_old_lines WHERE room_id = ? AND seq = ?").get(roomId, seq));

/** A resumed page already holds the lines through `after`. Deletions have no line number of their own. */
export function visitorDeletions(visitor: Visitor, after: number): string[] {
  const rows = roomsDatabase().prepare(`
    SELECT DISTINCT d.id FROM log l, json_each(l.files) f
    JOIN room_file_deletions d ON d.room_id = l.room_id AND d.id = json_extract(f.value, '$.id')
    WHERE l.room_id = ? AND l.seq BETWEEN ? AND ? AND l.files IS NOT NULL AND l.ask_end IS NULL
      AND NOT EXISTS (SELECT 1 FROM visitor_old_lines WHERE room_id = l.room_id AND seq = l.seq)
  `).all(visitor.roomId, visitor.since, after) as { id: string }[];
  return rows.map(({ id }) => id);
}

/** The one rule for everything a guest gets of their room's log: nothing from before their link was made. */
export const mayRead = (visitor: Pick<Visitor, "roomId" | "since">, entry: RoomEntry): boolean =>
  entry.seq >= visitor.since && entry.id !== friendHelloId(visitor.roomId) && !entry.askEnd && !(entry.seat && oldLine(visitor.roomId, entry.seq));

/** The same rule for a bot's plan. A teammate's clock can be wrong and their plan can come late, so both its times count. */
export const mayReadPlan = (visitor: Visitor, { updatedAt, savedAt = updatedAt }: GroupPlan): boolean => Math.min(updatedAt, savedAt) > visitor.linkAt;

/** Two links can start in the same gap. Anchor only to an id this guest may read. */
export function visitorJoins(visitor: Visitor): RoomJoin[] {
  return roomsDatabase().prepare(`
    SELECT j.person_id AS personId, j.name, j.at,
      (SELECT l.id FROM log l WHERE l.room_id = j.room_id AND l.seq BETWEEN ?1 AND j.after_seq
        AND l.id <> ?5 AND l.ask_end IS NULL AND NOT EXISTS (SELECT 1 FROM visitor_old_lines o WHERE o.room_id = l.room_id AND o.seq = l.seq)
        ORDER BY l.seq DESC LIMIT 1) AS afterId
    FROM room_joins j LEFT JOIN room_host_seats h ON h.room_id = j.room_id AND h.person_id = j.person_id
    WHERE j.room_id = ?2 AND j.person_id != ?3 AND j.rowid > ?4 AND j.after_seq >= ?1 - 1 AND h.person_id IS NULL
    ORDER BY j.rowid
  `).all(visitor.since, visitor.roomId, visitor.id, visitor.afterJoin, friendHelloId(visitor.roomId)) as unknown as RoomJoin[];
}
