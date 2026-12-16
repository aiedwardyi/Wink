import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import { prepareJson } from "./compression.ts";
import { historyRows, registerHistoryCards } from "./history-rows.ts";
import { readTurns, turnIndex, type PromptRange, type StoredText, type TimelineRead } from "./turn-index.ts";

// Only prompts need their text. Keep card positions here so a jump never
// has to read thousands of ordinary tool events on the server.
function readText(db: DatabaseSync, range: PromptRange): StoredText[] {
  registerHistoryCards(db);
  // SAFETY: The projection returns the rowid and text message fields, with no body on replies.
  return db.prepare(`SELECT rowid AS position, id, at, role, kind, CASE WHEN role = 'user' AND kind = 'text' THEN text END AS text
    FROM messages INDEXED BY messages_thread
    WHERE thread_id = ? AND rowid BETWEEN ? AND ? AND ${historyRows}`)
    .all(range.threadId, range.from, range.through) as Omit<StoredText, "summarized">[];
}

// Both sides are covered by indexes. Between exceptions, the parent occupies
// the preceding rowid. A gap can be another chat, a deletion or an edit.
function branch(db: DatabaseSync, read: TimelineRead) {
  const { threadId, head, roots } = read;
  // The parent index visits ids in order. Keep the corresponding pages of
  // the id index around when a long chat spans much of the database.
  db.exec("PRAGMA cache_size = -32768");
  const links = db.prepare(`SELECT c.rowid AS position, p.rowid AS parent
    FROM messages c INDEXED BY messages_parent
    LEFT JOIN messages p ON p.thread_id = c.thread_id AND p.id = json_extract(c.json, '$.parentId')
    WHERE c.thread_id = ? AND p.rowid IS NOT c.rowid - 1`);
  // Only old flat messages inherit the previous row in this same chat.
  // Explicit roots, absent parents and roots received by sync end the path.
  const flat = db.prepare(`SELECT id, (SELECT rowid FROM messages INDEXED BY messages_thread
    WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1) AS previous
    FROM messages WHERE rowid = ? AND json_type(json, '$.parentId') IS NULL`);
  const jumps = new Map<number, number | null>();
  // SAFETY: Both columns are rowids. A missing parent on the left join returns null.
  for (const { position, parent } of links.all(threadId) as { position: number; parent: number | null }[]) {
    if (parent !== null) jumps.set(position, parent);
    else {
      const row = flat.get(threadId, position, position);
      jumps.set(position, row?.previous && !roots?.has(String(row.id)) ? Number(row.previous) : null);
    }
  }
  const leaf = db.prepare("SELECT rowid AS position FROM messages WHERE thread_id = ? AND id = ?").get(threadId, head);
  const path = new Set<number>();
  for (let at = Number(leaf?.position); at && !path.has(at); ) {
    path.add(at);
    const next = jumps.get(at);
    at = next === undefined ? at - 1 : next ?? 0;
  }
  return path;
}

async function timeline(db: DatabaseSync, read: TimelineRead) {
  const { file, threadId } = read;
  const first = Number(db.prepare("SELECT min(rowid) AS pos FROM messages WHERE thread_id = ?").get(threadId)?.pos);
  const last = Number(db.prepare("SELECT max(rowid) AS pos FROM messages WHERE thread_id = ?").get(threadId)?.pos);
  // Keep a single reader for short ranges. On the longest chats, overlap the
  // parent walk with up to five disjoint reads on independent connections.
  const count = Math.min(5, Math.ceil((last - first + 1) / 100_000));
  const size = Math.ceil((last - first + 1) / count);
  const pages = Array.from({ length: count }, (_, i) => {
    const from = first + i * size;
    const range = { file, threadId, from, through: Math.min(last, from + size - 1) };
    return count === 1 ? readText(db, range) : readTurns(range);
  });
  const path = branch(db, read);
  const texts = new Map<number, StoredText>();
  for (const page of await Promise.all(pages)) for (const row of page) texts.set(row.position, row);
  const ordered: StoredText[] = [];
  for (const position of path) {
    const row = texts.get(position);
    if (row) ordered.push(row);
  }
  ordered.reverse();
  // Only the leading replies can change the first mark.
  const summary = db.prepare("SELECT json_extract(json, '$.summarized') AS hidden FROM messages WHERE rowid = ?");
  for (const row of ordered) {
    if (row.kind !== "text") continue;
    if (row.role !== "bot" || !summary.get(row.position)?.hidden) break;
    row.summarized = true;
  }
  const positions = Float64Array.from(ordered, row => row.position);
  return { body: prepareJson(JSON.stringify(turnIndex(ordered)), read.gzip), positions };
}

// SAFETY: readTurns starts this worker with one typed branch or text range.
const input = workerData as TimelineRead | PromptRange;
const db = new DatabaseSync(input.file, { readOnly: true });
try {
  parentPort!.postMessage("head" in input ? await timeline(db, input) : readText(db, input));
} finally {
  db.close();
}
