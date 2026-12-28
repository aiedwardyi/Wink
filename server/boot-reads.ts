// Boot finders that read most of messages.db run once in a worker after the first paint; main applies the ids by key.
import { on } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { mailboxReceiptsOn, type ReceiptRow } from "./mailbox-receipts.ts";
import { activePathIdsOn, buildOptionalIndexes, chatJumpsOn, fillWorkerSteps, missingIndexes, quickAsksOn, readUnfilledSteps, saveJumps, storedHeadOn, unfilledStepChats, unreadJumpChats, type ChatJumps } from "./message-db.ts";
import { bootPaneWakes, isWakeNote, type PaneWakeChat } from "./pane-wake.ts";
import type { Message } from "./store.ts";
import { redactToolMessage } from "./tool-detail.ts";
import { reportNotes } from "./unlanded.ts";

export interface BootReadInput {
  dataDir: string;
  now: number;
  /** Open chats plus the threads of asks still running at the last shutdown. */
  askThreads: string[];
  /** Chats whose orbit-msg reports the unlanded header reads after paint. */
  reportThreads: string[];
  /** Every room and its tasks. */
  roomThreads: string[];
  /** Chats that track pane note delivery, and this device's id that marks a local note. */
  paneWakes: { chats: PaneWakeChat[]; deviceId: string };
}

export interface BootRows {
  receipts: ReceiptRow[];
  asks: Array<{ threadId: string; id: string; at: number }>;
  peerCards: Array<{ threadId: string; id: string }>;
  handed: Array<{ threadId: string; id: string; turnId?: string }>;
  /** Each report thread's note rows newest first, as far as unlanded.ts reads them. */
  reports: Array<{ threadId: string; notes: Message[] }>;
  /** Chats with stored local pane notes never delivered, in bot order. */
  paneWakes: Array<{ botId: string; threadId: string }>;
  /** Bots with a helper's note in a room that no turn took. */
  roomWakes: Array<{ botId: string; threadId: string }>;
}

const EMPTY: BootRows = { receipts: [], asks: [], peerCards: [], handed: [], reports: [], paneWakes: [], roomWakes: [] };
const TAIL_STEP_LIMIT = 64;
const INDEX_READ_ROWS = 1_000;

const isLocalWake = (message: Message, deviceId: string) =>
  !message.quiet && isWakeNote(message) && Boolean(message.text?.trim()) && message.origin === deviceId;

// Ordinary notes between reports can cite a repository too. Decode them a page at a time.
function* notesBack(page: StatementSync, threadId: string): Generator<Message> {
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const row = page.get(threadId, before, INDEX_READ_ROWS);
    if (!row?.notes) return;
    before = Number(row.first);
    // SAFETY: Each stored row is a Message, in descending rowid order.
    const messages = JSON.parse(`[${row.notes}]`) as Message[];
    for (const message of messages) yield redactToolMessage(message);
    if (messages.length < INDEX_READ_ROWS) return;
  }
}

/** Replies in the hand of a turn of this PC, from their index. */
export function handedOn(db: DatabaseSync): BootRows["handed"] {
  const synced = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sync_v2_frontier', 'sync_v2_identity')").all().length === 2;
  // The handoff changes the row's content origin, which survives a later reparent by another PC.
  const localHandoff = synced ? `AND NOT EXISTS (
    SELECT 1 FROM sync_v2_frontier f WHERE f.thread = m.thread_id AND f.kind = 'row' AND f.row_id = m.id
      AND json_extract(f.json, '$.value.comm.read.turnId') = json_extract(m.json, '$.comm.read.turnId')
      AND json_extract(f.json, '$.origin') <> (SELECT device FROM sync_v2_identity WHERE id = 1)
  )` : "";
  return db.prepare(`SELECT thread_id AS threadId, id, json_extract(json, '$.comm.read.turnId') AS turnId
    FROM messages m WHERE json_extract(json, '$.comm.read.state') = 'handed' ${localHandoff}`).all()
    .map(({ threadId, id, turnId }) => ({ threadId: String(threadId), id: String(id), ...(turnId != null && { turnId: String(turnId) }) }));
}

