// Group lines as search_my_chats reads them, on the scan worker: no store and no database of its own.
import type { DatabaseSync } from "node:sqlite";

import { bestRows, type RecallHits, type RecallRead } from "./message-db.ts";
import { clean } from "./recall-row.ts";

export type People = readonly { id: string; name: string }[];
export type GroupLine = { role?: string; kind?: string; from?: { name: string }; author?: { kind: string; name: string; owner?: string }; text?: string; replyToId?: string; roomEntryId?: string };

export function lineAuthor(line: GroupLine, owner: string, people: People): string {
  const author = line.author;
  if (!author) return line.role === "user" ? owner : line.from?.name ?? "A bot";
  const ownedBy = author.kind === "bot" && author.owner ? people.find((person) => person.id === author.owner)?.name : undefined;
  return ownedBy ? `${author.name} (${ownedBy}'s bot)` : author.name || owner;
}

/** The words a group line is found by: its group's name and its author's beside its text. */
export function groupLineWords(group: string, line: GroupLine, text: string, owner: string, people: People): string {
  return `${group}\n${lineAuthor(line, owner, people)}\n${text}`;
}

/** search_my_chats' read of one group: `joined` reads a joined room's local copy, else a chat in the message store. */
export type GroupRead = Omit<RecallRead, "before"> & { name: string; people: People; owner: string; joined: boolean };

/** One group's best lines, ranked as recallHitsOn ranks a 1:1's. */
export function groupHitsOn(handle: DatabaseSync, id: string, read: GroupRead): RecallHits {
  const { best, total, open, through } = bestRows(read.joined ? joinedLines(handle, id, read) : chatLines(handle, id, read), read, (messageId) => messageId);
  const hits = best.map(({ messageId, at, score }) => ({ messageId, at, score }));
  return through === undefined ? { hits, total, open } : { hits, total, open, through };
}

type Line = [id: string, at: number, role: string, words: string];

// an attachment's markup is not words of the line: one with nothing else has none
const shown = (text: string) => (text.includes("<") ? clean(text) : text.trim());

function* chatLines(handle: DatabaseSync, threadId: string, { name, people, owner }: GroupRead): Generator<Line> {
  const rows = handle.prepare(
    "SELECT id, at, role, text, json_extract(json, '$.from.name') AS name, json_extract(json, '$.author') AS author FROM messages " +
      "WHERE thread_id = ? AND kind = 'text' AND text IS NOT NULL AND json_extract(json, '$.summarized') IS NOT 1 ORDER BY at DESC, rowid DESC",
  );
  // SAFETY: This SELECT list is id, at, role, a non-null text, the bot's name and the author as JSON.
  for (const row of rows.iterate(threadId) as Iterable<{ id: string; at: number; role: string; text: string; name: string | null; author: string | null }>) {
    const text = shown(row.text);
    if (!text) continue;
    const line: GroupLine = { role: row.role, from: row.name ? { name: row.name } : undefined, author: row.author ? JSON.parse(row.author) : undefined };
    yield [row.id, row.at, row.role, groupLineWords(name, line, text, owner, people)];
  }
}

function* joinedLines(handle: DatabaseSync, roomId: string, { name, people, owner }: GroupRead): Generator<Line> {
  const rows = handle.prepare("SELECT body FROM entries WHERE room_id = ? ORDER BY seq DESC");
  // SAFETY: This SELECT list is body, a JoinedEntry as JSON.
  for (const { body } of rows.iterate(roomId) as Iterable<{ body: string }>) {
    const entry: GroupLine & { id: string; at: number } = JSON.parse(body);
    const text = shown(entry.text ?? "");
    if (text) yield [entry.id, entry.at, "", groupLineWords(name, entry, text, owner, people)];
  }
}
