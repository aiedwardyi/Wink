import { setImmediate } from "node:timers/promises";

import { finish, parseWorkerLaunch, projectionSteps, workerRuns, WORKER_STATUS_LIMIT, type WorkerRun } from "../src/lib/worker-runs.ts";
import { finishedWorker } from "../src/lib/worker-state.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { activePathBack, committedRead, keyedRows, keyUnread, launchPane, messageDatabase, missingIndexes, onMessageChange, openLaunchChats, paneKey, readMessage, rowCursor, rowToMessage, stepParent, storedHeadOn, stretchesUp, workerPosition, workerReportFilter, workerTurnEndFilter } from "./message-db.ts";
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
  walkedAt: number;
  chars: number;
  stretches: Map<number, Stretch>;
  reports: Set<string>;
  edited: Set<string>;
  last?: PermissionHistory & { leaf: string; cursor: number; missing?: string };
};
const kept = new Map<string, Kept>();
const KEPT_CHATS = 8;
const EDITED_LIMIT = 10_000;
const answers = new Map<string, { held: Kept; chars: number }>();
const ANSWER_CHATS = 128;
const ANSWER_CHARS = 8_000_000;
const ANSWER_EDITS = 64;
const HISTORY_PAGE = 64;
const JUMP_PAGE = 8;
/** A paused walk's page: on a cold drive each row is a read of its own, and a page of 64 held the server 150 ms. */
const PAUSED_PAGE = 8;
const PROTECTED_CHARS = 32_000_000;
const EXPENSIVE_STEPS = 2_048;
let admissions = 0;

/** Reserve one of the eight slots for a costly walk. Bot list hits alone cannot renew it. */
function protectedHistory(version: string) {
  let best: Kept | undefined;
  for (const history of kept.values()) {
    if (history.version !== version || admissions - history.walkedAt >= ANSWER_CHATS || history.chars > PROTECTED_CHARS) continue;
    if (history.stretches.size > (best?.stretches.size ?? EXPENSIVE_STEPS)) best = history;
  }
  return best;
}

/** Keep the bot list answer and the IDs needed to detect edits, without the branch history. */
function keepAnswer(threadId: string, held: Kept) {
  const { last, reports } = held;
  if (!last || held.edited.size > ANSWER_EDITS) return;
  // Charge for set entries too, even when IDs are short.
  let chars = 32 * (last.settled.size + reports.size + last.snapshot.length);
  if (chars > ANSWER_CHARS) return;
  for (const id of last.settled) chars += id.length;
  for (const id of reports) chars += id.length;
  if (chars > ANSWER_CHARS) return;
  for (const row of last.snapshot) {
    chars += JSON.stringify(row).length;
    if (chars > ANSWER_CHARS) return;
  }
  held.stretches.clear();
  held.chars = chars;
  answers.set(threadId, { held, chars });
  let total = 0;
  for (const answer of answers.values()) total += answer.chars;
  for (const [older, answer] of answers) {
    if (answers.size <= ANSWER_CHATS && total <= ANSWER_CHARS) break;
    answers.delete(older);
    total -= answer.chars;
  }
}

onMessageChange((threadId, id, deleted) => {
  const answer = answers.get(threadId);
  const held = answer?.held ?? kept.get(threadId);
  if (!held) return;
  // A deleted row frees its place in the file for another.
  if (deleted || held.edited.size >= (answer ? ANSWER_EDITS : EDITED_LIMIT)) {
    kept.delete(threadId);
    answers.delete(threadId);
  } else held.edited.add(id);
});

