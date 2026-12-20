import { parseWorkerLaunch, workerProjection, WORKER_STATUS_LIMIT } from "../src/lib/worker-runs.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { messageDatabase, onMessageChange, rowCursor, rowsVersion, rowToMessage, storedHead, workerReportFilter } from "./message-db.ts";
import type { Message } from "./store.ts";

type PermissionHistory = { snapshot: Message[]; settled: ReadonlySet<string> };
type Report = { json: string; key: string; session: string; at: number };
/** A linear stretch read backwards: its reports, the step that ends it, and the row that step follows. */
type Stretch = { reports: Report[]; step: number; event?: Message; next?: number; missing?: string };

// Every branch runs through the same stretches below the step where it left the others, so a walk from another
// branch reads only its own rows. A busy chat mostly grows by words and tool steps, which leave the last answer
// standing as well. Both hold inside a write that is still open.
type Kept = {
  version: string;
  stretches: Map<number, Stretch>;
  reports: Set<string>;
  edited: Set<string>;
  last?: PermissionHistory & { leaf: string; cursor: number; missing?: string };
};
const kept = new Map<string, Kept>();
const KEPT_CHATS = 8;
const EDITED_LIMIT = 10_000;

onMessageChange((threadId, id, deleted) => {
  const held = kept.get(threadId);
  if (!held) return;
  // A deleted row frees its place in the file for another.
  if (deleted || held.edited.size >= EDITED_LIMIT) kept.delete(threadId);
  else held.edited.add(id);
});

/** What was read of the chat and still holds, or undefined inside a transaction whose end is not seen here. */
function keptOf(threadId: string): Kept | undefined {
  const version = rowsVersion();
  if (!version) return;
  let held = kept.get(threadId);
  kept.delete(threadId);
  if (held?.version !== version) held = { version, stretches: new Map(), reports: new Set(), edited: new Set() };
  kept.set(threadId, held);
  for (const older of kept.keys()) if (kept.size > KEPT_CHATS) kept.delete(older);
  if (!held.edited.size) return held;
  const row = messageDatabase().prepare("SELECT m.rowid AS position, m.kind IN ('launch', 'note') OR " +
    "EXISTS (SELECT 1 FROM worker_steps s WHERE s.thread_id = m.thread_id AND s.position = m.rowid) AS event FROM messages m WHERE m.thread_id = ? AND m.id = ?");
  const changed: number[] = [];
  for (const id of held.edited) {
    const found = row.get(threadId, id);
    if (found && (found.event || held.reports.has(id))) changed.push(Number(found.position));
  }
  held.edited.clear();
  if (!changed.length) return held;
  held.last = undefined;
  for (const [cursor, { step }] of held.stretches) if (changed.some((position) => step <= position && position <= cursor)) held.stretches.delete(cursor);
  return held;
}

