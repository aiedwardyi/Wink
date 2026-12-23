import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { isVoiceLine } from "../shared/live-call.ts";
import { isAskUserCard } from "../shared/open-question.ts";
import type { BootRows } from "./boot-reads.ts";
import { afterMessageCommit, lastMessageAt, messageDatabase, readMessage, threadVersion, withMessageTransaction } from "./message-db.ts";
import { soonAfterWake, wakeClock } from "./pc-wake.ts";
import { dropPendingThreadPictures, hasThreadPictures, publishThreadPictures, publishUnsyncedPictures } from "./picture-sync.ts";
import { isRoomScope, type RoomThreads } from "./room-thread-sync.ts";
import type { Message, Store } from "./store.ts";
import { syncHold } from "./sync-hold.ts";
import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2, isConflictNotice, shared, THREAD_SYNC_POLL_MS } from "./thread-sync.ts";
import { noticesOnPath, onActivePath, pathHolds, storedLeaf } from "./thread-sync-path.ts";
import { createSyncEngine, syncContentHash, type LivePacketIngestResult, type RawSyncPacket } from "./thread-sync-v2-engine.ts";
import { initializeMigration, registerMigration, type MigrationProgress } from "./thread-sync-v2-migration.ts";
import { findConcurrentMerge, findReparentConflictResolutions, findSplit, findUnseen } from "./thread-sync-v2-split.ts";
import { ThreadSyncV2, type SettledQuestions, type SyncApplyResult, type SyncChange, type SyncGap, type SyncMerge, type SyncMutation, type SyncNotices, type SyncOptions, type SyncScope, type SyncSeen, type SyncSplit, type SyncUnseen } from "./thread-sync-v2.ts";

const FLUSH_DELAY_MS = 3_000;
const JOIN_WINDOW_MS = 10 * 60_000;
const MERGE_PAGE = 24;

interface MergePlan {
  batch: string;
  at: number;
  beforeSeq: number;
  oldLeaf: string | null;
  tip: string;
  rows: Array<Pick<Message, "id" | "parentId" | "answersCard" | "compaction"> & { origin?: string; oldParent: string | null }>;
}

interface Target {
  botId: string;
  botSyncId: string;
}

const storedTaskSchema = z.object({
  threadId: z.string(), botId: z.string(), botSyncId: z.string(), title: z.string(),
  createdAt: z.number(), deleted: z.number(), eligible: z.number(), cursor: z.number(),
});
type StoredTask = z.infer<typeof storedTaskSchema> & { receiveOnly?: boolean };

export interface LocalCommitNotice {
  botSyncId: string;
  threadId: string;
  writerId: string;
  firstSeq: number;
  lastSeq: number;
  /** The chat was deleted here: its task is gone, so only this commit says it was shared. */
  deleted?: true;
}

export interface LiveThreadProgress {
  botSyncId: string;
  threadId: string;
  seen: SyncSeen;
}

export interface LivePacketBatch {
  botSyncId: string;
  threadId: string;
  writerId: string;
  packets: readonly RawSyncPacket[];
}

export interface LiveIngestResult extends LivePacketIngestResult {
  deferred: boolean;
}

interface PathReader {
  settledQuestions(scope: SyncScope, after: number): Promise<SettledQuestions>;
  onPath(threadId: string, ids: string[]): Promise<boolean>;
  notices(scope: SyncScope, after: number, through: number): Promise<SyncNotices>;
  split(scope: SyncScope, main: string, own: string, leaf: string | null): Promise<SyncSplit | undefined>;
  unseen(scope: SyncScope, leaf: string | null, ends: Array<{ end: string; fresh: boolean }>): Promise<SyncUnseen>;
  merge(scope: SyncScope, main: string, others: string[], own: string | null): Promise<SyncMerge | undefined>;
}

export interface SyncStoreHost {
  store: Store;
  dataDir: string;
  deviceId: string;
  folder(): string | null;
  enabled(): boolean;
  target(threadId: string): Target | null;
  bots(): Target[];
  running(threadId: string): boolean;
  openThread?(): string | null;
  project(message: Message): Message;
  imported(botId: string): void;
  maintenance(): void | Promise<void>;
  /** Owners of `room-*` scopes; the store's bot calls go here for them. */
  rooms?: RoomThreads;
  /** Boot's notice finders, run off the main thread (boot-reads.ts); a saved task publishes only after its cleanup lands. */
  bootReads(): Promise<Pick<BootRows, "migration" | "conflicts">>;
  /** Settles once the first page has painted; the first poll waits for it. */
  painted?(): Promise<unknown>;
  /** Fires after a local transaction commits new packets for an eligible direct chat. */
  onLocalCommit?(commit: LocalCommitNotice): void;
  /** Whether the PC behind a chat sync writer has left, so its last updates may never reach the folder; without this every other PC has. */
  away?(writerId: string, threadId: string): boolean;
}

/** The cutover time v1 notices are cleaned from, or null before a cutover. */
export function migrationCutoverAt(dataDir: string): number | null {
  const path = join(dataDir, "thread-sync-v2-cutover.json");
  if (!existsSync(path)) return null;
  try {
    return z.object({ version: z.literal(2), cutoverAt: z.number().finite().nonnegative() }).parse(JSON.parse(readFileSync(path, "utf8"))).cutoverAt;
  } catch {
    return null;
  }
}