/** What was read of the chat and still holds, or undefined inside a transaction whose end is not seen here. */
function keptOf(threadId: string, version: string | undefined, walking = false): Kept | undefined {
  if (!version) return;
  const answer = answers.get(threadId);
  let held = kept.get(threadId) ?? answer?.held;
  answers.delete(threadId);
  if (held?.version !== version) held = { version, walkedAt: 0, chars: 0, stretches: new Map(), reports: new Set(), edited: new Set() };
  if (!walking && answer?.held === held) answers.set(threadId, answer);
  else {
    if (!kept.delete(threadId)) admissions++;
    if (walking) held.walkedAt = admissions;
    kept.set(threadId, held);
    if (kept.size > KEPT_CHATS) {
      const spare = protectedHistory(version);
      for (const [older, history] of kept) {
        if (history === spare) continue;
        kept.delete(older);
        if (history.version === version) keepAnswer(older, history);
        break;
      }
    }
  }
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

/** Reuse a descending page until a parent jumps above it or past its last row. A page after a jump starts small: the next jump may leave it at once. */
function newestAt<T extends { position: number }>(read: (cursor: number, count: number) => T[], most: number) {
  let page: T[] = [];
  let count = 0;
  let upper = -1;
  let index = 0;
  return (cursor: number): T | undefined => {
    if (cursor <= upper) {
      while (index < page.length && page[index]!.position > cursor) index++;
    }
    if (cursor > upper || (index === page.length && page.length === count)) {
      count = cursor > upper ? JUMP_PAGE : Math.min(count * 2, most);
      page = read(cursor, count);
      index = 0;
    }
    upper = cursor;
    return page[index];
  };
}

/** Follow branch jumps backwards, merging sparse worker steps and report candidates. Each stretch without an event yields nothing, so a walk can pause there. */
function* workerHistory(threadId: string, leaf: string, mode: "permissions" | "reports" | "queued", sessionId?: string, missing?: (parentId: string) => void, most = HISTORY_PAGE, position = workerPosition(threadId, leaf)): Generator<Message | undefined, void> {
  const { database: db, cursor: top, version } = position;
  const unfilled = db.prepare("SELECT 1 FROM worker_steps_unfilled WHERE thread_id = ?").get(threadId);
  const step = db.prepare(
    (unfilled ? `SELECT s.position, m.json, ${stepParent("m.json")} AS parentId, p.rowid AS parent FROM worker_steps s CROSS JOIN messages m ON m.rowid = s.position AND m.thread_id = s.thread_id ` +
      "LEFT JOIN messages p ON p.thread_id = s.thread_id AND p.id = json_extract(m.json, '$.parentId') "
      : "SELECT position, json, parent AS parentId, parent_position AS parent FROM worker_step_rows s ") +
    `WHERE s.thread_id = ? AND s.position <= ? ORDER BY s.position DESC LIMIT ?`,
  );
  const report = db.prepare(
    "SELECT rowid AS position, id, json, json_extract(json, '$.workerSessionId') AS session, " +
    "coalesce(json_extract(json, '$.roomWorker.botId'), json_extract(json, '$.from.botId')) AS owner, at FROM messages INDEXED BY messages_worker_reports " +
    `WHERE thread_id = ? AND rowid <= ? AND rowid > ? AND ${workerReportFilter} ORDER BY rowid DESC LIMIT ?`,
  );
  // SAFETY: Step positions are rowids. A missing parent's is NULL, and stepParent names it.
  const stepAt = newestAt((cursor, count) => step.all(threadId, cursor, count) as Array<{ position: number; json: string | null; parentId: string | null; parent: number | null }>, most);
  // SAFETY: The report index selects stored notes with a session ID.
  const reportAt = newestAt((cursor, count) => report.all(threadId, cursor, 0, count) as Array<{ position: number; id: string; json: string; session: string; owner: string | null; at: number }>, most);
  const held = keptOf(threadId, version, true);
  const stretchAt = (cursor: number): Stretch => {
    const known = held?.stretches.get(cursor);
    if (known) return known;
    const event = stepAt(cursor);
    const end = event?.position ?? 0;
    const stretch: Stretch = { reports: [], step: end };
    for (let from = cursor; from > end;) {
      const row = reportAt(from);
      if (!row || row.position <= end) break;
      const session = String(row.session);
      const key = JSON.stringify([row.owner, session]);
      stretch.reports.push({ json: row.json, key, session, at: row.at });
      if (held) {
        held.reports.add(row.id);
        held.chars += 96 + row.json.length + row.id.length + session.length + key.length;
      }
      from = row.position - 1;
    }
    if (event) {
      const message = event.json ? rowToMessage({ json: event.json }) : undefined;
      if (message?.role === "bot" && !message.verify && !message.roomEcho &&
        (reportTime(message) !== undefined || message.kind === "launch" || message.workerPermission)) stretch.event = message;
      stretch.next = event.parentId === null ? end - 1 : event.parent ?? undefined;
      if (event.parentId && stretch.next === undefined) stretch.missing = event.parentId;
    }
    // Charge JSON and container overhead, counting replacements conservatively until eviction.
    if (held) held.chars += 128 + (event?.json?.length ?? 0);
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
    if (!sessionId || stretch.event?.kind !== "launch" || stretch.event.text?.includes(sessionId)) yield stretch.event;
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
    if (message?.kind === "launch" && parseWorkerLaunch(message).sessionId === sessionId) return message;
  }
}

// The old index stores eight raw JSON characters. A padded field starts with space, an escape or non-ASCII whitespace.
const padded = "(' ', '!'), ('\\', ']'), (char(128), char(1114111))";
const paneSteps = `SELECT position, json FROM prefixes CROSS JOIN worker_step_rows INDEXED BY worker_step_rows_pane
  WHERE thread_id = ?1 AND json IS NOT NULL AND ${launchPane} BETWEEN lo AND hi AND instr(json, ?2)`;

/** The newest launch of a pane, on whatever branch. */
export function newestLaunch(threadId: string, sessionId: string): Message | undefined {
  // Only an exact prefix lets the index go straight to the last launch without sorting every resume.
  const latest = messageDatabase().prepare(`WITH prefixes(lo, hi) AS (VALUES ${padded}), direct AS (
    SELECT position, json FROM worker_step_rows INDEXED BY worker_step_rows_pane
    WHERE thread_id = ?1 AND json IS NOT NULL AND ${launchPane} = ?2 AND position < ?3
    ORDER BY position DESC LIMIT 1
  ) SELECT MAX(position) AS position, json FROM (
    SELECT position, json FROM direct UNION ALL ${paneSteps} AND position < ?3
  )`);
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const row = latest.get(threadId, sessionId.slice(0, 8), before);
    if (!row?.json) return;
    const message = rowToMessage({ json: String(row.json) });
    if (message.kind === "launch" && parseWorkerLaunch(message).sessionId === sessionId) return message;
    before = Number(row.position);
  }
}