/** Follow branch jumps backwards, merging sparse worker steps and report candidates. */
function* workerHistory(threadId: string, leaf: string, mode: "permissions" | "reports" | "queued", sessionId?: string, missing?: (parentId: string) => void) {
  const db = messageDatabase();
  const step = db.prepare(
    "SELECT s.position, m.json FROM worker_steps s CROSS JOIN messages m ON m.rowid = s.position AND m.thread_id = s.thread_id " +
    "WHERE s.thread_id = ? AND s.position <= ? ORDER BY s.position DESC LIMIT 1",
  );
  const report = db.prepare(
    "SELECT rowid AS position, id, json, json_extract(json, '$.workerSessionId') AS session, " +
    "coalesce(json_extract(json, '$.roomWorker.botId'), json_extract(json, '$.from.botId')) AS owner, at FROM messages INDEXED BY messages_worker_reports " +
    `WHERE thread_id = ? AND rowid <= ? AND rowid > ? AND ${workerReportFilter} ORDER BY rowid DESC LIMIT 64`,
  );
  const position = db.prepare("SELECT rowid AS cursor FROM messages WHERE thread_id = ? AND id = ?");
  const cursorOf = (id: string) => {
    const result = position.get(threadId, id)?.cursor;
    return typeof result === "number" ? result : undefined;
  };
  const held = keptOf(threadId);
  const top = cursorOf(leaf);
  // One indexed range per linear stretch. Only a step may jump to another branch.
  const stretchAt = (cursor: number): Stretch => {
    const known = held?.stretches.get(cursor);
    if (known) return known;
    const event = step.get(threadId, cursor);
    const end = Number(event?.position ?? 0);
    const stretch: Stretch = { reports: [], step: end };
    for (let from = cursor; from > end;) {
      const rows = report.all(threadId, from, end);
      for (const row of rows) {
        const session = String(row.session);
        stretch.reports.push({ json: String(row.json), key: JSON.stringify([row.owner, session]), session, at: Number(row.at) });
        held?.reports.add(String(row.id));
      }
      if (rows.length < 64) break;
      from = Number(rows.at(-1)!.position) - 1;
    }
    if (typeof event?.json === "string") {
      const message = rowToMessage({ json: event.json });
      if (message.role === "bot" && !message.verify && !message.roomEcho &&
        (reportTime(message) !== undefined || message.kind === "launch" || message.workerPermission)) stretch.event = message;
      stretch.next = message.parentId === undefined ? end - 1 : message.parentId ? cursorOf(message.parentId) : undefined;
      if (message.parentId && stretch.next === undefined) stretch.missing = message.parentId;
    }
    // Each new leaf would add one of its own, and a missing parent can still arrive.
    if (cursor !== top && !stretch.missing) held?.stretches.set(cursor, stretch);
    return stretch;
  };
  const seen = new Set<number>();
  const reports = new Map<string, number>();
  let cursor = top;
  const completed = new Map<string, number>();
  while (cursor !== undefined) {
    const stretch = stretchAt(cursor);
    for (const { json, key, session, at } of stretch.reports) {
      if (sessionId && session !== sessionId) continue;
      const needed = mode === "permissions" && (completed.get(key) ?? -1) < at;
      if (!sessionId && !needed && ((reports.get(key) ?? -1) >= at || reports.size >= WORKER_STATUS_LIMIT)) continue;
      const message = rowToMessage({ json });
      if (message.verify || message.roomEcho) continue;
      const time = reportTime(message);
      if (time === undefined) continue;
      if (needed && !message.queuedReport?.turnEnded) completed.set(key, time);
      if (reports.size < WORKER_STATUS_LIMIT || reports.has(key)) reports.set(key, message.at);
      yield message;
      if (mode === "reports" && reports.size >= WORKER_STATUS_LIMIT) return;
    }
    if (!stretch.step || seen.has(stretch.step)) break;
    seen.add(stretch.step);
    if (stretch.event) yield stretch.event;
    cursor = stretch.next;
    if (stretch.missing) missing?.(stretch.missing);
  }
}

function reportTime(message: Message) {
  if (message.kind !== "note" || !message.workerSessionId || message.workerPermission || message.queuedReport?.historical || !message.text) return;
  const note = parsePaneNote(message.text);
  if ((note.status || message.queuedReport?.turnEnded) && note.pane8 === message.workerSessionId.slice(0, 8)) return message.queuedReport?.sentAt ?? message.at;
}

export function paneLaunch(threadId: string, leaf: string | null, sessionId: string) {
  if (!leaf) return;
  for (const message of workerHistory(threadId, leaf, "queued", sessionId)) {
    if (message.kind === "launch" && parseWorkerLaunch(message).sessionId === sessionId) return message;
  }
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

/** The last answer, when a fresh walk from this leaf would yield the same events. */
function retained(threadId: string, { last }: Kept, leaf: string, cursor: number): PermissionHistory | undefined {
  if (!last || cursor < last.cursor) return;
  // The walk stopped at a parent sync had not delivered yet. Its arrival makes older events reachable.
  if (last.missing && rowCursor(threadId, last.missing) !== undefined) return;
  const db = messageDatabase();
  if (cursor > last.cursor) {
    // With no step after the last leaf, the new rows follow it in one line and hold no launch or request.
    if (db.prepare("SELECT 1 FROM worker_steps WHERE thread_id = ? AND position > ? AND position <= ? LIMIT 1").get(threadId, last.cursor, cursor)) return;
    if (db.prepare(`SELECT 1 FROM messages INDEXED BY messages_worker_reports WHERE thread_id = ? AND rowid > ? AND rowid <= ? AND ${workerReportFilter} LIMIT 1`).get(threadId, last.cursor, cursor)) return;
    if (rowCursor(threadId, last.leaf) !== last.cursor) return;
  }
  last.leaf = leaf;
  last.cursor = cursor;
  return last;
}

function permissionHistory(threadId: string, leaf: string | null): PermissionHistory {
  const settled = new Set<string>();
  if (!leaf) return { snapshot: [], settled };
  const held = keptOf(threadId);
  const cursor = rowCursor(threadId, leaf);
  const last = held && cursor !== undefined ? retained(threadId, held, leaf, cursor) : undefined;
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
  if (held && cursor !== undefined) held.last = { leaf, cursor, snapshot, settled, missing };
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
