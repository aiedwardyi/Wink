// What guests react with, in rooms.db beside the log. Never in a message's reactions: every prompt reads those.
import type { DatabaseSync } from "node:sqlite";

import type { VisitorAuthor, VisitorMark, VisitorReaction } from "../../shared/visitors.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import { roomsDatabase } from "./db.ts";
import type { DoorState, LineReactions } from "./door-streams.ts";
import { hideFolders } from "./visitor-paths.ts";
import type { Visitor } from "./visitors.ts";

const COLUMNS = "line_id TEXT NOT NULL, visitor_id TEXT NOT NULL, emoji TEXT NOT NULL, room_id TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (line_id, visitor_id, emoji)";
const MARK = "line_id AS line, emoji, visitor_id AS id, name";

/** Undefined while no guest ever reacted on this PC. */
function held(): DatabaseSync | undefined {
  const db = roomsDatabase();
  return hasTable(db, "visitor_marks") ? db : undefined;
}

export const anyVisitorMarks = (): boolean => Boolean(held());

/** False when it already stood so. */
export function setVisitorMark(visitor: Visitor, line: string, emoji: string, on: boolean): boolean {
  if (!on) return Boolean(held()?.prepare("DELETE FROM visitor_marks WHERE line_id = ? AND visitor_id = ? AND emoji = ?").run(line, visitor.id, emoji).changes);
  return makeTable(roomsDatabase(), "visitor_marks", COLUMNS)
    .prepare("INSERT OR IGNORE INTO visitor_marks (line_id, visitor_id, emoji, room_id, name, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(line, visitor.id, emoji, visitor.roomId, visitor.name, Date.now()).changes > 0;
}

function byLine(rows: unknown[] = []): Map<string, VisitorMark[]> {
  const marks = new Map<string, VisitorMark[]>();
  for (const { line, ...mark } of rows as Array<VisitorMark & { line: string }>) marks.set(line, [...(marks.get(line) ?? []), mark]);
  return marks;
}

export const visitorMarks = (lines: readonly string[]): Map<string, VisitorMark[]> =>
  byLine(held()?.prepare(`SELECT ${MARK} FROM visitor_marks WHERE line_id IN (SELECT value FROM json_each(?)) ORDER BY at, rowid`).all(JSON.stringify(lines)));

export const roomVisitorMarks = (roomId: string): Map<string, VisitorMark[]> =>
  byLine(held()?.prepare(`SELECT ${MARK} FROM visitor_marks WHERE room_id = ? ORDER BY at, rowid`).all(roomId));

export type MarkFaces = Pick<DoorState, "host" | "people" | "bots" | "teamBots">;

function teamAuthor(by: string, { host, people, bots, teamBots }: MarkFaces): VisitorAuthor {
  if (by === "host") return { kind: "host", id: "host", name: hideFolders(host) };
  const [kind, id] = by.startsWith("person:") ? ["person" as const, by.slice(7)] : ["bot" as const, by.slice(4)];
  const name = (kind === "person" ? people : [...bots, ...teamBots]).find((each) => each.id === id)?.name ?? "";
  return { kind, id, name: hideFolders(name) };
}

/** Everybody's marks on one line as a guest reads them, the team's first. */
export const guestReactions = (team: LineReactions["marks"] | undefined, guests: VisitorMark[] | undefined, faces: MarkFaces): VisitorReaction[] => [
  ...(team?.length ? team.map(({ emoji, by }) => ({ emoji, by: teamAuthor(by, faces) })) : []),
  ...(guests ?? []).map(({ emoji, id, name }) => ({ emoji, by: { kind: "visitor" as const, id, name } })),
];