/** Launch rows of panes still open in one chat, or in every chat. */
export function openLaunches(threadId?: string, version?: string) {
  if (threadId !== undefined && !openLaunchChats(version).has(threadId)) return [];
  const rows = messageDatabase().prepare("SELECT s.thread_id, s.json FROM open_launches o CROSS JOIN worker_step_rows s ON s.thread_id = o.thread_id AND s.position = o.position" +
    (threadId === undefined ? "" : " WHERE o.thread_id = ? ORDER BY o.position"))
    .all(...(threadId === undefined ? [] : [threadId]));
  return rows.map((row) => ({ threadId: String(row.thread_id), message: rowToMessage({ json: String(row.json) }) }));
}

/** Which of these places in a chat sit on the path up from `leaf`, in its order. Only steps that do not follow the row before them are read, from the first place on. */
function* placesOnPath(threadId: string, leaf: string, places: readonly number[], unfilled: boolean, from = Math.min(...places)): Generator<undefined, number[]> {
  const newest = places.toSorted((a, b) => b - a);
  const found = new Set<number>();
  for (const { top, bottom } of stretchesUp(threadId, leaf, from, unfilled)) {
    yield;
    let next = 0;
    for (let end = newest.length; next < end;) {
      const middle = (next + end) >> 1;
      if (newest[middle]! > top) next = middle + 1;
      else end = middle;
    }
    for (; next < newest.length && newest[next]! >= bottom; next++) found.add(newest[next]!);
  }
  // A synced row can be stored before its parent, so the path may come back up from below the first place.
  return from && found.size < places.length ? yield* placesOnPath(threadId, leaf, places, unfilled, 0) : [...found].reverse();
}

/** The rows of the path up from `leaf` that belong to one pane, all its last run can depend on. */
export function paneRows(threadId: string, leaf: string | null, sessionId: string): Message[] {
  return leaf ? finish(panesRows(threadId, leaf, [sessionId]))[0]! : [];
}

