import type { DatabaseSync } from "node:sqlite";

import type { PostedFile } from "../../shared/room-media.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import type { JoinedFile } from "./joined.ts";

// Keep only the host's file references. A sparse line in entries would skip history when scrolling up.
export function olderMedia(db: DatabaseSync, roomId: string, fileId?: string): PostedFile<JoinedFile>[] {
  if (!hasTable(db, "older_media")) return [];
  const rows = fileId
    ? db.prepare("SELECT body FROM older_media WHERE room_id = ? AND file_id = ?").all(roomId, fileId)
    : db.prepare("SELECT body FROM older_media WHERE room_id = ? ORDER BY rowid").all(roomId);
  return rows.map(row => JSON.parse(String(row.body)) as PostedFile<JoinedFile>);
}

export function dropOlderMedia(db: DatabaseSync, roomId: string, ids?: readonly string[]): number {
  if (!hasTable(db, "older_media")) return 0;
  if (!ids) return Number(db.prepare("DELETE FROM older_media WHERE room_id = ?").run(roomId).changes);
  return Number(db.prepare("DELETE FROM older_media WHERE room_id = ? AND file_id IN (SELECT value FROM json_each(?))").run(roomId, JSON.stringify(ids)).changes);
}

export function replaceOlderMedia(db: DatabaseSync, roomId: string, files: PostedFile<JoinedFile>[]) {
  dropOlderMedia(db, roomId);
  if (!files.length) return;
  makeTable(db, "older_media", "room_id TEXT NOT NULL, file_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (room_id, file_id)");
  const put = db.prepare("INSERT OR REPLACE INTO older_media (room_id, file_id, body) VALUES (?, ?, ?)");
  for (const file of files) put.run(roomId, file.id, JSON.stringify(file));
}