/** Runs in boot-reads-worker.ts on its own read-only handle; never call it on the thread that serves the app. */
export function findBootRows(input: BootReadInput, ready?: (part: BootProgress) => void): BootRows {
  const file = join(input.dataDir, "messages.db");
  if (!existsSync(file)) return EMPTY;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // New mail can arrive as soon as receipts go out. Recover only work from the same snapshot.
    db.exec("PRAGMA cache_size = -32768; BEGIN");
    // SAFETY: sqlite_master's name column is text.
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
    if (!tables.has("messages")) return EMPTY;

    const receipts = mailboxReceiptsOn(db, input.now);
    // The first new mail can wake a bot, whose turn takes along what a dead turn had in hand.
    const handed = handedOn(db);
    ready?.({ receipts, handed });

    const asks = input.askThreads.flatMap((threadId) => quickAsksOn(db, threadId).map((row) => ({ threadId, ...row })));
    // SAFETY: Both queries select the message table's typed thread id and id.
    const peerCards = db.prepare(`SELECT thread_id AS threadId, id FROM messages WHERE kind = 'options'
      AND json_extract(json, '$.card.requestId') IS NOT NULL AND json_extract(json, '$.card.tool') IN ('ask_bot', 'delegate_bot')`).all() as BootRows["peerCards"];

    // SAFETY: Selects a bot id checked to be text and the message table's typed thread id.
    const roomWakes = db.prepare(`SELECT DISTINCT json_extract(json, '$.roomWorker.botId') AS botId, thread_id AS threadId FROM messages
      WHERE thread_id IN (SELECT value FROM json_each(?)) AND kind = 'note'
      AND json_type(json, '$.roomWorker.botId') = 'text' AND json_extract(json, '$.roomWorker.delivered') IS NULL`)
      .all(JSON.stringify(input.roomThreads)) as BootRows["roomWakes"];

    const reply = "kind = 'activity' AND text IS NOT NULL AND json_extract(m.json, '$.comm.peer') = 'reply' AND json_extract(m.json, '$.comm.wake') = 1";
    const possible = db.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM messages WHERE thread_id = ?1 AND kind = 'note')
      OR EXISTS (SELECT 1 FROM messages m WHERE thread_id = ?1 AND ${reply})`);
    const eligible = `kind = 'note' OR (${reply})`;
    const relevant = `(role = 'user' AND kind = 'text' AND text IS NOT NULL) OR ${eligible}`;
    const held = db.prepare(`SELECT json FROM messages m WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?)) AND (${eligible})`);
    const tailStep = db.prepare(
      "SELECT rowid AS position, json_extract(json, '$.parentId') AS parentId, json_type(json, '$.parentId') AS parentType, " +
        `CASE WHEN ${relevant} THEN json END AS message FROM messages m WHERE thread_id = ? AND id = ?`,
    );
    let priorRow: StatementSync | undefined;
    let deep: StatementSync | undefined;
    function* tailBack(chat: PaneWakeChat): Generator<Message> {
      const { threadId, deliveredId, skippedId } = chat;
      const seen = new Set<string>();
      let id = storedHeadOn(db, threadId);
      while (id && !seen.has(id) && seen.size < TAIL_STEP_LIMIT) {
        if (id === skippedId || (id === deliveredId && !chat.pendingIds?.length)) return;
        // SAFETY: Rowid, parent and the stored message for rows that can open or close the window.
        const found = tailStep.get(threadId, id) as { position: number; parentId: string | null; parentType: string | null; message: string | null } | undefined;
        if (!found) return;
        seen.add(id);
        if (found.message) yield JSON.parse(found.message) as Message;
        else if (id === deliveredId) yield { id, at: 0, role: "bot", kind: "activity" };
        if (found.parentType === null) {
          priorRow ??= db.prepare("SELECT id FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1");
          // SAFETY: The query selects the message table's typed id.
          id = (priorRow.get(threadId, found.position) as { id: string } | undefined)?.id;
        } else id = found.parentId;
      }
      if (!id || seen.has(id)) return;
      // Long branches use the parent index. Keep the delivery boundary even when it isn't itself a note.
      const rest: string[] = [];
      for (const next of activePathIdsOn(db, threadId, id)) {
        if (seen.has(next) || next === skippedId) break;
        rest.push(next);
      }
      deep ??= db.prepare(`SELECT m.json FROM json_each(?) path CROSS JOIN messages m ON m.id = path.value
        WHERE m.thread_id = ? AND (m.id = ? OR ${relevant}) ORDER BY path.key`);
      for (const row of deep.iterate(JSON.stringify(rest), threadId, deliveredId)) yield JSON.parse(String(row.json)) as Message;
    }
    const paneWakes = input.paneWakes.chats.flatMap((chat) => {
      if (!possible.get(chat.threadId)) return [];
      let pendingIds = chat.pendingIds;
      if (pendingIds?.length) {
        pendingIds = [];
        for (const row of held.iterate(chat.threadId, JSON.stringify(chat.pendingIds))) {
          const message = JSON.parse(String(row.json)) as Message;
          if (isLocalWake(message, input.paneWakes.deviceId)) pendingIds.push(message.id);
        }
      }
      const tracked = { ...chat, pendingIds };
      return bootPaneWakes([tracked], () => tailBack(tracked), input.paneWakes.deviceId);
    });
    const recovery = { asks, peerCards, paneWakes, roomWakes };
    ready?.({ recovery });
    const page = db.prepare(`SELECT group_concat(json) AS notes, MIN(position) AS first FROM (
      SELECT rowid AS position, json FROM messages WHERE thread_id = ? AND kind = 'note' AND rowid < ? ORDER BY rowid DESC LIMIT ?
    )`);
    const reports = input.reportThreads.map((threadId) => ({ threadId, notes: [...reportNotes(notesBack(page, threadId))] }));
    return { receipts, handed, ...recovery, reports };
  } finally {
    db.close();
  }
}

/** Reads what building the missing indexes and copying the worker steps will read, so the thread that serves the app finds it in the system's cache; false when neither is due. */
export function readForMissingIndexes(dataDir: string): boolean {
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const missing = missingIndexes(db);
    const unfilled = unfilledStepChats(db);
    if (!missing.length && !unfilled.length) return false;
    // short statements: the app cannot quit while one runs
    const reads = missing.map(({ where }) => db.prepare(`SELECT COUNT(*) FROM messages NOT INDEXED WHERE rowid > ? AND rowid <= ? AND ${where}`));
    const last = Number(db.prepare("SELECT MAX(rowid) AS last FROM messages").get()!.last);
    for (let from = 0; from < last; from += INDEX_READ_ROWS) for (const read of reads) read.get(from, from + INDEX_READ_ROWS);
    for (const threadId of unfilled) readUnfilledSteps(db, threadId);
    return true;
  } finally {
    db.close();
  }
}

/** Where chats older than worker_steps branch, one chat at a time for saveJumps. */
export function* readUnreadJumps(dataDir: string): Generator<ChatJumps> {
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const threadId of unreadJumpChats(db)) yield chatJumpsOn(db, threadId);
  } finally {
    db.close();
  }
}

type Recovery = Omit<BootRows, "receipts" | "handed" | "reports">;
type BootProgress = Pick<BootRows, "receipts" | "handed"> | { recovery: Recovery };
type Reply = BootProgress | { reports: BootRows["reports"] } | { error: string } | { jumps: ChatJumps } | { indexesRead?: boolean };

let settleMail!: (found: { receipts: ReceiptRow[] | null; handed: BootRows["handed"] }) => void;
let settleRecovery!: (found: Recovery) => void;
let settleReports!: (found: BootRows["reports"]) => void;
let started: Promise<void> | undefined;
export const bootMail = new Promise<Parameters<typeof settleMail>[0]>((resolve) => { settleMail = resolve; });
export const bootRecovery = new Promise<Recovery>((resolve) => { settleRecovery = resolve; });
const reports = new Promise<BootRows["reports"]>((resolve) => { settleReports = resolve; });

export async function bootReads() {
  return { ...await bootRecovery, ...await bootMail, reports: await reports };
}

/** Spawns the worker once; call it from startupTiming.afterPaint so the read never competes with the first page. */
export function startBootReads(input: BootReadInput): Promise<void> {
  return started ??= Promise.resolve().then(() => runWorker(input)).catch((error: unknown) => {
    console.warn("boot reads failed", error);
    skipBootReads();
  });
}

/** A failed or skipped read cannot vouch for an empty mailbox. */
export function skipBootReads(): void {
  settleMail({ receipts: null, handed: [] });
  settleRecovery(EMPTY);
  settleReports([]);
}

async function runWorker(input: BootReadInput): Promise<void> {
  const source = new URL("./boot-reads-worker.ts", import.meta.url);
  const entry = existsSync(source) ? source : new URL("./boot-reads-worker.js", import.meta.url);
  const worker = new Worker(entry, { workerData: input, execArgv: entry.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [] });
  worker.unref();
  const messages = on(worker, "message", { close: ["exit"] });
  // SAFETY: boot-reads-worker.ts posts nothing else.
  const next = async () => (await messages.next()).value?.[0] as Reply | undefined;
  for (;;) {
    const reply = await next();
    if (!reply) throw new Error("the boot reads stopped before they finished");
    if ("receipts" in reply) settleMail(reply);
    else if ("recovery" in reply) settleRecovery(reply.recovery);
    else if ("error" in reply) {
      console.warn("boot reads failed", reply.error);
      skipBootReads();
      break;
    } else if ("reports" in reply) {
      // A missing database returns no progress messages.
      settleMail({ receipts: [], handed: [] });
      settleRecovery(EMPTY);
      settleReports(reply.reports);
      break;
    }
  }
  // a message without jumps ends the chats
  await saveJumps((async function* () {
    for (let part; (part = await next()) && "jumps" in part; ) yield part.jumps;
  })());
  for (let more; (more = await next()); ) if ("indexesRead" in more && more.indexesRead) await buildOptionalIndexes().then(fillWorkerSteps);
}