/** paneRows of several panes, with one walk up the path for all of them. */
function* panesRows(threadId: string, leaf: string, sessionIds: readonly string[]): Generator<undefined, Message[][]> {
  const db = messageDatabase();
  const unfilled = Boolean(db.prepare("SELECT 1 FROM worker_steps_unfilled WHERE thread_id = ?").get(threadId));
  const unread = unfilled && Boolean(db.prepare("SELECT 1 FROM jumps_unread WHERE thread_id = ?").get(threadId));
  const launches = db.prepare(unfilled
    ? `SELECT s.position, m.json FROM worker_steps s CROSS JOIN messages m ON m.rowid = s.position AND m.thread_id = s.thread_id
       WHERE s.thread_id = ? AND m.kind = 'launch' AND instr(m.json, ?)`
    : `WITH prefixes(lo, hi) AS (VALUES (?2, ?2), ${padded}) ${paneSteps}`);
  const panes: Array<Map<number, string> | undefined> = [];
  for (const sessionId of sessionIds) {
    yield;
    const key = paneKey(sessionId);
    if (unread || (unfilled && keyUnread(threadId, key, 0))) {
      panes.push(undefined);
      continue;
    }
    const pane = sessionId.slice(0, 8);
    const rows = launches.all(threadId, pane).filter(row => parseWorkerLaunch(rowToMessage({ json: String(row.json) })).pane8 === pane);
    rows.push(...keyedRows(threadId, key));
    panes.push(new Map(rows.map((row) => [Number(row.position), String(row.json)])));
  }
  const places = new Set(panes.flatMap((stored) => stored ? [...stored.keys()] : []));
  const path = places.size ? yield* placesOnPath(threadId, leaf, [...places], unfilled) : [];
  let whole: Message[] | undefined;
  return panes.map((stored) => stored ? path.filter((place) => stored.has(place)).map((place) => rowToMessage({ json: stored.get(place)! }))
    : whole ??= [...activePathBack(threadId, leaf) ?? []].reverse());
}

const SWEEP_ROWS = 256;
const SWEEP_PANES = 64;

/** The newest launch of each session that runs, or whose helper the chat's rows still show at work or waiting, found a few rows at a time. */
export async function* unfinishedLaunches(threadId: string, runs: (sessionId: string) => boolean): AsyncGenerator<Message> {
  const panes = new Map<string, Map<number, Message>>();
  for (const source of [
    "SELECT position, json FROM worker_step_rows WHERE thread_id = ? AND position > ? AND json IS NOT NULL ORDER BY position",
    `SELECT rowid AS position, json FROM messages INDEXED BY messages_worker_reports WHERE thread_id = ? AND rowid > ? AND ${workerReportFilter} ORDER BY rowid`,
  ]) {
    const page = messageDatabase().prepare(`${source} LIMIT ${SWEEP_ROWS}`);
    for (let rows = page.all(threadId, 0); rows.length; rows = page.all(threadId, rows.at(-1)!.position!)) {
      for (const { position, json } of rows) {
        const message = rowToMessage({ json: String(json) });
        const pane = message.kind === "launch" ? parseWorkerLaunch(message).pane8 : parsePaneNote(message.text ?? "").pane8;
        if (!pane) continue;
        const held = panes.get(pane);
        if (held) held.set(Number(position), message);
        else panes.set(pane, new Map([[Number(position), message]]));
      }
      await setImmediate();
    }
  }
  let read = 0;
  for (const held of panes.values()) {
    const rows = [...held].sort(([a], [b]) => a - b).map(([, message]) => message);
    const newest = new Map<string, WorkerRun>();
    for (const run of workerRuns(rows)) {
      if (run.sessionId && (newest.get(run.sessionId)?.latest.at ?? -1) <= run.latest.at) newest.set(run.sessionId, run);
    }
    const launches = new Map<string, string>();
    for (const row of rows) {
      const session = row.kind === "launch" && parseWorkerLaunch(row).sessionId;
      if (session && (runs(session) || !finishedWorker(newest.get(session)?.state ?? "ended"))) launches.set(session, row.id);
    }
    for (const id of launches.values()) {
      const launch = readMessage(threadId, id);
      if (launch) yield launch;
    }
    if (++read % SWEEP_PANES === 0) await setImmediate();
  }
}