export function createThreadSyncV2Store(host: SyncStoreHost, enabled = true) {
  if (!enabled) return null;
  const ownership = new DatabaseSync(join(host.dataDir, "thread-sync-v2-owner.db"));
  // the open exclusive transaction is the single-writer lock; a server still exiting gets a few seconds to let go
  ownership.exec("PRAGMA busy_timeout = 5000");
  try {
    ownership.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    ownership.close();
    throw new Error(`chat sync v2: another Wink server holds the sync lock in ${host.dataDir}`, { cause: error });
  }
  const options: SyncOptions = { dataDir: host.dataDir, deviceId: host.deviceId, folder: join(host.dataDir, "sync-v2-staging"), staged: true };
  const engine = createSyncEngine(options);
  const writer = String(withMessageTransaction((db) => db.prepare("SELECT writer FROM sync_v2_identity WHERE id = 1").get()!.writer));
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const retry = new Set<string>();
  const deferredLive = new Set<string>();
  /** What the last look at another PC's leftovers went by, per chat. */
  const looked = new Map<string, string>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let worker: ThreadSyncV2 | undefined;
  let workerFolder: string | undefined;
  let queue = Promise.resolve();
  const migrationProgress = new Map<string, MigrationProgress>();
  let bytesPublished = 0;
  let republishing = 0;
  withMessageTransaction((db) => db.exec(`
    CREATE TABLE IF NOT EXISTS sync_v2_store (
      threadId TEXT PRIMARY KEY, botId TEXT NOT NULL, botSyncId TEXT NOT NULL,
      title TEXT NOT NULL, createdAt INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
      eligible INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sync_v2_pictures (id INTEGER PRIMARY KEY, thread TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_v2_migration_log (id INTEGER PRIMARY KEY, ended INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_v2_notices (thread TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_v2_cleaned (thread TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS sync_v2_replies (thread TEXT NOT NULL, question TEXT NOT NULL, reply TEXT NOT NULL, PRIMARY KEY(thread, question));
    CREATE TABLE IF NOT EXISTS sync_v2_joins (thread TEXT PRIMARY KEY, missed INTEGER NOT NULL, tip TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_v2_merges (
      id INTEGER PRIMARY KEY, batch TEXT NOT NULL, thread TEXT NOT NULL, row_id TEXT NOT NULL,
      old_parent TEXT, new_parent TEXT, old_leaf TEXT, new_leaf TEXT, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sync_v2_merges_thread ON sync_v2_merges(thread, id);
    CREATE TABLE IF NOT EXISTS sync_v2_merge_plans (thread TEXT PRIMARY KEY, plan TEXT NOT NULL, done INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sync_v2_conflict_changes ON sync_v2_changes(thread, cursor) WHERE conflict = 1;
    INSERT OR IGNORE INTO sync_v2_migration_log VALUES (1, 0);
  `));
  withMessageTransaction(initializeMigration);
  // CROSS JOIN keeps thread_state outer; a plain JOIN lets the planner scan every message, a full cold read at boot
  const noticeHeads = new Map(withMessageTransaction((db) => z.array(z.object({
    threadId: z.string(), leaf: z.string(), parent: z.string().nullable(),
  })).parse(db.prepare(`SELECT s.thread_id AS threadId, m.id AS leaf, json_extract(m.json, '$.parentId') AS parent
    FROM thread_state s CROSS JOIN messages m ON m.thread_id = s.thread_id AND m.id = s.active_leaf_id
    WHERE m.kind = 'activity' AND json_extract(m.json, '$.tool.name') = ?`)
    .all(`error: ${CONFLICT_NOTICE_V2}`))).map((notice) => [notice.threadId, notice]));

  /** The ends the PCs took off the screen, until this PC's lines there show or the person picks a version; true: not checked yet. "" stands for a chat's first look. */
  let hiddenEnds: Map<string, Map<string, boolean>> | undefined;
  /** Chats whose hidden ends all have their notice, until the screen changes. */
  const settledEnds = new Set<string>();
  /** The notice each chat's screen last moved away from: it comes along to the new end, unless a line hangs below it. */
  const leftNotices = new Map<string, string>();
  /** Chats whose first look found nothing hidden, for one write at the end of a poll. */
  const firstLooks: string[] = [];
  /** Made on first use, which is after the window shows: at open it would hold that up. */
  function hiddenTable(): DatabaseSync {
    const db = messageDatabase();
    db.exec("CREATE TABLE IF NOT EXISTS sync_v2_hidden (thread TEXT NOT NULL, leaf TEXT NOT NULL, PRIMARY KEY(thread, leaf)) WITHOUT ROWID");
    return db;
  }
  function hidden(threadId: string): Map<string, boolean> {
    if (!hiddenEnds) {
      hiddenEnds = new Map();
      for (const row of hiddenTable().prepare("SELECT thread, leaf FROM sync_v2_hidden").all()) hidden(String(row.thread)).set(String(row.leaf), false);
    }
    let ends = hiddenEnds.get(threadId);
    if (!ends) hiddenEnds.set(threadId, ends = new Map());
    return ends;
  }

  const room = (target: Target) => host.rooms && isRoomScope(target.botSyncId) ? host.rooms : undefined;
  const fresh = (threadId: string) => lastMessageAt(threadId) === null && !existsSync(join(host.dataDir, `messages-${threadId}.json`));

  function owns(target: Target, threadId: string): boolean {
    const group = host.store.groupByThread(threadId);
    const bot = host.store.botByThread(threadId);
    if (isRoomScope(target.botSyncId)) {
      return !bot && (!group || group.id === target.botId) && Boolean(host.rooms?.accepts(target.botId, threadId));
    }
    return !group && (!bot || bot.id === target.botId) && Boolean(host.store.bot(target.botId));
  }

  function taskOf(target: Target, threadId: string): { title: string; createdAt: number } | undefined {
    const rooms = room(target);
    return rooms ? rooms.task(target.botId, threadId) : host.store.taskByThread(target.botId, threadId);
  }

  /** `local` rows are this PC's own and skip the bot id mapping. */
  function applyTo(target: Target, threadId: string, changes: SyncChange[], local = false, pathChanged?: boolean): void {
    withMessageTransaction((db) => {
      const leaf = storedLeaf(db, threadId);
      // SAFETY: The sync engine validates each row before adding a change page.
      const parents = Object.fromEntries(changes.flatMap((change) => change.kind === "row" ? [[change.rowId, (change.value as Message).parentId ?? null]] : []));
      const moved = leaf ? db.prepare(`SELECT m.id, json_extract(m.json, '$.parentId') AS parent FROM json_each(?) c CROSS JOIN messages m ON m.thread_id = ? AND m.id = c.key
        WHERE json_extract(m.json, '$.parentId') IS NOT c.value`).all(JSON.stringify(parents), threadId).flatMap((row) => row.parent && pathHolds(db, threadId, leaf, new Set([String(row.id)])) ? [String(row.parent)] : []) : [];
      write(target, threadId, changes, local, pathChanged);
      const now = storedLeaf(db, threadId);
      const off = (id: string | null) => id && id !== now && !pathHolds(db, threadId, now, new Set([id]));
      if (leaf && off(leaf)) {
        settledEnds.delete(threadId);
        const end = aboveNotices(threadId, leaf);
        if (end && end !== leaf) leftNotices.set(threadId, leaf);
        if (end) moved.push(end);
      }
      for (const id of moved) {
        if (!off(id)) continue;
        // read first: after a restart the saved ends load here, and the new one is not checked yet
        const ends = hidden(threadId);
        hiddenTable().prepare("INSERT OR IGNORE INTO sync_v2_hidden VALUES (?, ?)").run(threadId, id);
        if (!ends.has(id!)) ends.set(id!, true);
        settledEnds.delete(threadId);
      }
    });
  }

  function write(target: Target, threadId: string, changes: SyncChange[], local: boolean, pathChanged?: boolean): void {
    const rooms = room(target);
    if (!rooms) return host.store.applySyncChanges(target.botId, threadId, changes, pathChanged);
    // SAFETY: The sync engine validates each row before adding a change page.
    rooms.apply(target.botId, threadId, local ? changes : changes.map((change) => change.kind === "row" ? { ...change, value: rooms.incoming(change.value as Message) } : change));
  }

  function stored(threadId: string): StoredTask | undefined {
    return withMessageTransaction((db) => storedTaskSchema.optional().parse(db.prepare("SELECT * FROM sync_v2_store WHERE threadId = ?").get(threadId)));
  }

  /** A cleared bot map mints new sync ids; chats stay on the old ones until this runs. */
  function followBotIds(): string[] {
    const wanted = new Map(host.bots().map((bot) => [bot.botId, bot.botSyncId]));
    const tasks = withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare("SELECT * FROM sync_v2_store").all()));
    const moved: string[] = [];
    for (const task of tasks) {
      const botSyncId = wanted.get(task.botId);
      if (!botSyncId) continue;
      const rebound = engine.rebind(task.threadId, botSyncId);
      if (botSyncId === task.botSyncId) {
        if (rebound) moved.push(task.threadId);
        continue;
      }
      withMessageTransaction((db) => {
        db.prepare("UPDATE sync_v2_store SET botSyncId = ? WHERE threadId = ?").run(botSyncId, task.threadId);
        db.prepare("UPDATE sync_v2_migration SET bot = ? WHERE thread = ?").run(botSyncId, task.threadId);
      });
      moved.push(task.threadId);
    }
    return moved;
  }

  /** Null for a room thread while sync is off; one with earlier rows is seeded like a legacy thread. */
  function register(threadId: string, target: Target, legacy = false): StoredTask | null {
    const task = taskOf(target, threadId);
    const existing = stored(threadId);
    if (!existing && room(target) && !host.enabled()) return null;
    if (!existing) withMessageTransaction((db) => db.prepare(
      "INSERT OR IGNORE INTO sync_v2_store(threadId, botId, botSyncId, title, createdAt, eligible) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(threadId, target.botId, target.botSyncId, task?.title ?? "New task", task?.createdAt ?? 0, Number(fresh(threadId))));
    const saved = existing ?? stored(threadId)!;
    if (legacy && !withMessageTransaction((db) => db.prepare("SELECT 1 FROM sync_v2_migration WHERE thread = ?").get(threadId))) {
      withMessageTransaction((db) => db.prepare("UPDATE sync_v2_store SET eligible = 0 WHERE threadId = ?").run(threadId));
      saved.eligible = 0;
    }
    if (!saved.eligible) withMessageTransaction((db) => registerMigration(db, { botSyncId: target.botSyncId, threadId }, saved.title, saved.createdAt));
    return saved;
  }

  /** Moves with every committed write to a chat's rows or head; a worker's answer holds only while it stays. */
  const chatStamp = (threadId: string) => `${threadVersion(threadId)}:${withMessageTransaction((db) => storedLeaf(db, threadId))}`;

  function waiting(change: SyncChange): change is SyncChange & { value: Message } {
    if (change.kind !== "row") return false;
    // SAFETY: The sync engine validates each row before adding a change page.
    const row = change.value as Message;
    return isAskUserCard(row) && !row.card?.answered && !row.card?.dismissed;
  }

  /** This chat began here and that line never went out, as in a routine's own chat: the other PCs got no more than its name. */
  function ownChat(task: StoredTask): boolean {
    return Boolean(task.eligible && !room(task) && withMessageTransaction((db) => db.prepare(`SELECT 1 FROM messages m WHERE thread_id = ?
      AND json_extract(json, '$.parentId') IS NULL AND COALESCE(json_extract(json, '$.tool.name'), '') NOT IN (?, ?)
      AND NOT EXISTS (SELECT 1 FROM sync_v2_frontier WHERE thread = m.thread_id AND kind = 'row' AND row_id = m.id) LIMIT 1`)
      .get(task.threadId, `error: ${CONFLICT_NOTICE}`, `error: ${CONFLICT_NOTICE_V2}`)));
  }

  function showsOwn(task: StoredTask): boolean {
    const leaf = aboveNotices(task.threadId, withMessageTransaction((db) => storedLeaf(db, task.threadId)));
    return Boolean(leaf && !engine.variants(task, "row", leaf).length && ownChat(task));
  }

  function nextPage(task: StoredTask) {
    const page = engine.changes(task, task.cursor);
    if (!page.length) return undefined;
    const deleted = engine.deletion(task).deleted && (Boolean(task.deleted) || !ownChat(task));
    const own = page.some((change) => change.kind === "head") && showsOwn(task);
    const changes = deleted && task.deleted ? [] : page.filter((change) => change.kind === "delete" ? deleted : change.kind !== "head" || !own);
    const moves = room(task) ? false : host.store.syncPathChange(task.botId, task.threadId, underNotice(task, changes).changes);
    return { changes, cursor: page.at(-1)!.cursor, moves, revive: Boolean(task.deleted && !deleted) };
  }

  function currentTarget(task: StoredTask, starting = false): boolean {
    if (!owns(task, task.threadId)) return false;
    const target = host.target(task.threadId);
    if (target) return target.botId === task.botId && target.botSyncId === task.botSyncId;
    if (taskOf(task, task.threadId)) {
      // A routine can claim a task after this PC shared its title.
      if (starting && !room(task)) task.receiveOnly = Boolean(engine.seen(task.threadId)[writer]);
      if (!task.receiveOnly) return false;
    } else if (!task.deleted && (task.cursor || task.createdAt)) return false;
    return Boolean(room(task)) || host.bots().some((bot) => bot.botId === task.botId && bot.botSyncId === task.botSyncId);
  }

  function consume(task: StoredTask, { changes, cursor, revive }: { changes: SyncChange[]; cursor: number; revive: boolean }, moves: boolean, settled?: SettledQuestions): void {
    withMessageTransaction((db) => {
      if (!currentTarget(task)) throw new Error("Chat sync target changed");
      const prior = db.prepare("SELECT deleted FROM sync_v2_store WHERE threadId = ?").get(task.threadId);
      if (prior?.deleted !== task.deleted) throw new Error("Chat sync deletion changed");
      if (revive) restore(task);
      if (settled) for (const change of changes) {
        const answer = settled.get(change.rowId);
        if (!answer || !waiting(change)) continue;
        change.value = { ...change.value, card: answer.card };
        if (answer.reply) db.prepare("INSERT OR REPLACE INTO sync_v2_replies VALUES (?, ?, ?)").run(task.threadId, change.rowId, answer.reply);
      }
      applyChanges(task, changes, moves);
      const deleted = changes.some((change) => change.kind === "delete");
      if (deleted) {
        db.prepare("DELETE FROM sync_v2_pictures WHERE thread = ?").run(task.threadId);
        db.prepare("DELETE FROM sync_v2_replies WHERE thread = ?").run(task.threadId);
      }
      // A typed answer lives on its own row once that row lands, even across a restart.
      const replies = db.prepare(`DELETE FROM sync_v2_replies WHERE thread = ? AND reply IN
        (SELECT row_id FROM sync_v2_changes WHERE thread = ? AND cursor > ? AND cursor <= ? AND kind = 'row') RETURNING question`)
        .all(task.threadId, task.threadId, task.cursor, cursor);
      for (const { question } of replies) {
        const rowId = String(question);
        const value = engine.variants(task, "row", rowId)[0]?.version.value;
        if (value) applyChanges(task, [{ cursor, kind: "row", rowId, value, conflict: false }], false);
      }
      // SAFETY: The sync engine validates metadata before adding a change page.
      const metadata = changes.findLast((change) => change.kind === "metadata")?.value as Pick<StoredTask, "title" | "createdAt"> | undefined;
      const saved = db.prepare(`UPDATE sync_v2_store SET cursor = ?, title = COALESCE(?, title),
        createdAt = COALESCE(?, createdAt), deleted = ?
        WHERE threadId = ? AND botId = ? AND botSyncId = ? AND cursor = ? RETURNING *`)
        .get(cursor, metadata?.title ?? null, metadata?.createdAt ?? null, deleted ? 1 : revive ? 0 : task.deleted,
          task.threadId, task.botId, task.botSyncId, task.cursor);
      if (!saved) throw new Error("Chat sync cursor changed");
      afterMessageCommit(() => Object.assign(task, saved));
    });
  }

  /** Lands the next page; false when there is none. */
  async function land(task: StoredTask, transport: PathReader, questions: () => Promise<SettledQuestions>): Promise<boolean> {
    const page = nextPage(task);
    if (!page) return false;
    const asks = page.changes.some(waiting);
    const stamp = asks || Array.isArray(page.moves) ? chatStamp(task.threadId) : undefined;
    const settled = asks ? await questions() : undefined;
    const moves = Array.isArray(page.moves) ? await transport.onPath(task.threadId, page.moves) : page.moves;
    if (stamp !== undefined) {
      // the chat moved or a turn began while the worker read, so the page is asked about again
      if (host.running(task.threadId) || chatStamp(task.threadId) !== stamp) return true;
    }
    consume(task, page, moves, settled);
    return true;
  }

  /** Equal peer tips omit the PC-local notice above them. */
  function underNotice(task: StoredTask, changes: SyncChange[]) {
    let notice = noticeHeads.get(task.threadId);
    const lifted = changes.map((change) => {
      if (change.kind === "head" && notice && change.value === notice.parent) return { ...change, value: notice.leaf };
      if (change.kind === "head" || change.kind === "delete") notice = undefined;
      return change;
    });
    return { changes: lifted, notice };
  }

  function applyChanges(task: StoredTask, changes: SyncChange[], pathChanged?: boolean): void {
    const { changes: lifted, notice } = underNotice(task, changes);
    applyTo(task, task.threadId, lifted, false, pathChanged);
    if (!notice) afterMessageCommit(() => noticeHeads.delete(task.threadId));
  }

  function restore(task: StoredTask): void {
    const metadata = storedTaskSchema.pick({ title: true, createdAt: true }).parse(engine.variants(task, "metadata")[0]?.version.value ?? task);
    applyTo(task, task.threadId, [{ cursor: 0, kind: "metadata", rowId: "", value: metadata, conflict: false }]);
    let after = "";
    for (;;) {
      const rows = engine.recoveryRows(task, after);
      if (!rows.length) break;
      applyTo(task, task.threadId, rows);
      after = rows.at(-1)!.rowId;
    }
    const head = engine.variants(task, "head")[0];
    if (head) applyTo(task, task.threadId, [{ cursor: 0, kind: "head", rowId: "", value: head.version.value, conflict: false }]);
    withMessageTransaction((db) => db.prepare("UPDATE sync_v2_store SET title = ?, createdAt = ?, deleted = 0 WHERE threadId = ?")
      .run(metadata.title, metadata.createdAt, task.threadId));
  }

  /** The conflict changes notifyConflict has not looked at: after its last check, through the newest. */
  function newConflict(task: StoredTask, db: DatabaseSync): { after: number; through: number } | undefined {
    const through = Number(db.prepare("SELECT cursor FROM sync_v2_changes WHERE thread = ? AND conflict = 1 AND cursor <= ? ORDER BY cursor DESC LIMIT 1")
      .get(task.threadId, task.cursor)?.cursor ?? 0);
    const after = Number(db.prepare("SELECT cursor FROM sync_v2_notices WHERE thread = ?").get(task.threadId)?.cursor ?? 0);
    return through > after ? { after, through } : undefined;
  }

  async function checkConflict(task: StoredTask, transport: PathReader): Promise<void> {
    while (!host.running(task.threadId)) {
      const unchecked = withMessageTransaction((db) => newConflict(task, db));
      if (!unchecked) return checkUnseen(task, transport);
      const stamp = chatStamp(task.threadId);
      const { conflicted, notices } = await transport.notices(task, unchecked.after, unchecked.through);
      if (chatStamp(task.threadId) === stamp) notifyConflict(task, notices, () => conflicted);
    }
  }

  async function checkUnseen(task: StoredTask, transport: PathReader): Promise<void> {
    const { threadId } = task;
    while (!settledEnds.has(threadId) && !task.deleted && !host.running(threadId)) {
      const ends = new Map(hidden(threadId));
      const first = !ends.delete("");
      const own = first && ownHead(threadId);
      const leaf = withMessageTransaction((db) => storedLeaf(db, threadId));
      if (own && own !== leaf && !ends.has(own)) ends.set(own, true);
      if (!ends.size) {
        settledEnds.add(threadId);
        if (!first) return;
        hidden(threadId).set("", false);
        firstLooks.push(threadId);
        return;
      }
      const stamp = chatStamp(threadId);
      const unseen = await transport.unseen(task, leaf, [...ends].map(([end, fresh]) => ({ end, fresh })));
      if (host.running(threadId) || chatStamp(threadId) !== stamp) continue;
      withMessageTransaction((db) => {
        const left = leftNotices.get(threadId);
        const below = left && db.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ?").get(threadId, left);
        if (unseen.bare) addNotice(task, db, below ? undefined : left);
        keepHidden(threadId, ["", ...unseen.ends]);
        afterMessageCommit(() => settledEnds.add(threadId));
      });
    }
  }

  function keepHidden(threadId: string, ends: string[]): void {
    const db = hiddenTable();
    db.prepare("DELETE FROM sync_v2_hidden WHERE thread = ?").run(threadId);
    for (const end of ends) db.prepare("INSERT INTO sync_v2_hidden VALUES (?, ?)").run(threadId, end);
    afterMessageCommit(() => hiddenEnds?.set(threadId, new Map(ends.map((end) => [end, false]))));
  }

  /** `onPath`: a worker already walked the active path; those notice ids are read again by key. A rewind in the seconds before boot's worker replies can leave one off the path; the next row that clashes notices again. */
  function notifyConflict(task: StoredTask, onPath: string[], conflicted = (after: number, through: number) => engine.conflicted(task, after, through)): void {
    if (host.running(task.threadId)) return;
    withMessageTransaction((db) => {
      const unchecked = newConflict(task, db);
      if (!unchecked) return;
      db.prepare("INSERT INTO sync_v2_notices VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET cursor = excluded.cursor")
        .run(task.threadId, unchecked.through);
      if (task.deleted || !conflicted(unchecked.after, unchecked.through)) return;
      if (!onPath.some((id) => host.store.row(task.threadId, id))) addNotice(task, db);
    });
  }

  function addNotice(task: StoredTask, db: DatabaseSync, id: string = randomUUID()): void {
    const parent = storedLeaf(db, task.threadId);
    // a notice the head sits on is on the path, also one the worker read before
    if (parent && noticeHeads.get(task.threadId)?.leaf === parent) return;
    const message: Message = { id, at: Date.now(), parentId: parent, role: "bot", kind: "activity", tool: { name: `error: ${CONFLICT_NOTICE_V2}`, ok: false } };
    applyTo(task, task.threadId, [
      { cursor: 0, kind: "row", rowId: message.id, value: message, conflict: false },
      { cursor: 0, kind: "head", rowId: "", value: message.id, conflict: false },
    ], true);
    afterMessageCommit(() => noticeHeads.set(task.threadId, { threadId: task.threadId, leaf: message.id, parent: message.parentId ?? null }));
  }

  /** `ids` are the boot worker's v1 notices; sync_v2_cleaned marks the task so the finder runs once, and sync_v2_notices stays notifyConflict's memo. */
  function removeMigrationNotices(task: StoredTask, ids: string[]): void {
    if (host.running(task.threadId)) return;
    withMessageTransaction((db) => {
      if (!db.prepare("SELECT 1 FROM sync_v2_notices WHERE thread = ?").get(task.threadId)) return;
      if (ids.length && !engine.hadNativeConflict(task)) host.store.removeSyncNotices(task.threadId, ids);
      db.prepare("INSERT OR IGNORE INTO sync_v2_cleaned VALUES (?)").run(task.threadId);
    });
  }

  for (const bot of host.store.bots) {
    for (const task of host.store.tasks(bot.id)) {
      const target = host.target(task.threadId);
      if (target) register(task.threadId, target);
    }
  }
  const saved = withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare("SELECT * FROM sync_v2_store").all()));
  // a task's notices are cleaned before its first flush; until then publish waits
  const cleaning = new Map<string, StoredTask>();
  for (const task of saved) {
    if (!owns(task, task.threadId)) continue;
    cleaning.set(task.threadId, task);
    const change: SyncChange = task.deleted
      ? { cursor: 0, kind: "delete", rowId: "", value: { deletedAt: 0 }, conflict: false }
      : { cursor: 0, kind: "metadata", rowId: "", value: { title: task.title, createdAt: task.createdAt }, conflict: false };
    const current = taskOf(task, task.threadId);
    // A pull registers the thread before any metadata or messages arrive.
    const pending = !current && !room(task) && !task.cursor && task.createdAt === 0 && task.title === "New task" && fresh(task.threadId);
    if (task.deleted || (!pending && (!current || current.title !== task.title || current.createdAt !== task.createdAt))) {
      applyTo(task, task.threadId, [change]);
    }
    if (!task.eligible) continue;
    const page = nextPage(task);
    // a page only the worker can place lands with the first pull
    if (page && !Array.isArray(page.moves) && !page.changes.some(waiting) && currentTarget(task)) consume(task, page, page.moves);
  }
  // per task: one chat's bad row must not leave the rest uncleaned
  const isolated = (threadId: string, work: () => void) => {
    try {
      work();
    } catch (error) {
      console.warn("chat sync v2: boot notice cleanup failed", threadId, error);
    }
  };
  const cleaned = host.bootReads().then((rows) => {
    for (const { threadId, ids } of rows.migration) {
      const task = cleaning.get(threadId);
      if (task) isolated(threadId, () => removeMigrationNotices(task, ids));
    }
    for (const { threadId, notices } of rows.conflicts) {
      const task = cleaning.get(threadId);
      if (task?.eligible) isolated(threadId, () => notifyConflict(task, notices));
    }
  }).catch((error: unknown) => console.warn("chat sync v2: boot notice cleanup failed", error)).finally(() => cleaning.clear());
  // the cleanup is awaited outside serial(): a task in it flushes when it lands, not on a retry timer, and other tasks don't queue behind it
  let closed = false;
  const flushNow = async (threadId: string) => {
    if (cleaning.has(threadId)) await cleaned;
    // close() drained the queue without this flush; running it now would reopen the worker
    if (closed) return "skipped" as const;
    return serial(() => flush(threadId));
  };

  /** The row above this PC's own notices: the parent the other PCs know. */
  function aboveNotices(threadId: string, id: string | null): string | null {
    const visited = new Set<string>();
    while (id && !visited.has(id)) {
      visited.add(id);
      // by key: a synced write to an unloaded chat must not load the whole transcript
      const parent = host.store.row(threadId, id);
      if (!parent || !isConflictNotice(parent)) break;
      id = parent.parentId ?? null;
    }
    return id;
  }

  function project(threadId: string, target: Target, mutations: SyncMutation[], lifted = false): SyncMutation[] {
    if (!mutations.some((mutation) => mutation.kind === "row" || mutation.kind === "head")) return mutations;
    const lift = (id: string | null) => lifted ? id : aboveNotices(threadId, id);
    return mutations.flatMap((mutation): SyncMutation[] => {
      if (mutation.kind === "head") return [{ kind: "head", value: lift(mutation.value) }];
      if (mutation.kind !== "row") return [mutation];
      const projected = room(target)?.outgoing(host.project(mutation.value)) ?? host.project(mutation.value);
      const { messages: rows } = shared({ title: "", createdAt: 0, messages: [projected], activeLeafId: null });
      return rows.map((row): SyncMutation => {
        const out: Extract<SyncMutation, { kind: "row" }> = { kind: "row", value: { ...row, parentId: lift(row.parentId ?? null) } };
        if (mutation.origin) out.origin = mutation.origin;
        return out;
      });
    });
  }

  const stopPictureCleanup = host.store.onChange((change) => {
    if (change.type !== "thread.deleted") return;
    try {
      dropPendingThreadPictures(host.dataDir, change.threadId);
    } catch (error) {
      console.warn("picture sync: delete cleanup failed", error);
    }
  });

  function notifyLocalCommit(commit: LocalCommitNotice | null): void {
    if (!commit || !host.onLocalCommit || isRoomScope(commit.botSyncId)) return;
    try {
      host.onLocalCommit(commit);
    } catch (error) {
      console.warn("chat sync v2: live commit listener failed", commit.threadId, error);
    }
  }

  host.store.setSyncWriter((threadId, mutations, write) => {
    if (host.store.importingSync) {
      withMessageTransaction((db) => {
        write();
        if (mutations.some((mutation) => mutation.kind === "delete")) {
          db.prepare("UPDATE sync_v2_store SET deleted = 1 WHERE threadId = ?").run(threadId);
          db.prepare("DELETE FROM sync_v2_pictures WHERE thread = ?").run(threadId);
          db.prepare("DELETE FROM sync_v2_replies WHERE thread = ?").run(threadId);
        }
      });
      return;
    }
    const target = host.target(threadId) ?? (mutations.some((mutation) => mutation.kind === "delete") ? stored(threadId) : null);
    if (!target) return write();
    const outcome = withMessageTransaction(() => {
      const task = register(threadId, target);
      if (!task) {
        write();
        return { changed: false, commit: null };
      }
      const beforeSeq = engine.seen(threadId)[writer] ?? 0;
      const outgoing = project(threadId, target, mutations).filter((mutation) => {
        const rowId = mutation.kind === "row" ? mutation.value.id : "";
        const variants = engine.variants(task, mutation.kind, rowId);
        return variants.length !== 1 || JSON.stringify(variants[0].version.value) !== JSON.stringify(mutation.value);
      });
      const metadata = taskOf(target, threadId);
      if (metadata && !outgoing.some((mutation) => mutation.kind === "metadata" || mutation.kind === "delete")) {
        if (!engine.variants(task, "metadata").length || task.title !== metadata.title || task.createdAt !== metadata.createdAt) {
          outgoing.unshift({ kind: "metadata", value: { title: metadata.title, createdAt: metadata.createdAt } });
        }
      }
      engine.commit(task, outgoing, undefined, (db) => {
        write();
        // a local write revives a deleted thread, so a restart must not replay the delete
        if (task.deleted && outgoing.some((mutation) => mutation.kind !== "delete")) {
          db.prepare("UPDATE sync_v2_store SET deleted = 0 WHERE threadId = ?").run(threadId);
          task.deleted = 0;
        }
        for (const mutation of outgoing) {
          if (mutation.kind === "metadata") {
            db.prepare("UPDATE sync_v2_store SET title = ?, createdAt = ?, deleted = 0 WHERE threadId = ?")
              .run(mutation.value.title, mutation.value.createdAt, threadId);
          } else if (mutation.kind === "delete") {
            db.prepare("UPDATE sync_v2_store SET deleted = 1 WHERE threadId = ?").run(threadId);
            db.prepare("DELETE FROM sync_v2_pictures WHERE thread = ?").run(threadId);
            db.prepare("DELETE FROM sync_v2_replies WHERE thread = ?").run(threadId);
          } else if (mutation.kind === "row" && hasThreadPictures(mutation.value)) {
            db.prepare("INSERT INTO sync_v2_pictures(thread, json) VALUES (?, ?)").run(threadId, JSON.stringify(mutation.value));
          }
        }
      });
      const afterSeq = engine.seen(threadId)[writer] ?? 0;
      const commit: LocalCommitNotice | null = task.eligible && outgoing.length > 0 && afterSeq > beforeSeq
        ? { botSyncId: task.botSyncId, threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq }
        : null;
      if (commit && outgoing.some((mutation) => mutation.kind === "delete")) commit.deleted = true;
      return { changed: outgoing.length > 0, commit };
    });
    if (mutations.some((mutation) => mutation.kind === "delete"
      || (mutation.kind === "head" && mutation.value !== noticeHeads.get(threadId)?.leaf))) noticeHeads.delete(threadId);
    if (hidden(threadId).size > 1 && mutations.some((mutation) => mutation.kind === "head")) {
      settledEnds.delete(threadId);
      // a head on its own is a version the person picked
      if (mutations.length === 1) withMessageTransaction(() => keepHidden(threadId, [""]));
    }
    if (outcome.changed) schedule(threadId);
    notifyLocalCommit(outcome.commit);
  });

  async function client(): Promise<ThreadSyncV2 | null> {
    const folder = host.folder();
    if (!host.enabled() || !folder) return null;
    if (worker && (workerFolder !== folder || worker.failed)) {
      await worker.close();
      worker = undefined;
    }
    if (!worker) {
      worker = new ThreadSyncV2({ ...options, folder });
      workerFolder = folder;
    }
    return worker;
  }

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work);
    queue = next.then(() => {}, (error) => console.warn("chat sync v2:", error));
    return next;
  }

  async function flush(threadId: string): Promise<"running" | "written" | "skipped"> {
    if (host.running(threadId) || cleaning.has(threadId)) return "running";
    const task = stored(threadId);
    if (!task?.eligible) return "skipped";
    if (await resumeMerge(task)) return "running";
    if (deferredLive.has(threadId)) {
      const deferred = await projectLive(task);
      if (deferred || host.running(threadId)) return "running";
    }
    const transport = await client();
    if (!transport) return "skipped";
    if (host.running(threadId)) return "running";
    const folder = workerFolder!;
    bytesPublished += (await transport.flush(task, undefined, engine.seen(task.threadId)[writer] ?? 0)).bytesWritten;
    setImmediate(() => {
      if (closed || !host.enabled() || host.folder() !== folder) return;
      try {
        flushPictures(threadId, folder);
      } catch (error) {
        console.warn("picture sync: publish failed", error);
      }
    }).unref();
    return "written";
  }

  function flushPictures(threadId: string, folder: string): void {
    if (stored(threadId)?.deleted || !host.target(threadId)) return;
    for (;;) {
      const queued = withMessageTransaction((db) => z.array(z.object({ id: z.number(), json: z.string() })).parse(
        db.prepare("SELECT id, json FROM sync_v2_pictures WHERE thread = ? ORDER BY id LIMIT 128").all(threadId)));
      if (!queued.length) return;
      const rows = new Set(queued.map(({ json }) => (JSON.parse(json) as Message).id));
      const messages = [...rows].flatMap((id) => host.store.row(threadId, id) ?? []);
      if (!publishThreadPictures({ folder, dataDir: host.dataDir, threadId, messages })) return;
      withMessageTransaction((db) => db.prepare("DELETE FROM sync_v2_pictures WHERE thread = ? AND id <= ?").run(threadId, queued.at(-1)!.id));
    }
  }

  function publish(threadId: string): Promise<"running" | "written" | "skipped"> {
    return flushNow(threadId).then((result) => {
      if (result === "running") schedule(threadId);
      else if (result === "written") retry.delete(threadId);
      return result;
    }, () => {
      retry.add(threadId);
      return "skipped" as const;
    });
  }

  function schedule(threadId: string): void {
    if (timers.has(threadId)) return;
    const timer = setTimeout(() => {
      timers.delete(threadId);
      void publish(threadId);
    }, FLUSH_DELAY_MS);
    timer.unref?.();
    timers.set(threadId, timer);
  }

  async function pull(threadId: string, target = host.target(threadId)): Promise<void> {
    if (!host.enabled() || !target || host.running(threadId) || !owns(target, threadId)) return;
    const task = register(threadId, target);
    if (!task?.eligible || task.botId !== target.botId || task.botSyncId !== target.botSyncId || !currentTarget(task, true)) return;
    const transport = await client();
    if (!transport || host.running(threadId)) return;
    if (await resumeMerge(task)) return;
    const pulled = await transport.pull(task);
    if (!host.enabled() || host.folder() !== workerFolder || host.running(threadId)) return;
    const cursor = task.cursor;
    const own = ownHead(threadId);
    await adopt(task, transport);
    await resolveHeads(task, transport, task.cursor !== cursor || !hidden(threadId).has(""), own);
    await checkConflict(task, transport);
    if (!host.running(threadId)) deferredLive.delete(threadId);
    if (task.cursor !== cursor && !room(target)) host.store.applySyncImport(() => host.imported(target.botId));
    if (!host.enabled() || host.folder() !== workerFolder) return;
    const applied = syncHold.pulled(workerFolder!, task, pulled.heads);
    if (room(target)) return;
    const gaps = missingUpdates(pulled, applied).filter((gap) => host.away?.(gap.writer, threadId) ?? true);
    // leftovers no message stands on wait: asked about again only once something came in or went out
    const look = gaps.length ? JSON.stringify([workerFolder, task.cursor, gaps, pulled.held]) : "";
    if (look && look !== looked.get(threadId)) await transport.relay(task, gaps);
    looked.set(threadId, look);
  }

  /** The applied updates that a message in the folder builds on and no file there holds: other PCs wait for them. */
  function missingUpdates({ named = {}, held = {} }: SyncApplyResult, applied: Map<string, number>): SyncGap[] {
    const gaps: SyncGap[] = [];
    for (const [writer, seq] of Object.entries(named)) {
      const through = Math.min(seq, applied.get(writer) ?? 0);
      let next = 1;
      for (const [first, last] of [...held[writer] ?? []].sort((a, b) => a[0] - b[0])) {
        if (first > through) break;
        if (first > next) gaps.push({ writer, first: next, last: first - 1 });
        next = Math.max(next, last + 1);
      }
      if (next <= through) gaps.push({ writer, first: next, last: through });
    }
    return gaps;
  }

  function resolveReparentConflicts(task: StoredTask): void {
    const resolved = withMessageTransaction((db) => {
      const unchecked = newConflict(task, db);
      if (!unchecked) return [];
      const ids = new Set<string>();
      const stmt = db.prepare(`SELECT cursor, kind, row_id AS id FROM sync_v2_changes
        WHERE thread = ? AND conflict = 1 AND cursor > ? AND cursor <= ? ORDER BY cursor LIMIT 128`);
      for (let after = unchecked.after; ;) {
        // SAFETY: Selects integer cursor, sync kind, and row id from sync_v2_changes.
        const page = stmt.all(task.threadId, after, task.cursor) as Array<{ cursor: number; kind: string; id: string }>;
        for (const entry of page) {
          if (entry.kind === "row" && entry.id) ids.add(entry.id);
        }
        if (page.length < 128) break;
        after = page.at(-1)!.cursor;
      }
      return ids.size ? findReparentConflictResolutions(db, engine, task, [...ids]) : [];
    });
    if (!resolved.length) return;
    const beforeSeq = engine.seen(task.threadId)[writer] ?? 0;
    for (let i = 0; i < resolved.length; i += 120) {
      const chunk = resolved.slice(i, i + 120);
      const mutations: SyncMutation[] = chunk.map((entry) => {
        const out: Extract<SyncMutation, { kind: "row" }> = { kind: "row", value: entry.message };
        if (entry.origin) out.origin = entry.origin;
        return out;
      });
      const changes: SyncChange[] = chunk.map((entry) => ({
        cursor: 0, kind: "row", rowId: entry.message.id, value: entry.message, conflict: false,
      }));
      // Frontier rows already carry outgoing sync ids, so commit as-is and map incoming on apply.
      engine.commit(task, mutations, undefined, () => applyTo(task, task.threadId, changes, false));
    }
    const afterSeq = engine.seen(task.threadId)[writer] ?? 0;
    schedule(task.threadId);
    if (task.eligible && afterSeq > beforeSeq) {
      notifyLocalCommit({ botSyncId: task.botSyncId, threadId: task.threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq });
    }
  }

  async function resumeMerge(task: StoredTask): Promise<boolean> {
    const saved = messageDatabase().prepare("SELECT plan, done FROM sync_v2_merge_plans WHERE thread = ?").get(task.threadId);
    if (!saved) return false;
    await writeMerge(task, JSON.parse(String(saved.plan)), Number(saved.done));
    return closed || host.running(task.threadId);
  }

  async function applyConcurrentMerge(task: StoredTask, merge: SyncMerge): Promise<void> {
    const plan: MergePlan = {
      batch: randomUUID(), at: Date.now(), beforeSeq: engine.seen(task.threadId)[writer] ?? 0,
      oldLeaf: storedLeaf(messageDatabase(), task.threadId), tip: merge.tip,
      rows: merge.rows.map(({ message: { id, parentId, answersCard, compaction }, oldParent, origin }) => ({ id, parentId, answersCard, compaction, oldParent, origin })),
    };
    await writeMerge(task, plan, 0);
  }

  async function writeMerge(task: StoredTask, plan: MergePlan, start: number): Promise<void> {
    const { batch, at, beforeSeq, oldLeaf, tip, rows } = plan;
    const { threadId } = task;
    for (let offset = start; ; offset += MERGE_PAGE) {
      if (offset > start) await new Promise<void>((resolve) => setImmediate(resolve));
      if (closed || host.running(threadId)) return;
      if (stored(threadId)?.deleted) {
        messageDatabase().prepare("DELETE FROM sync_v2_merge_plans WHERE thread = ?").run(threadId);
        return;
      }
      // A local patch or branch selection can land between pages.
      const chunk = rows.slice(offset, offset + MERGE_PAGE).flatMap((entry) => {
        const current = readMessage(threadId, entry.id);
        if (!current) return [];
        const parent = current.parentId ?? null;
        // the plan knows a row written under a notice by the parent it was sent with
        if (parent !== entry.oldParent && aboveNotices(threadId, parent) !== entry.oldParent) return [];
        const message = { ...current, parentId: entry.parentId };
        if (entry.answersCard !== undefined && message.answersCard === undefined) message.answersCard = entry.answersCard;
        if (entry.compaction !== undefined) message.compaction = entry.compaction;
        // a row that keeps its place stays under this PC's own notice, beside its other versions
        const local = (entry.parentId ?? null) === entry.oldParent ? { ...message, parentId: current.parentId } : message;
        return [{ ...entry, message, local }];
      });
      const final = offset + MERGE_PAGE >= rows.length;
      const mutations: SyncMutation[] = chunk.map((entry) => {
        const out: Extract<SyncMutation, { kind: "row" }> = { kind: "row", value: entry.message };
        if (entry.origin) out.origin = entry.origin;
        return out;
      });
      const changes: SyncChange[] = chunk.map((entry) => ({
        cursor: 0, kind: "row", rowId: entry.message.id, value: entry.local, conflict: false,
      }));
      if (final && storedLeaf(messageDatabase(), threadId) === oldLeaf) {
        mutations.push({ kind: "head", value: tip });
        changes.push({ cursor: 0, kind: "head", rowId: "", value: tip, conflict: false });
      }
      engine.commit(task, project(threadId, task, mutations, true), undefined, (db) => {
        if (!final && !offset) db.prepare("INSERT INTO sync_v2_merge_plans VALUES (?, ?, ?)").run(threadId, JSON.stringify(plan), MERGE_PAGE);
        else if (!final) db.prepare("UPDATE sync_v2_merge_plans SET done = ? WHERE thread = ?").run(offset + MERGE_PAGE, threadId);
        else if (offset) db.prepare("DELETE FROM sync_v2_merge_plans WHERE thread = ?").run(threadId);
        const record = db.prepare("INSERT INTO sync_v2_merges(batch, thread, row_id, old_parent, new_parent, old_leaf, new_leaf, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
        for (const entry of chunk) {
          record.run(batch, threadId, entry.id, entry.oldParent, entry.parentId ?? null, oldLeaf, tip, at);
        }
        applyTo(task, threadId, changes, true);
      });
      if (final) break;
    }
    if (tip !== noticeHeads.get(threadId)?.leaf) noticeHeads.delete(threadId);
    const afterSeq = engine.seen(task.threadId)[writer] ?? 0;
    schedule(task.threadId);
    if (task.eligible && afterSeq > beforeSeq) {
      notifyLocalCommit({ botSyncId: task.botSyncId, threadId: task.threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq });
    }
  }

  /** A PC on an older version keeps a deleted chat for what others tidied up by themselves meanwhile, until a deletion has seen that too. */
  function repeatDeletion(task: StoredTask): void {
    withMessageTransaction(() => {
      const { deleted, deleteConflicts } = engine.deletion(task);
      if (!deleted || !deleteConflicts) return;
      // SAFETY: The sync engine validates each deletion. The same value again is no second opinion.
      engine.commit(task, [{ kind: "delete", value: engine.variants(task, "delete")[0].version.value as { deletedAt: number } }]);
      const seq = engine.seen(task.threadId)[writer];
      afterMessageCommit(() => {
        schedule(task.threadId);
        notifyLocalCommit({ botSyncId: task.botSyncId, threadId: task.threadId, writerId: writer, firstSeq: seq, lastSeq: seq, deleted: true });
      });
    });
  }

  async function resolveHeads(task: StoredTask, transport: PathReader, changed: boolean, own: string | null | undefined): Promise<void> {
    if (changed && task.deleted) repeatDeletion(task);
    for (;;) {
      if (host.running(task.threadId) || task.deleted || engine.variants(task, "delete").some((item) => !item.version.legacy) || engine.changes(task, task.cursor, 1).length) return;
      resolveReparentConflicts(task);
      const heads = engine.variants(task, "head").filter((item) => !item.version.legacy);
      if (!heads.length) return;
      let resolve = heads.length > 1;
      if (resolve && heads.every((item) => item.version.value === heads[0].version.value)) {
        // Equal heads still look like a fork to older builds; one elected writer folds them so the others never race it.
        const resolvers = heads.filter((item) => engine.automatic(task, item));
        resolve = (resolvers.length ? resolvers : heads).map((item) => item.writerId).sort()[0] === writer;
      }
      if ((!resolve && !changed) || showsOwn(task)) return;
      const value = z.string().nullable().parse(heads[0].version.value);
      if (value) {
        const distinct = new Set<string>();
        // An older peer can publish a fork and its automatic resolution in the same pull.
        const choices = changed && heads.some((item) => engine.automatic(task, item)) ? engine.choiceHeads(task, heads) : [];
        for (const item of [...heads, ...choices]) {
          const head = z.string().nullable().parse(item.version.value);
          if (head && head !== value) distinct.add(head);
        }
        if (own && own !== value) distinct.add(own);
        const otherHeads = [...distinct].filter((head) => !withMessageTransaction((db) => pathHolds(db, task.threadId, value, new Set([head]))));
        if (otherHeads.length) {
          const stamp = chatStamp(task.threadId);
          const merged = await transport.merge(task, value, otherHeads, own ?? null);
          if (host.running(task.threadId) || chatStamp(task.threadId) !== stamp) continue;
          if (merged) return applyConcurrentMerge(task, merged);
        }
      }
      let split: SyncSplit | undefined;
      if (own && value && own !== value && !withMessageTransaction((db) => pathHolds(db, task.threadId, value, new Set([own])))) {
        const stamp = chatStamp(task.threadId);
        split = await transport.split(task, value, own, resolve ? value : withMessageTransaction((db) => storedLeaf(db, task.threadId)));
        // the chat moved or a turn began while the worker read
        if (host.running(task.threadId) || chatStamp(task.threadId) !== stamp) continue;
      }
      const reason = split && (split.reason ?? (split.end || soonAfterWake(split.first.at, JOIN_WINDOW_MS) ? split.lateReason : "outside wake window"));
      if (split && !reason) return joinStale(task, split);
      const end = split?.end ?? value;
      if (resolve || split?.end) {
        // One head that has seen every head lets older builds, which pick by writer id, converge too.
        const beforeSeq = engine.seen(task.threadId)[writer] ?? 0;
        engine.commit(task, [{ kind: "head", value: end }], undefined, () => {
          applyChanges(task, [{ cursor: 0, kind: "head", rowId: "", value: end, conflict: false }]);
        });
        const afterSeq = engine.seen(task.threadId)[writer] ?? 0;
        schedule(task.threadId);
        if (task.eligible && afterSeq > beforeSeq) {
          notifyLocalCommit({ botSyncId: task.botSyncId, threadId: task.threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq });
        }
      }
      if (!split || end !== value) return;
      if (!split.noticed) withMessageTransaction((db) => addNotice(task, db));
      console.log(`chat sync v2: kept ${task.threadId} split (${reason})`);
      return;
    }
  }

  /** The end this PC last picked, or the one it brought from the old format until a head has seen that. */
  function ownHead(threadId: string): string | null | undefined {
    const row = withMessageTransaction((db) => db.prepare(`SELECT json_extract(json, '$.value') AS value FROM sync_v2_frontier
      WHERE thread = ?1 AND kind = 'head' AND row_id = '' AND writer = ?2 AND COALESCE(json_extract(json, '$.legacy.sourceHash'), ?3) = ?3 ORDER BY seq DESC LIMIT 1`)
      .get(threadId, writer, syncContentHash({ device: host.deviceId, thread: threadId })));
    if (row || engine.seen(threadId)[writer]) return row && z.string().nullable().parse(row.value);
    // another PC sent this one's old file first, so nothing went out from here
    const old = messageDatabase().prepare("SELECT head FROM sync_v2_migration WHERE thread = ?").get(threadId);
    return old && aboveNotices(threadId, z.string().nullable().parse(JSON.parse(String(old.head))));
  }

  function joinStale(task: StoredTask, stale: SyncSplit): void {
    const beforeSeq = engine.seen(task.threadId)[writer] ?? 0;
    engine.commit(task, project(task.threadId, task, [{ kind: "row", value: stale.first }, { kind: "head", value: stale.tip }]), undefined, (db) => {
      applyTo(task, task.threadId, [
        { cursor: 0, kind: "row", rowId: stale.first.id, value: stale.first, conflict: false },
        { cursor: 0, kind: "head", rowId: "", value: stale.tip, conflict: false },
      ], true);
      if (stale.missed) db.prepare("INSERT INTO sync_v2_joins VALUES (?, ?, ?) ON CONFLICT(thread) DO UPDATE SET missed = excluded.missed, tip = excluded.tip").run(task.threadId, stale.missed, stale.tip);
    });
    const afterSeq = engine.seen(task.threadId)[writer] ?? 0;
    schedule(task.threadId);
    if (task.eligible && afterSeq > beforeSeq) {
      notifyLocalCommit({ botSyncId: task.botSyncId, threadId: task.threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq });
    }
  }

  async function adopt(
    task: StoredTask,
    transport: PathReader,
    canContinue: () => boolean = () => host.enabled() && host.folder() === workerFolder && !host.running(task.threadId),
    counts?: Pick<LiveIngestResult, "applied" | "conflicts" | "quarantined" | "rejected">,
  ): Promise<void> {
    // an immediate set while a worker's reply is handled runs before waiting requests; from here on they get in between pages
    await new Promise<void>((resolve) => setImmediate(resolve));
    let settled: Promise<SettledQuestions> | undefined;
    const questions = () => settled ??= transport.settledQuestions(task, task.cursor);
    while (canContinue()) {
      if (!await land(task, transport, questions)) {
        const drained = engine.applyPending(task);
        if (counts) {
          counts.applied += drained.applied;
          counts.conflicts += drained.conflicts;
          counts.quarantined += drained.quarantined;
          counts.rejected += drained.rejected;
        }
        if (!drained.applied) break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  // Only ask the worker when a live batch needs a history read.
  const liveReader: PathReader = {
    async settledQuestions(scope, after) {
      const transport = await client();
      return transport ? transport.settledQuestions(scope, after) : engine.settledQuestions(scope, after);
    },
    async onPath(threadId, ids) {
      const transport = await client();
      return transport ? transport.onPath(threadId, ids) : onActivePath(messageDatabase(), threadId, ids);
    },
    async notices(scope, after, through) {
      const transport = await client();
      if (transport) return transport.notices(scope, after, through);
      const conflicted = engine.conflicted(scope, after, through);
      return { conflicted, notices: conflicted ? noticesOnPath(messageDatabase(), scope.threadId) : [] };
    },
    async split(scope, main, own, leaf) {
      const transport = await client();
      return transport ? transport.split(scope, main, own, leaf) : findSplit(messageDatabase(), engine, { writer, deviceId: host.deviceId }, scope, main, own, leaf);
    },
    async unseen(scope, leaf, ends) {
      const transport = await client();
      return transport ? transport.unseen(scope, leaf, ends) : findUnseen(messageDatabase(), engine, { writer, deviceId: host.deviceId }, scope, leaf, ends);
    },
    async merge(scope, main, others, own) {
      const transport = await client();
      return transport ? transport.merge(scope, main, others, own) : findConcurrentMerge(messageDatabase(), engine, { writer }, scope, main, others, own);
    },
  };

  async function projectLive(task: StoredTask, counts?: Pick<LiveIngestResult, "applied" | "conflicts" | "quarantined" | "rejected">): Promise<boolean> {
    if (closed || !host.enabled() || !task.eligible || !currentTarget(task, true)) return false;
    if (host.running(task.threadId)) {
      deferredLive.add(task.threadId);
      return true;
    }
    const cursor = task.cursor;
    const own = ownHead(task.threadId);
    if (await resumeMerge(task)) {
      deferredLive.add(task.threadId);
      return true;
    }
    await adopt(task, liveReader, () => !closed && host.enabled() && !host.running(task.threadId), counts);
    if (host.running(task.threadId)) {
      deferredLive.add(task.threadId);
      return true;
    }
    await resolveHeads(task, liveReader, task.cursor !== cursor, own);
    await checkConflict(task, liveReader);
    if (host.running(task.threadId)) {
      deferredLive.add(task.threadId);
      return true;
    }
    deferredLive.delete(task.threadId);
    const target = host.target(task.threadId);
    if (task.cursor !== cursor && target && !room(target)) host.store.applySyncImport(() => host.imported(target.botId));
    return false;
  }

  function emptyLiveResult(rejected = 0): LiveIngestResult {
    return { applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected, staged: 0, duplicates: 0, deferred: false };
  }

  async function ingestLivePackets(input: LivePacketBatch): Promise<LiveIngestResult> {
    if (closed || !host.enabled() || isRoomScope(input.botSyncId)) return emptyLiveResult(input.packets.length);
    const knownTarget = host.target(input.threadId);
    if (knownTarget && knownTarget.botSyncId !== input.botSyncId) return emptyLiveResult(input.packets.length);
    const target = knownTarget ?? host.bots().find((bot) => bot.botSyncId === input.botSyncId) ?? null;
    if (!target || isRoomScope(target.botSyncId)) return emptyLiveResult(input.packets.length);
    const existing = stored(input.threadId);
    if (existing) {
      if (!existing.eligible || existing.botSyncId !== target.botSyncId) return emptyLiveResult(input.packets.length);
    } else if (!fresh(input.threadId)) {
      return emptyLiveResult(input.packets.length);
    }
    const ingested = engine.ingestLivePackets({ botSyncId: target.botSyncId, threadId: input.threadId }, input.writerId, input.packets);
    // An answer that is on screen already is no news, also when its last piece comes again.
    const joined = ingested.joined?.filter(({ rowId }) => !host.store.row(input.threadId, rowId));
    const result: LiveIngestResult = { ...ingested, joined, deferred: false };
    if (result.rejected > 0 && result.staged === 0) return result;
    if (!existing && result.staged === 0) return result;
    const task = existing ?? register(input.threadId, target);
    if (!task?.eligible) return result;
    if (host.running(input.threadId)) {
      if (result.staged > 0) deferredLive.add(input.threadId);
      result.deferred = result.staged > 0;
      return result;
    }
    result.deferred = await projectLive(task, result);
    return result;
  }

  function localPackets(threadId: string, afterSeq = 0, limit = 128): { botSyncId: string; threadId: string; writerId: string; packets: RawSyncPacket[] } | null {
    const task = stored(threadId);
    if (!task?.eligible || isRoomScope(task.botSyncId)) return null;
    return { botSyncId: task.botSyncId, threadId, writerId: writer, packets: engine.localPackets(threadId, afterSeq, limit) };
  }

  function progress(): LiveThreadProgress[] {
    const rows = withMessageTransaction((db) => z.array(z.object({
      botSyncId: z.string(), threadId: z.string(), writer: z.string().nullable(), seq: z.number().nullable(),
    })).parse(db.prepare(`SELECT s.botSyncId AS botSyncId, s.threadId AS threadId, p.writer AS writer, p.seq AS seq
      FROM sync_v2_store s LEFT JOIN sync_v2_progress p ON p.thread = s.threadId
      WHERE s.eligible = 1 ORDER BY s.threadId, p.writer`).all()));
    const byThread = new Map<string, LiveThreadProgress>();
    for (const row of rows) {
      if (isRoomScope(row.botSyncId)) continue;
      let entry = byThread.get(row.threadId);
      if (!entry) {
        entry = { botSyncId: row.botSyncId, threadId: row.threadId, seen: {} };
        byThread.set(row.threadId, entry);
      }
      if (row.writer !== null && row.seq !== null) entry.seen[row.writer] = row.seq;
    }
    return [...byThread.values()];
  }

  function unfinished(threadId: string): number {
    return withMessageTransaction((db) => Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_sources WHERE thread = ? AND done = 0").get(threadId)?.n ?? 0));
  }

  function markReady(task: StoredTask): void {
    if (task.eligible) return;
    withMessageTransaction((db) => db.prepare("UPDATE sync_v2_store SET eligible = 1 WHERE threadId = ?").run(task.threadId));
    task.eligible = 1;
    schedule(task.threadId);
  }

  async function migrate(task: StoredTask, snapshotOnly = false): Promise<void> {
    const transport = await client();
    if (!transport || (task.eligible && !unfinished(task.threadId))) return;
    let defer = false;
    while (host.enabled() && host.folder() === workerFolder && !host.running(task.threadId)) {
      const phase = withMessageTransaction((db) => db.prepare("SELECT phase FROM sync_v2_migration WHERE thread = ?").get(task.threadId)?.phase);
      if (snapshotOnly && phase !== "snapshot") return;
      if (phase === "recover" || phase === "done") await adopt(task, transport);
      if (host.running(task.threadId)) return;
      const progress = await transport.migrate(task, undefined, defer, room(task)?.seedIds(task.botId));
      migrationProgress.set(task.threadId, progress);
      if ((progress.localReady || progress.phase === "done") && (!task.eligible || !hidden(task.threadId).has(""))) {
        markReady(task);
        await adopt(task, transport);
        const own = ownHead(task.threadId);
        if (own) await resolveHeads(task, transport, true, own);
        await checkConflict(task, transport);
      }
      if (progress.error) {
        if (progress.phase === "legacy" && !defer) { defer = true; continue; }
        return;
      }
      defer = false;
      if (progress.phase === "done") {
        await checkConflict(task, transport);
        return;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  function migrationStatus() {
    return withMessageTransaction((db) => ({
      threads: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_migration").get()!.n),
      completed: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_migration WHERE phase = 'done'").get()!.n),
      rows: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_snapshot").get()!.n),
      published: Number(db.prepare("SELECT COALESCE(SUM(published), 0) AS n FROM sync_v2_migration").get()!.n),
      pendingSources: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_sources WHERE done = 0").get()!.n),
      errors: db.prepare("SELECT thread, error FROM sync_v2_migration WHERE error IS NOT NULL").all().map((row) => ({ threadId: String(row.thread), error: String(row.error) })),
      workerHeapBytes: Math.max(0, ...[...migrationProgress.values()].map((item) => item.heapBytes)),
      workerBaselineHeapBytes: Math.max(0, ...[...migrationProgress.values()].map((item) => item.baselineHeapBytes)),
      bytesPublished,
    }));
  }

  /** `scanned` skips a second walk when the caller just ran followBotIds. */
  function republishChats(scanned = false): void {
    const folder = host.folder();
    if (!host.enabled() || !folder) return;
    if (!scanned) followBotIds();
    const tasks = withMessageTransaction((db) => {
      db.prepare("UPDATE sync_v2_threads SET cut = 0").run();
      return z.array(z.object({ threadId: z.string() })).parse(db.prepare("SELECT threadId FROM sync_v2_store WHERE eligible = 1 AND deleted = 0").all());
    });
    for (const { threadId } of tasks) {
      setImmediate(() => {
        if (closed || !host.enabled() || host.folder() !== folder || stored(threadId)?.deleted || !host.target(threadId)) return;
        try {
          publishThreadPictures({ folder, dataDir: host.dataDir, threadId, messages: host.store.messagesFor(threadId) });
        } catch (error) {
          console.warn("picture sync: republish failed", error);
        }
      }).unref();
      republishing++;
      void flushNow(threadId).then((result) => {
        if (result === "running") schedule(threadId);
      }, () => { retry.add(threadId); }).finally(() => { republishing--; });
    }
  }

  async function poll(): Promise<void> {
    const transport = await client();
    if (!transport) return;
    for (const threadId of retry) schedule(threadId);
    const pendingMaintenance = host.maintenance();
    if (pendingMaintenance instanceof Promise) await pendingMaintenance;
    // Maintenance can mint sync ids after start() saw an empty bot map.
    const moved = followBotIds();
    if (moved.length) republishChats(true);
    const tasks: StoredTask[] = [];
    for (const target of host.bots()) {
      for (const local of host.store.tasks(target.botId)) {
        if (host.target(local.threadId)) register(local.threadId, target);
      }
      for (const threadId of await transport.legacyThreads(target.botSyncId)) register(threadId, target, true);
    }
    if (host.rooms) for (const target of host.rooms.scopes()) for (const threadId of host.rooms.threads(target.botId)) register(threadId, target);
    tasks.push(...withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare("SELECT * FROM sync_v2_store WHERE eligible = 0").all())));
    for (const task of tasks) await migrate(task, true);
    if (withMessageTransaction((db) => db.prepare("SELECT 1 FROM sync_v2_migration WHERE phase = 'snapshot' AND error IS NULL LIMIT 1").get())) return;
    for (const task of tasks) await migrate(task);
    const seen = new Set(tasks.map((task) => task.threadId));
    const pendingTasks = withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare(
      `SELECT s.* FROM sync_v2_store s WHERE s.eligible = 1 AND EXISTS (
        SELECT 1 FROM sync_v2_sources u WHERE u.thread = s.threadId AND u.done = 0)`).all()));
    for (const task of pendingTasks) if (!seen.has(task.threadId)) await migrate(task);
    if (!withMessageTransaction((db) => db.prepare("SELECT ended FROM sync_v2_migration_log WHERE id = 1").get()!.ended)) {
      const status = migrationStatus();
      if (status.threads && status.threads === status.completed) {
        withMessageTransaction((db) => db.prepare("UPDATE sync_v2_migration_log SET ended = 1 WHERE id = 1").run());
        console.log(`chat sync v2: migration complete (${status.threads} threads, ${status.rows} local rows, ${status.published} versions)`);
      }
    }
    const openThread = host.openThread?.();
    const openTarget = openThread ? host.target(openThread) : null;
    let failure: unknown;
    const pullOne = async (threadId: string, target: Target) => {
      try {
        await pull(threadId, target);
      } catch (error) {
        failure ??= error;
      }
    };
    if (openThread && openTarget) await pullOne(openThread, openTarget);
    for (const target of [...host.bots(), ...host.rooms?.scopes() ?? []]) {
      for (const threadId of await transport.threads(target.botSyncId)) {
        if (threadId !== openThread || !openTarget) await pullOne(threadId, target);
      }
    }
    if (firstLooks.length) withMessageTransaction(() => {
      for (const threadId of firstLooks.splice(0)) hiddenTable().prepare("INSERT OR IGNORE INTO sync_v2_hidden VALUES (?, '')").run(threadId);
    });
    if (failure) throw failure;
    const folder = workerFolder!;
    if (!host.enabled() || host.folder() !== folder) return;
    const queued = withMessageTransaction((db) => z.array(z.object({ thread: z.string() })).parse(
      db.prepare("SELECT DISTINCT thread FROM sync_v2_pictures").all()
    ));
    for (const { thread } of queued) schedule(thread);
    setImmediate(() => {
      if (closed || !host.enabled() || host.folder() !== folder) return;
      try {
        const threadIds = withMessageTransaction((db) => z.array(z.object({ threadId: z.string() })).parse(
          db.prepare("SELECT threadId FROM sync_v2_store WHERE eligible = 1 AND deleted = 0").all()
        )).map(({ threadId }) => threadId).filter((threadId) => host.target(threadId));
        publishUnsyncedPictures({
          folder, dataDir: host.dataDir, threadIds,
          messagesFor: (threadId) => host.store.messagesFor(threadId),
          rowFor: (threadId, rowId) => host.store.row(threadId, rowId),
        });
      } catch (error) {
        console.warn("picture sync: backfill failed", error);
      }
    }).unref();
  }

  return {
    writerId: writer,
    localPackets,
    progress,
    ingestLivePackets: (input: LivePacketBatch) => serial(() => ingestLivePackets(input)),
    schedule,
    migrationStatus,
    flush: flushNow,
    /** A settled turn publishes now instead of on the three-second timer. */
    settle(threadId: string): Promise<"running" | "written" | "skipped"> {
      clearTimeout(timers.get(threadId));
      timers.delete(threadId);
      return publish(threadId);
    },
    pull: (threadId: string) => serial(() => pull(threadId)),
    poll: () => serial(poll),
    /** Sends every sealed segment and fresh picture again; files the folder already holds are kept. */
    republish(): void {
      republishChats();
    },
    republishing: () => republishing > 0,
    /** Rebuilds a returning bot's chats from this PC's own sync records. */
    rebuild(botId: string): void {
      const tasks = withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare("SELECT * FROM sync_v2_store WHERE botId = ?").all(botId)))
        .filter((task) => !isRoomScope(task.botSyncId));
      for (const task of tasks) if (!task.deleted) restore(task);
      if (tasks.length) host.store.applySyncImport(() => host.imported(botId));
    },
    /** A synced room thread whose delete has not arrived. */
    holds(threadId: string): boolean {
      const task = stored(threadId);
      return Boolean(task && !task.deleted && isRoomScope(task.botSyncId));
    },
    messageWriter(threadId: string, messageId: string): string | null {
      const task = stored(threadId);
      return task ? engine.variants(task, "row", messageId)[0]?.version.origin ?? null : null;
    },
    /** A failed turn leaves the note for the next prompt. */
    notes(threadId: string): string[] {
      const missed = withMessageTransaction((db) => {
        const row = db.prepare("SELECT missed, tip FROM sync_v2_joins WHERE thread = ?").get(threadId);
        if (!row) return 0;
        const path = host.store.activePath(threadId);
        const at = path.findIndex((message) => message.id === row.tip);
        if (at < 0 || path.slice(at + 1).some((message) => message.role === "bot" && message.kind === "text" && !isVoiceLine(message))) {
          db.prepare("DELETE FROM sync_v2_joins WHERE thread = ?").run(threadId);
          return 0;
        }
        return Number(row.missed);
      });
      return missed ? [`[Chat sync] ${missed} message${missed === 1 ? "" : "s"} from the other PC arrived before your last reply.`] : [];
    },
    start(): void {
      const moved = followBotIds();
      void Promise.resolve(host.painted?.()).then(() => serial(poll)).catch(() => {});
      if (!pollTimer) {
        const tick = wakeClock(THREAD_SYNC_POLL_MS);
        pollTimer = setInterval(() => {
          tick();
          void serial(poll).catch(() => {});
        }, THREAD_SYNC_POLL_MS);
        pollTimer.unref?.();
      }
      const tasks = withMessageTransaction((db) => z.array(z.object({ threadId: z.string() })).parse(db.prepare("SELECT threadId FROM sync_v2_store").all()));
      for (const task of tasks) schedule(task.threadId);
      if (moved.length) republishChats(true);
    },
    stop(): void {
      clearInterval(pollTimer);
      pollTimer = undefined;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
    async close(): Promise<void> {
      closed = true;
      deferredLive.clear();
      this.stop();
      stopPictureCleanup();
      host.store.setSyncWriter(undefined);
      await queue;
      await worker?.close();
      ownership.close();
    },
  };
}
