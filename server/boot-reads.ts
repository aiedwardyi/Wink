// Boot finders that read most of messages.db run once in a worker after the first paint; main applies the ids by key.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { MAILBOX_RECEIPT_LIMIT, MAILBOX_RECEIPT_WINDOW_MS, type ReceiptRow } from "./mailbox-receipts.ts";
import { activePathIdsOn, buildOptionalIndexes, fillWorkerSteps, missingIndexes, notesBackOn, quickAsksOn, readUnfilledSteps, saveJumps, storedHeadOn, unfilledStepChats, unreadJumpsOn, type ChatJumps } from "./message-db.ts";
import { bootPaneWakes, endsNoteWindow, isWakeNote, type PaneWakeChat } from "./pane-wake.ts";
import type { Message } from "./store.ts";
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
export function findBootRows(input: BootReadInput): BootRows {
  const file = join(input.dataDir, "messages.db");
  if (!existsSync(file)) return EMPTY;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA cache_size = -32768");
    // SAFETY: sqlite_master's name column is text.
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name));
    if (!tables.has("messages")) return EMPTY;

    // SAFETY: The query selects a text key and the message table's typed id and time.
    // Partial index messages_note_at bounds this to keyed notes from the last window without walking every thread.
    const receipts = db.prepare("SELECT json_extract(json, '$.mailbox.key') AS key, id, at FROM messages WHERE kind = 'note' AND at >= ? AND json_type(json, '$.mailbox.key') = 'text' ORDER BY at DESC LIMIT ?")
      .all(input.now - MAILBOX_RECEIPT_WINDOW_MS, MAILBOX_RECEIPT_LIMIT) as ReceiptRow[];

    const asks = input.askThreads.flatMap((threadId) => quickAsksOn(db, threadId).map((row) => ({ threadId, ...row })));
    // SAFETY: Both queries select the message table's typed thread id and id.
    const peerCards = db.prepare(`SELECT thread_id AS threadId, id FROM messages WHERE kind = 'options'
      AND json_extract(json, '$.card.requestId') IS NOT NULL AND json_extract(json, '$.card.tool') IN ('ask_bot', 'delegate_bot')`).all() as BootRows["peerCards"];
    const reports = input.reportThreads.map((threadId) => ({ threadId, notes: [...reportNotes(notesBackOn(db, threadId))] }));

    // SAFETY: Selects a bot id checked to be text and the message table's typed thread id.
    const roomWakes = db.prepare(`SELECT DISTINCT json_extract(json, '$.roomWorker.botId') AS botId, thread_id AS threadId FROM messages
      WHERE thread_id IN (SELECT value FROM json_each(?)) AND kind = 'note'
      AND json_type(json, '$.roomWorker.botId') = 'text' AND json_extract(json, '$.roomWorker.delivered') IS NULL`)
      .all(JSON.stringify(input.roomThreads)) as BootRows["roomWakes"];

    const wakeNoteStmt = db.prepare("SELECT id, json FROM messages WHERE thread_id = ? AND kind = 'note'");
    const wakeReplyStmt = db.prepare(
      "SELECT id, json FROM messages WHERE thread_id = ? AND kind = 'activity' AND text IS NOT NULL " +
        "AND json_extract(json, '$.comm.peer') = 'reply' AND json_extract(json, '$.comm.wake') = 1",
    );
    const wakeRowsByThread = new Map<string, Map<string, Message>>();
    const wakeChats: PaneWakeChat[] = [];
    for (const chat of input.paneWakes.chats) {
      let rows = wakeRowsByThread.get(chat.threadId);
      if (!rows) {
        rows = new Map();
        // SAFETY: Both queries select the message table's typed id and stored Message JSON.
        for (const row of wakeNoteStmt.all(chat.threadId) as Array<{ id: string; json: string }>) {
          const parsed = JSON.parse(row.json) as Message;
          if (isLocalWake(parsed, input.paneWakes.deviceId)) rows.set(row.id, parsed);
        }
        for (const row of wakeReplyStmt.all(chat.threadId) as Array<{ id: string; json: string }>) {
          const parsed = JSON.parse(row.json) as Message;
          if (isLocalWake(parsed, input.paneWakes.deviceId)) rows.set(row.id, parsed);
        }
        wakeRowsByThread.set(chat.threadId, rows);
      }
      if (!rows.size) continue;
      // Stale or off-branch pendingIds cannot trigger a wake; keeping them would walk the whole branch to root.
      wakeChats.push({ ...chat, pendingIds: chat.pendingIds?.filter((id) => rows.has(id)) });
    }
    const tailStep = wakeChats.length
      ? db.prepare(
        "SELECT rowid AS position, json_extract(json, '$.parentId') AS parentId, json_type(json, '$.parentId') AS parentType, " +
          "CASE WHEN role = 'user' AND kind = 'text' AND text IS NOT NULL THEN json END AS userJson " +
          "FROM messages WHERE thread_id = ? AND id = ?",
      )
      : undefined;
    let priorRow: StatementSync | undefined;
    let userRow: StatementSync | undefined;
    const tailBack = (chat: PaneWakeChat): Iterable<Message> => {
      const head = storedHeadOn(db, chat.threadId);
      if (!head) return [];
      const wakeRows = wakeRowsByThread.get(chat.threadId)!;
      const pending = new Set(chat.pendingIds);
      return (function* () {
        const seen = new Set<string>();
        let past = false;
        let id: string | null | undefined = head;
        for (let steps = 0; id && !seen.has(id) && steps < TAIL_STEP_LIMIT; steps++) {
          if (id === chat.skippedId) return;
          const wake = wakeRows.get(id);
          if (id === chat.deliveredId) past = true;
          const held = pending.delete(id);
          if (wake && (!past || held)) {
            yield wake;
            return;
          }
          if (past && !pending.size) return;
          // SAFETY: Selects rowid, parentId string/type, and user-text JSON only when applicable.
          const found = tailStep!.get(chat.threadId, id) as { position: number; parentId: string | null; parentType: string | null; userJson: string | null } | undefined;
          if (!found) return;
          seen.add(id);
          if (found.userJson) {
            // SAFETY: Stored rows use the Message envelope.
            const message = JSON.parse(found.userJson) as Message;
            if (endsNoteWindow(message)) past = true;
            yield message;
          } else {
            yield { id, at: 0, role: "bot", kind: "activity" };
          }
          if (past && !pending.size) return;
          if (found.parentType === null) {
            priorRow ??= db.prepare("SELECT id FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1");
            // SAFETY: The query selects the message table's typed id.
            id = (priorRow.get(chat.threadId, found.position) as { id: string } | undefined)?.id ?? null;
          } else {
            id = found.parentId;
          }
        }
        if (!id || seen.has(id)) return;
        const rest: string[] = [];
        for (const nextId of activePathIdsOn(db, chat.threadId, id)) {
          if (seen.has(nextId)) break;
          seen.add(nextId);
          rest.push(nextId);
        }
        const skipAt = chat.skippedId ? rest.indexOf(chat.skippedId) : -1;
        const beforeSkip = skipAt >= 0 ? rest.slice(0, skipAt) : rest;
        if (pending.size) {
          const heldId = beforeSkip.find((rowId) => pending.has(rowId));
          if (heldId) {
            yield wakeRows.get(heldId)!;
            return;
          }
        }
        if (past) return;
        const delAt = chat.deliveredId ? beforeSkip.indexOf(chat.deliveredId) : -1;
        const windowIds = delAt >= 0 ? beforeSkip.slice(0, delAt) : beforeSkip;
        const firstWake = windowIds.findIndex((rowId) => wakeRows.has(rowId));
        if (firstWake < 0) return;
        userRow ??= db.prepare("SELECT CASE WHEN role = 'user' AND kind = 'text' AND text IS NOT NULL THEN json END AS userJson FROM messages WHERE thread_id = ? AND id = ?");
        for (let index = 0; index < firstWake; index++) {
          // SAFETY: Selects stored user-text Message JSON or NULL.
          const found = userRow.get(chat.threadId, windowIds[index]!) as { userJson: string | null } | undefined;
          if (!found?.userJson) continue;
          // SAFETY: Stored rows use the Message envelope.
          const message = JSON.parse(found.userJson) as Message;
          if (endsNoteWindow(message)) return;
        }
        yield wakeRows.get(windowIds[firstWake]!)!;
      })();
    };
    const paneWakes = wakeChats.flatMap((chat) => bootPaneWakes([chat], () => tailBack(chat), input.paneWakes.deviceId));

    return { receipts, asks, peerCards, handed: handedOn(db), reports, paneWakes, roomWakes };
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