/** Launches an older version wrote after this one had read the chat, a few at a time. */
export function unmarkedLaunches() {
  return messageDatabase().prepare("SELECT u.thread_id, u.position, s.json FROM unmarked_launches u LEFT JOIN worker_step_rows s ON s.thread_id = u.thread_id AND s.position = u.position " +
    `WHERE u.thread_id NOT IN (SELECT thread FROM unmarked_chats) LIMIT ${SWEEP_PANES}`).all()
    .map((row) => ({ threadId: String(row.thread_id), position: Number(row.position), message: row.json ? rowToMessage({ json: String(row.json) }) : undefined }));
}

/** A queued report can arrive after the pane has already accepted a follow-up. `own`: its row, when it was taken in before. */
export function supersededReport(threadId: string, leaf: string | null, sessionId: string, sentAt: number, owner?: string, own?: string) {
  if (!leaf) return false;
  for (const message of workerHistory(threadId, leaf, "queued", sessionId)) {
    if (!message || (message.from && message.from.botId !== owner) || message.id === own) continue;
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
  if (cursor > last.cursor) {
    const db = messageDatabase();
    // With no step after the last leaf, the new rows follow it in one line and hold no launch or request.
    if (db.prepare("SELECT 1 FROM worker_steps WHERE thread_id = ? AND position > ? AND position <= ? LIMIT 1").get(threadId, last.cursor, cursor)) return;
    if (db.prepare(`SELECT 1 FROM messages INDEXED BY messages_worker_reports WHERE thread_id = ? AND rowid > ? AND rowid <= ? AND ${workerReportFilter} LIMIT 1`).get(threadId, last.cursor, cursor)) return;
    if (rowCursor(threadId, last.leaf) !== last.cursor) return;
  }
  last.leaf = leaf;
  last.cursor = cursor;
  return last;
}

/** Whether the chat holds a report or a Codex turn end. Without one, and without a request, no step can show or settle a status. */
function hasStatus(threadId: string) {
  const db = messageDatabase();
  const missing = new Set(missingIndexes(db).map(({ name }) => name));
  return [
    `messages INDEXED BY messages_worker_reports WHERE thread_id = ? AND ${workerReportFilter}`,
    !missing.has("messages_turn_end") ? `messages INDEXED BY messages_turn_end WHERE thread_id = ? AND ${workerTurnEndFilter}`
      // every turn end is a worker step too: matching the two indexes reads none of the chat's other notes
      : `worker_steps s CROSS JOIN messages m ${missing.has("messages_note") ? "" : "INDEXED BY messages_note"} ON m.thread_id = s.thread_id AND m.rowid = s.position WHERE s.thread_id = ? AND ${workerTurnEndFilter}`,
  ].some((source) => db.prepare(`SELECT 1 FROM ${source} LIMIT 1`).get(threadId));
}

/** Read the history of one leaf, pausing after each stretch. */
function* permissionSteps(threadId: string, leaf: string | null, most?: number, db = messageDatabase()): Generator<undefined, PermissionHistory> {
  const settled = new Set<string>();
  if (!leaf) return { snapshot: [], settled };
  const local = db === messageDatabase();
  const position = workerPosition(threadId, leaf, db);
  const { cursor, version } = position;
  const held = keptOf(threadId, version);
  const last = held && cursor !== undefined ? retained(threadId, held, leaf, cursor) : undefined;
  if (last) return last;
  // An open pane is on every PC's list, however far back or on whatever branch it was launched.
  const open = local ? openLaunches(threadId, version).map(({ message }) => message) : [];
  const permissions = !!db.prepare("SELECT 1 FROM messages INDEXED BY messages_wait WHERE thread_id = ? AND kind = 'note' AND json_extract(json, '$.workerPermission') = 'open' LIMIT 1").get(threadId);
  if (!permissions && (!local || !hasStatus(threadId))) return { snapshot: open, settled };
  const events: Message[] = [];
  let missing: string | undefined;
  for (const message of workerHistory(threadId, leaf, permissions ? "permissions" : "reports", undefined, (id) => { missing = id; }, most, position)) {
    yield;
    if (!message) continue;
    // Branch jumps can be ordinary messages. Only a scoped report can be
    // projected beyond the page, even when a jump looks like a report.
    if (message.kind === "launch" || message.workerPermission ||
      (message.workerSessionId && message.text?.startsWith(`[pane ${message.workerSessionId.slice(0, 8)}]`))) {
      events.push(message);
    }
  }
  const snapshot = [...(yield* projectionSteps(events.reverse(), undefined, settled)).filter((row) => row.kind !== "launch"), ...open];
  const reported = new Set(snapshot.filter((row) => row.kind === "note" && !row.workerPermission).map((row) => row.workerSessionId));
  // The walk ends at the newest reports, and an open pane's own can be older.
  if (reported.size >= WORKER_STATUS_LIMIT) {
    const sessions = open.flatMap((row) => parseWorkerLaunch(row).sessionId ?? []).filter((sessionId) => !reported.has(sessionId));
    for (const rows of yield* panesRows(threadId, leaf, sessions)) snapshot.push(...(yield* projectionSteps(rows)).filter((note) => note.kind === "note" && !note.workerPermission));
  }
  if (held && cursor !== undefined) held.last = { leaf, cursor, snapshot, settled, missing };
  return { snapshot, settled };
}

function permissionHistory(threadId: string, leaf: string | null, db = messageDatabase()): PermissionHistory {
  return finish(permissionSteps(threadId, leaf, undefined, db));
}

/** workerPermissions a few ms at a time: call it until it answers. A changed row needs a new job. */
export function workerPermissionsJob(threadId: string, leaf: string | null): (deadline: number) => PermissionHistory | undefined {
  const steps = permissionSteps(threadId, leaf, PAUSED_PAGE);
  return (deadline) => {
    do {
      const step = steps.next();
      if (step.done) return { snapshot: structuredClone(step.value.snapshot), settled: new Set(step.value.settled) };
    } while (performance.now() < deadline);
  };
}

/** Outstanding requests, launches of open panes and the latest report header per session for a clipped branch. */
export function workerPermissions(threadId: string, leaf: string | null, settledIds?: Set<string>): Message[] {
  const { snapshot, settled } = permissionHistory(threadId, leaf);
  if (settledIds) for (const id of settled) settledIds.add(id);
  return structuredClone(snapshot);
}

/** A delayed open can be anywhere in a page after its close fell off the front.
 * Mark only the specific settled rows in the response. Live appends have no marker. */
export function workerPage(messages: Message[], threadId: string, leaf: string | null): Message[] {
  if (!messages.some(row => row.workerPermission === "open")) return messages;
  return settlePage(messages, threadId, leaf, messageDatabase());
}

function settlePage(messages: Message[], threadId: string, leaf: string | null, db: ReturnType<typeof messageDatabase>): Message[] {
  const { settled } = permissionHistory(threadId, leaf ?? storedHeadOn(db, threadId) ?? null, db);
  return messages.map(row => settled.has(row.id) ? { ...row, workerPermissionSettled: true } : row);
}

export function committedWorkerPage(messages: Message[], threadId: string, leaf: string | null): Message[] {
  if (!messages.some(row => row.workerPermission === "open")) return messages;
  return committedRead(db => settlePage(messages, threadId, leaf, db));
}

/** workerPage without the history: no open request counts until the late status says which ones still wait. */
export function unreadWorkerPage(messages: Message[]): Message[] {
  return messages.map(row => row.workerPermission === "open" ? { ...row, workerPermissionSettled: true } : row);
}

/** The newest requests, as many as a page can hold, a few at a time. */
export function* newestRequests(threadId: string, limit: number): Generator<string[]> {
  const page = messageDatabase().prepare("SELECT rowid AS position, id FROM messages INDEXED BY messages_wait WHERE thread_id = ? AND kind = 'note' AND json_extract(json, '$.workerPermission') = 'open' AND rowid < ? ORDER BY rowid DESC LIMIT ?");
  for (let before = Number.MAX_SAFE_INTEGER, left = limit; left > 0; left -= PAUSED_PAGE) {
    const rows = page.all(threadId, before, Math.min(left, PAUSED_PAGE));
    yield rows.map((row) => String(row.id));
    if (rows.length < PAUSED_PAGE) return;
    before = Number(rows.at(-1)!.position);
  }
}
