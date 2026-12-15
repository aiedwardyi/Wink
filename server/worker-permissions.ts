import { parseWorkerLaunch, workerProjection, WORKER_STATUS_LIMIT } from "../src/lib/worker-runs.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { messageDatabase, rowToMessage, storedHead, threadVersion, workerReportFilter } from "./message-db.ts";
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
    "json_extract(json, '$.from.botId') AS owner, instr(text, 'DONE ') AS completion, at FROM messages INDEXED BY messages_worker_reports " +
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
      const needed = mode === "permissions" && row.completion && (completed.get(key) ?? -1) < Number(row.at);
      if (!sessionId && !needed && ((reports.get(key) ?? -1) >= Number(row.at) || reports.size >= WORKER_STATUS_LIMIT)) continue;
      const message = rowToMessage({ json: String(row.json) });
      if (message.verify || message.roomEcho) continue;
      const time = reportTime(message);
      if (time === undefined) continue;
      if (needed && parsePaneNote(message.text!).status === "done") completed.set(key, time);
      if (reports.size < WORKER_STATUS_LIMIT || reports.has(key)) reports.set(key, message.at);
      yield message;
      if (mode === "reports" && reports.size >= WORKER_STATUS_LIMIT) return;
    }
    if (!event || typeof event.json !== "string" || seen.has(end)) break;
    seen.add(end);
    const message = rowToMessage({ json: event.json });
    if (message.role === "bot" && !message.verify && !message.roomEcho &&
      (reportTime(message) !== undefined || message.kind === "launch" || message.workerPermission)) yield message;
    cursor = message.parentId === undefined ? end - 1 : message.parentId ? cursorOf(message.parentId) : undefined;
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

// The visible page and the status snapshot often read the same branch back to back.
// Retain just one projection. A changed leaf or a write anywhere on this thread
// invalidates it, including sync edits to older rows and reads inside a transaction.
let recent: (PermissionHistory & { threadId: string; leaf: string; version: string }) | undefined;

function permissionHistory(threadId: string, leaf: string | null): PermissionHistory {
  const settled = new Set<string>();
  if (!leaf) return { snapshot: [], settled };
  const version = threadVersion(threadId);
  if (version && recent?.threadId === threadId && recent.leaf === leaf && recent.version === version) {
    return recent;
  }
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
  const snapshot = workerProjection(events.reverse(), undefined, settled);
  if (version && !db.isTransaction) recent = { threadId, leaf, version, snapshot, settled };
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
