// Guest links of the groups this PC hosts, and the people who came in by one, in rooms.db beside the log.
// A link stands whole so it can be copied again; a guest's key and joinId only as SHA-256. They work while their row exists.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { VISITOR_KEY_RE } from "../../shared/visitors.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import { sameText, sha256 } from "../phone-devices.ts";
import { roomsDatabase, type RoomEntry } from "./db.ts";

export interface Visitor {
  id: string;
  roomId: string;
  name: string;
  /** The first line they may read. */
  since: number;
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

const VISITOR = "id, room_id AS roomId, name, since, joined_at AS joinedAt, last_at AS lastAt";
const SEEN_MS = 60_000;

/** Undefined while no link was ever made on this PC. */
function held(): DatabaseSync | undefined {
  const db = roomsDatabase();
  return hasTable(db, "visitor_links") ? db : undefined;
}

function tables(): DatabaseSync {
  const db = roomsDatabase();
  makeTable(db, "visitors", "id TEXT PRIMARY KEY, room_id TEXT NOT NULL, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, join_hash TEXT, since INTEGER NOT NULL, joined_at INTEGER NOT NULL, last_at INTEGER NOT NULL");
  makeTable(db, "visitor_old_lines", "room_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (room_id, seq)");
  return makeTable(db, "visitor_links", "room_id TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, secret TEXT NOT NULL, since INTEGER NOT NULL, made_at INTEGER NOT NULL, open INTEGER NOT NULL");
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
export function makeVisitorLink(roomId: string): void {
  if (visitorLink(roomId)?.open) return;
  tables().prepare(`
    INSERT OR REPLACE INTO visitor_links (room_id, id, secret, since, made_at, open)
    VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(seq), 0) + 1 FROM log WHERE room_id = ?1), ?4, 1)
  `).run(roomId, randomBytes(9).toString("base64url"), randomBytes(32).toString("base64url"), Date.now());
}

export function visitorLink(roomId: string): VisitorLink | null {
  const row = held()?.prepare("SELECT id, secret, made_at, open FROM visitor_links WHERE room_id = ?").get(roomId) as { id: string; secret: string; made_at: number; open: number } | undefined;
  return row ? { id: row.id, secret: row.secret, madeAt: row.made_at, open: row.open === 1 } : null;
}

export function visitorLinkRoom(id: string, secret: string): { roomId: string; open: boolean } | null {
  const row = held()?.prepare("SELECT room_id, secret, open FROM visitor_links WHERE id = ?").get(id) as { room_id: string; secret: string; open: number } | undefined;
  return row && sameText(sha256(row.secret), sha256(secret)) ? { roomId: row.room_id, open: row.open === 1 } : null;
}

const newKey = () => `wgk_${randomBytes(32).toString("base64url")}`;

/** The key is returned once and never stored. */
export function addVisitor(roomId: string, name: string, joinId?: string): { visitor: Visitor; key: string } {
  const key = newKey();
  const now = Date.now();
  const visitor = tables().prepare(`
    INSERT INTO visitors (id, room_id, name, key_hash, join_hash, since, joined_at, last_at)
    SELECT ?, room_id, ?, ?, ?, since, ?, ? FROM visitor_links WHERE room_id = ? RETURNING ${VISITOR}
  `).get(`visitor-${randomBytes(16).toString("base64url")}`, name, sha256(key), joinId === undefined ? null : sha256(joinId), now, now, roomId) as unknown as Visitor;
  return { visitor, key };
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
export function removeVisitor(roomId: string, id: string): boolean {
  const db = held();
  if (!db) return false;
  return transaction(db, () => {
    const gone = db.prepare("DELETE FROM visitors WHERE room_id = ? AND id = ?").run(roomId, id).changes > 0;
    if (gone) db.prepare("UPDATE visitor_links SET open = 0 WHERE room_id = ?").run(roomId);
    return gone;
  });
}

export const visitorLeft = (id: string): void => void held()?.prepare("DELETE FROM visitors WHERE id = ?").run(id);

export function endVisitorLink(roomId: string): void {
  const db = held();
  if (db) transaction(db, () => {
    db.prepare("DELETE FROM visitor_links WHERE room_id = ?").run(roomId);
    db.prepare("DELETE FROM visitors WHERE room_id = ?").run(roomId);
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

/** The one rule for everything a guest gets of their room's log: nothing from before their link was made. */
export const mayRead = (visitor: Visitor, entry: RoomEntry): boolean =>
  entry.seq >= visitor.since && !entry.askEnd && !(entry.seat && oldLine(visitor.roomId, entry.seq));
