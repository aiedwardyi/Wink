import { parseWorkerLaunch, workerProjection, WORKER_STATUS_LIMIT } from "../src/lib/worker-runs.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { databaseOpened, messageDatabase, onMessageChange, rowCursor, rowToMessage, storedHead, workerReportFilter } from "./message-db.ts";
import type { Message } from "./store.ts";

/** Follow branch jumps backwards, merging sparse worker steps and report candidates. */
function* workerHistory(threadId: string, leaf: string, mode: "permissions" | "reports" | "queued", sessionId?: string, missing?: (parentId: string) => void) {
  const db = messageDatabase();
  const step = db.prepare(
    "SELECT s.position, m.json, (SELECT p.id FROM messages p WHERE p.rowid = s.position - 1 AND p.thread_id = s.thread_id) AS previous " +
    "FROM worker_steps s CROSS JOIN messages m ON m.rowid = s.position AND m.thread_id = s.thread_id " +
    "WHERE s.thread_id = ? AND s.position <= ? ORDER BY s.position DESC LIMIT 1",
  );
  const report = db.prepare(
    "SELECT rowid AS position, json, json_extract(json, '$.workerSessionId') AS session, " +
    "json_extract(json, '$.from.botId') AS owner, at FROM messages INDEXED BY messages_worker_reports " +
    `WHERE thread_id = ? AND rowid <= ? AND rowid > ? AND ${workerReportFilter} ORDER BY rowid DESC LIMIT 64`,
  );
  const position = db.prepare("SELECT rowid AS cursor FROM messages WHERE thread_id = ? AND id = ?");
  const cursorOf = (id: string) => {
    const result = position.get(threadId, id)?.cursor;
    return typeof result === "number" ? result : undefined;
  };
  function* reportPages(from: number, end: number) {
    while (from > end) {
      const rows = report.all(threadId, from, end);
      yield* rows;
      if (rows.length < 64) return;
      from = Number(rows.at(-1)!.position) - 1;
    }
  }
  const seen = new Set<number>();
  const reports = new Map<string, number>();
  let cursor = cursorOf(leaf);
  const completed = new Map<string, number>();
  while (cursor !== undefined) {
    const event = step.get(threadId, cursor);
    const end = Number(event?.position ?? 0);
    // One indexed range per linear stretch. Only a step may jump to another branch.
    for (const row of reportPages(cursor, end)) {
      const key = JSON.stringify([row.owner, row.session]);
      if (sessionId && row.session !== sessionId) continue;
      const needed = mode === "permissions" && (completed.get(key) ?? -1) < Number(row.at);
      if (!sessionId && !needed && ((reports.get(key) ?? -1) >= Number(row.at) || reports.size >= WORKER_STATUS_LIMIT)) continue;
      const message = rowToMessage({ json: String(row.json) });
      if (message.verify || message.roomEcho) continue;
      const time = reportTime(message);
      if (time === undefined) continue;
      if (needed && !message.queuedReport?.turnEnded) completed.set(key, time);
      if (reports.size < WORKER_STATUS_LIMIT || reports.has(key)) reports.set(key, message.at);
      yield message;
      if (mode === "reports" && reports.size >= WORKER_STATUS_LIMIT) return;
    }
    if (!event || typeof event.json !== "string" || seen.has(end)) break;
    seen.add(end);
    const message = rowToMessage({ json: event.json });
    if (message.role === "bot" && !message.verify && !message.roomEcho &&
      (reportTime(message) !== undefined || message.kind === "launch" || message.workerPermission)) yield message;
    // Most parents are in the previous row. Only a verified match can skip the id lookup across branches.
    if (message.parentId === undefined || (message.parentId && message.parentId === event.previous)) cursor = end - 1;
    else cursor = message.parentId ? cursorOf(message.parentId) : undefined;
    if (message.parentId && cursor === undefined) missing?.(message.parentId);
  }
}

function reportTime(message: Message) {
  if (message.kind !== "note" || !message.workerSessionId || message.workerPermission || message.queuedReport?.historical || !message.text) return;
  const note = parsePaneNote(message.text);
  if ((note.status || message.queuedReport?.turnEnded) && note.pane8 === message.workerSessionId.slice(0, 8)) return message.queuedReport?.sentAt ?? message.at;
}

/** A queued report can arrive after the pane has already accepted a follow-up. */
export function supersededReport(threadId: string, leaf: string | null, sessionId: string, sentAt: number) {
  if (!leaf) return false;
  for (const message of workerHistory(threadId, leaf, "queued", sessionId)) {
    if (message.from) continue;
    if (message.kind === "launch") {
      const launch = parseWorkerLaunch(message);
      if (launch.sessionId === sessionId && launch.resumedAt !== undefined && launch.resumedAt > sentAt) return true;
    } else if (message.workerSessionId === sessionId) {
      if (message.workerPermission === "open" && message.at > sentAt) return true;
      if ((reportTime(message) ?? 0) > sentAt) return true;
    }
  }
  return false;
}

