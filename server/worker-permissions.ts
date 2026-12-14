import { parseWorkerLaunch, workerProjection, WORKER_STATUS_LIMIT } from "../src/lib/worker-runs.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { messageDatabase, rowToMessage, storedHead, workerReportFilter } from "./message-db.ts";
import type { Message } from "./store.ts";

/** Follow branch jumps backwards, merging sparse worker steps and report candidates. */
function* workerHistory(threadId: string, leaf: string, mode: "permissions" | "reports" | "queued", sessionId?: string) {
  const db = messageDatabase();
  const step = db.prepare(
    "SELECT s.position, m.json FROM worker_steps s CROSS JOIN messages m ON m.rowid = s.position AND m.thread_id = s.thread_id " +
    "WHERE s.thread_id = ? AND s.position <= ? ORDER BY s.position DESC LIMIT 1",
  );
  const report = db.prepare(
    "SELECT rowid AS position, json, json_extract(json, '$.workerSessionId') AS session, " +
    "json_extract(json, '$.from.botId') AS owner, at FROM messages INDEXED BY messages_worker_reports " +
    `WHERE thread_id = ? AND rowid <= ? AND ${workerReportFilter} ORDER BY rowid DESC LIMIT 1`,
  );
  const position = db.prepare("SELECT rowid AS cursor FROM messages WHERE thread_id = ? AND id = ?");
  const cursorOf = (id: string) => {
    const result = position.get(threadId, id)?.cursor;
    return typeof result === "number" ? result : undefined;
  };
  const seen = new Set<number>();
  const reports = new Map<string, number>();
  let cursor = cursorOf(leaf);
  let candidate = cursor === undefined ? undefined : report.get(threadId, cursor);
  let event = cursor === undefined ? undefined : step.get(threadId, cursor);
  while (cursor !== undefined) {
    if (candidate && Number(candidate.position) > cursor) candidate = report.get(threadId, cursor);
    if (mode === "reports" && !candidate) break;
    if (event && Number(event.position) > cursor) event = step.get(threadId, cursor);
    const row = candidate && (!event || Number(candidate.position) > Number(event.position)) ? candidate : event;
    if (!row || typeof row.position !== "number" || typeof row.json !== "string" || seen.has(row.position)) break;
    seen.add(row.position);
    // Only skip linear rows. A report that is also a branch jump must be
    // followed even when a newer report already represents its session.
    if (row === candidate) {
      const key = JSON.stringify([row.owner, row.session]);
      if (sessionId ? row.session !== sessionId : (reports.get(key) ?? -1) >= Number(row.at)) {
        cursor = row.position - 1;
        continue;
      }
    }
    const message = rowToMessage({ json: row.json });
    if (message.role === "bot" && !message.verify && !message.roomEcho) {
      if (reportTime(message) !== undefined) {
        const key = JSON.stringify([message.from?.botId ?? null, message.workerSessionId]);
        if (sessionId || reports.has(key) || reports.size < WORKER_STATUS_LIMIT) {
          reports.set(key, message.at);
          yield message;
        }
      } else if (message.kind === "launch" || message.workerPermission) yield message;
    }
    if (mode !== "queued" && reports.size >= WORKER_STATUS_LIMIT) candidate = undefined;
    cursor = message.parentId === undefined ? row.position - 1 : message.parentId ? cursorOf(message.parentId) : undefined;
  }
}

function reportTime(message: Message) {
  if (message.kind !== "note" || !message.workerSessionId || message.workerPermission || message.queuedReport?.historical || !message.text) return;
  const note = parsePaneNote(message.text);
  if (note.status && note.pane8 === message.workerSessionId.slice(0, 8)) return message.queuedReport?.sentAt ?? message.at;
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

/** Outstanding requests and the latest report header per session for a clipped branch. */
export function workerPermissions(threadId: string, leaf: string | null, settledIds?: Set<string>): Message[] {
  if (!leaf) return [];
  const db = messageDatabase();
  const permissions = !!db.prepare("SELECT 1 FROM messages INDEXED BY messages_wait WHERE thread_id = ? AND kind = 'note' AND json_extract(json, '$.workerPermission') = 'open' LIMIT 1").get(threadId);
  const events: Message[] = [];
  for (const message of workerHistory(threadId, leaf, permissions ? "permissions" : "reports")) {
    // Branch jumps can be ordinary messages. Only a scoped report can be
    // projected beyond the page, even when a jump looks like a report.
    if (message.kind === "launch" || message.workerPermission ||
      (message.workerSessionId && message.text?.startsWith(`[pane ${message.workerSessionId.slice(0, 8)}]`))) {
      events.push(message);
    }
  }
  return workerProjection(events.reverse(), undefined, settledIds);
}

/** A delayed open can be anywhere in a page after its close fell off the front.
 * Mark only the specific settled rows in the response. Live appends have no marker. */
export function workerPage(messages: Message[], threadId: string, leaf: string | null): Message[] {
  if (!messages.some(row => row.workerPermission === "open")) return messages;
  const settled = new Set<string>();
  workerPermissions(threadId, leaf ?? storedHead(threadId) ?? null, settled);
  return messages.map(row => settled.has(row.id) ? { ...row, workerPermissionSettled: true } : row);
}