/** Where chats older than worker_steps branch, for saveJumps. */
export function readUnreadJumps(dataDir: string): ChatJumps[] {
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return unreadJumpsOn(db);
  } finally {
    db.close();
  }
}

let settle!: (found: BootRows) => void;
let started: Promise<void> | undefined;
const rows = new Promise<BootRows>((resolve) => { settle = resolve; });

/** What the boot finders found; it settles after startBootReads or skipBootReads, and to empty rows when the worker failed. */
export function bootReads(): Promise<BootRows> {
  return rows;
}

/** Spawns the worker once; call it from startupTiming.afterPaint so the read never competes with the first page. */
export function startBootReads(input: BootReadInput): Promise<void> {
  // inside then(): a Worker that throws while starting settles the rows too
  return started ??= Promise.resolve().then(() => runWorker(input)).catch((error: unknown) => {
    console.warn("boot reads failed", error);
    settle(EMPTY);
  });
}

/** A shutdown before paint never starts the worker; the rows' waiters get empty rows instead of hanging. */
export function skipBootReads(): void {
  settle(EMPTY);
}

function runWorker(input: BootReadInput): Promise<void> {
  const source = new URL("./boot-reads-worker.ts", import.meta.url);
  const entry = existsSync(source) ? source : new URL("./boot-reads-worker.js", import.meta.url);
  const worker = new Worker(entry, { workerData: input, execArgv: entry.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [] });
  worker.unref();
  return new Promise<void>((resolve, reject) => {
    let answered = false;
    worker.once("message", (reply: { rows?: BootRows; error?: string }) => {
      answered = true;
      if (!reply.rows) console.warn("boot reads failed; this run recovers no boot rows", reply.error);
      settle(reply.rows ?? EMPTY);
      // The worker sends a second message only when there is a fill to finish.
      worker.once("message", ({ jumps }: { jumps: ChatJumps[] }) => resolve(buildOptionalIndexes().then(fillWorkerSteps).then(() => saveJumps(jumps))));
    });
    worker.once("error", reject);
    worker.once("exit", () => answered ? resolve() : reject(new Error("the boot reads stopped before they finished")));
  });
}