type PermissionHistory = { snapshot: Message[]; settled: ReadonlySet<string> };

// The visible page and the status snapshot read the same branch back to back, and a busy chat mostly
// grows by words and tool steps. Retain just one projection, for as long as no worker event, branch jump
// or edit to one can have changed it. Reads inside a transaction neither use nor keep it.
type Recent = PermissionHistory & { threadId: string; leaf: string; cursor: number; database: number; events: ReadonlySet<string>; edited: Set<string>; missing?: string };
let recent: Recent | undefined;
const EDITED_LIMIT = 1000;

onMessageChange((threadId, id, deleted) => {
  if (recent?.threadId !== threadId) return;
  if (deleted || recent.events.has(id) || recent.edited.size >= EDITED_LIMIT) recent = undefined;
  else recent.edited.add(id);
});

/** The retained projection when a fresh walk from this leaf would yield the same events. */
function retained(threadId: string, leaf: string, cursor: number, database: number): Recent | undefined {
  if (recent?.threadId !== threadId || recent.database !== database || cursor < recent.cursor) return;
  // The walk stopped at a parent sync had not delivered yet. Its arrival makes older events reachable.
  if (recent.missing && rowCursor(threadId, recent.missing) !== undefined) return;
  const db = messageDatabase();
  if (cursor > recent.cursor) {
    // With no step after the last leaf, the new rows follow it in one line and hold no launch or request.
    if (db.prepare("SELECT 1 FROM worker_steps WHERE thread_id = ? AND position > ? AND position <= ? LIMIT 1").get(threadId, recent.cursor, cursor)) return;
    if (db.prepare(`SELECT 1 FROM messages INDEXED BY messages_worker_reports WHERE thread_id = ? AND rowid > ? AND rowid <= ? AND ${workerReportFilter} LIMIT 1`).get(threadId, recent.cursor, cursor)) return;
    if (rowCursor(threadId, recent.leaf) !== recent.cursor) return;
  }
  if (recent.edited.size) {
    const event = db.prepare("SELECT 1 FROM messages m WHERE m.thread_id = ? AND m.id = ? AND (m.kind IN ('launch', 'note') OR " +
      "EXISTS (SELECT 1 FROM worker_steps s WHERE s.thread_id = m.thread_id AND s.position = m.rowid))");
    for (const id of recent.edited) if (event.get(threadId, id)) return;
    recent.edited.clear();
  }
  recent.leaf = leaf;
  recent.cursor = cursor;
  return recent;
}

function permissionHistory(threadId: string, leaf: string | null): PermissionHistory {
  const settled = new Set<string>();
  if (!leaf) return { snapshot: [], settled };
  const database = databaseOpened();
  const cursor = rowCursor(threadId, leaf);
  const last = database && cursor !== undefined ? retained(threadId, leaf, cursor, database) : undefined;
  if (last) return last;
  const db = messageDatabase();
  const permissions = !!db.prepare("SELECT 1 FROM messages INDEXED BY messages_wait WHERE thread_id = ? AND kind = 'note' AND json_extract(json, '$.workerPermission') = 'open' LIMIT 1").get(threadId);
  const events: Message[] = [];
  let missing: string | undefined;
  for (const message of workerHistory(threadId, leaf, permissions ? "permissions" : "reports", undefined, (id) => { missing = id; })) {
    // Branch jumps can be ordinary messages. Only a scoped report can be
    // projected beyond the page, even when a jump looks like a report.
    if (message.kind === "launch" || message.workerPermission ||
      (message.workerSessionId && message.text?.startsWith(`[pane ${message.workerSessionId.slice(0, 8)}]`))) {
      events.push(message);
    }
  }
  const snapshot = workerProjection(events.reverse(), undefined, settled);
  if (database && cursor !== undefined) recent = { threadId, leaf, cursor, database, snapshot, settled, events: new Set(events.map((event) => event.id)), edited: new Set(), missing };
  return { snapshot, settled };
}

/** Outstanding requests and the latest report header per session for a clipped branch. */
export function workerPermissions(threadId: string, leaf: string | null, settledIds?: Set<string>): Message[] {
  const { snapshot, settled } = permissionHistory(threadId, leaf);
  if (settledIds) for (const id of settled) settledIds.add(id);
  return structuredClone(snapshot);
}

/** A delayed open can be anywhere in a page after its close fell off the front.
 * Mark only the specific settled rows in the response. Live appends have no marker. */
export function workerPage(messages: Message[], threadId: string, leaf: string | null): Message[] {
  if (!messages.some(row => row.workerPermission === "open")) return messages;
  const { settled } = permissionHistory(threadId, leaf ?? storedHead(threadId) ?? null);
  return messages.map(row => settled.has(row.id) ? { ...row, workerPermissionSettled: true } : row);
}
