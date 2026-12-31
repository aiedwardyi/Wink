import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { isVoiceLine } from "../shared/live-call.ts";
import { answersQuestion, isAskUserCard } from "../shared/open-question.ts";
import { isConflictNotice, NOTICE_NAMES } from "../shared/sync-notice.ts";
import { picturePages, sentFileIds } from "./cold-thread.ts";
import { unreadMail } from "./mail-index.ts";
import { afterMessageCommit, lastMessageAt, messageDatabase, onlySyncBeside, readMessage, threadVersion, withLogKept, withMessageTransaction } from "./message-db.ts";
import { owedNotes } from "./pane-wake.ts";
import { soonAfterWake, wakeClock } from "./pc-wake.ts";
import { dropPendingThreadPictures, hasThreadPictures, publishThreadPictures, publishUnsyncedPictures, republishPictures } from "./picture-sync.ts";
import { isRoomScope, type RoomThreads } from "./room-thread-sync.ts";
import type { Message, Store } from "./store.ts";
import { syncHold } from "./sync-hold.ts";
import { shared, THREAD_SYNC_POLL_MS } from "./thread-sync.ts";
import { PATH_ROWS, pathHolds, storedLeaf, wroteBelow } from "./thread-sync-path.ts";
import { applyTap } from "./thread-sync-v2-choices.ts";
import { createSyncEngine, syncContentHash, type LivePacketIngestResult, type RawSyncPacket } from "./thread-sync-v2-engine.ts";
import { initializeMigration, registerMigration, type MigrationProgress } from "./thread-sync-v2-migration.ts";
import { breakLoops, findAlongside, hasTwoVersions, leadsTo, lowerPlace, rowReader, staysAbove } from "./thread-sync-v2-split.ts";
import { ThreadSyncV2, type SettledQuestions, type SyncApplyResult, type SyncChange, type SyncGap, type SyncHiddenEnd, type SyncLeftLines, type SyncMerge, type SyncMovePage, type SyncMutation, type SyncPlacement, type SyncOptions, type SyncScope, type SyncSeen, type SyncSplit, type SyncUnseen } from "./thread-sync-v2.ts";
import { TurnGaps } from "./turn-gap.ts";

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

type PlacedRow = SyncPlacement["rows"][number];

interface HeldEnd {
  shown: string;
  at: number;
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

export interface LivePacketGap {
  first: number;
  last: number;
}

export interface LiveIngestResult extends LivePacketIngestResult {
  deferred: boolean;
  /** No row left the shown path, so a head that moved was a join, not another version. */
  grown?: boolean;
}

interface PathReader {
  settledQuestions(scope: SyncScope, after: number): Promise<SettledQuestions>;
  onPath(threadId: string, ids: string[]): Promise<boolean>;
  offPath(threadId: string, leaf: string | null, ids: string[]): Promise<string[]>;
  split(scope: SyncScope, main: string, own: string): Promise<SyncSplit | undefined>;
  unseen(scope: SyncScope, leaf: string | null, ends: SyncHiddenEnd[], checked?: string | null): Promise<SyncUnseen>;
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
  fetchChat?(threadId: string, botSyncId?: string, background?: boolean): Promise<void> | undefined;
  project(message: Message): Message;
  imported(botId: string, newer: boolean): void;
  maintenance(): void | Promise<void>;
  /** Owners of `room-*` scopes; the store's bot calls go here for them. */
  rooms?: RoomThreads;
  /** Settles once the first page has painted and the model lists are in; every poll waits for it outside the queue. */
  painted?(): Promise<unknown>;
  /** Fires after a local transaction commits new packets for an eligible direct chat. */
  onLocalCommit?(commit: LocalCommitNotice): void;
  /** Pictures of a saved row are in the folder. */
  onPictures?(): void;
  /** More than one page of a chat's updates starts to come in. */
  catchingUp?(threadId: string): void;
  /** No turn runs in the chat and every row that waited for it to end is in place. */
  landed?(threadId: string, needed?: LiveThreadProgress): void;
  /** Whether the PC behind a chat sync writer has left, so its last updates may never reach the folder; without this every other PC has. */
  away?(writerId: string, threadId: string): boolean;
}

export function createThreadSyncV2Store(app: SyncStoreHost, enabled = true) {
  if (!enabled) return null;
  const gaps = new TurnGaps();
  const host: SyncStoreHost = Object.assign(Object.create(app), { running: (threadId: string) => !gaps.isOpen(threadId) && app.running(threadId) });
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
  onlySyncBeside(options.staged === true);
  const engine = createSyncEngine(options);
  const writer = String(withMessageTransaction((db) => db.prepare("SELECT writer FROM sync_v2_identity WHERE id = 1").get()!.writer));
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const retry = new Set<string>();
  const deferredLive = new Map<string, "waiting" | "showing">();
  const caughtUp = new Set<string>();
  /** What the last look at another PC's leftovers went by, per chat. */
  const looked = new Map<string, string>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let worker: ThreadSyncV2 | undefined;
  let history: ThreadSyncV2 | undefined;
  let workerFolder: string | undefined;
  const queues = { folder: Promise.resolve(), downloads: Promise.resolve() };
  let jobs = 0;
  let queuedChat: string | undefined;
  /** The chats the worker reads through for lost lines now. */
  const looking = new Set<string>();
  const deferredHeads = new Set<string>();
  const waitingDownloads = new Map<string, { start(): void; done: Promise<void> }>();
  const sends = new Map<string, Promise<void>>();
  const lanes = new Map<string, Promise<void>>();
  const running = new Map<string, Promise<void>>();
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

  /** The ends the PCs took off the screen, until this PC's lines there show or the person picks a version; true: not checked yet. "" stands for a chat's first look. */
  let hiddenEnds: Map<string, Map<string, boolean>> | undefined;
  /** Chats whose hidden ends are all looked at, until the screen changes. */
  const settledEnds = new Set<string>();
  /** The end each chat showed at its last look, and where every hidden end left that line, until a row there changes. */
  const checkedEnds = new Map<string, { leaf: string | null; forks: Map<string, string | undefined> }>();
  /** Chats whose first look found nothing hidden, for one write at the end of a poll. */
  const firstLooks: string[] = [];
  /** Ends a merge took in, or said do not join the shown line. */
  const answeredEnds = new Map<string, Set<string>>();
  /** Among the hidden ends, the ones other PCs show and this one not yet, with the end shown here when each came in. */
  const heldEnds = new Map<string, Map<string, HeldEnd>>();
  /** Chats where a person's edit here took lines off the screen that a look may bring back; after a restart, every chat that owes a look for an end. */
  const edited = new Set<string>();
  /** The hidden ends known to be off the shown path; one booked past PATH_ROWS can still be on it. */
  const offEnds = new Map<string, Set<string>>();
  /** Counts the pages that gave a chat's rows another place, for a worker's reply about its path. */
  const pathMoves = new Map<string, number>();
  /** Why a chat's two lines were last kept apart, for the log. */
  const keptSplits = new Map<string, string>();
  /** What the look for hidden lines found when a turn began before it was written. */
  const foundLeft = new Map<string, { found: SyncLeftLines; leaf: string; at: number; moves: number | undefined; cursor: number; owed: string[] }>();
  /** Made on first use, which is after the window shows: at open it would hold that up. */
  function hiddenTable(): DatabaseSync {
    const db = messageDatabase();
    db.exec(`CREATE TABLE IF NOT EXISTS sync_v2_hidden (thread TEXT NOT NULL, leaf TEXT NOT NULL, PRIMARY KEY(thread, leaf)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sync_v2_gone (thread TEXT NOT NULL, line TEXT NOT NULL, PRIMARY KEY(thread, line)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sync_v2_held (thread TEXT NOT NULL, tip TEXT NOT NULL, shown TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(thread, tip)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sync_v2_looks (thread TEXT NOT NULL, leaf TEXT NOT NULL, cursor INTEGER NOT NULL, PRIMARY KEY(thread, leaf)) WITHOUT ROWID`);
    return db;
  }

  /** Has the next look read the lines above `end`, which went off the screen. */
  function oweLook(threadId: string, end: string): void {
    hiddenTable().prepare("INSERT OR IGNORE INTO sync_v2_looks VALUES (?, ?, 0)").run(threadId, end);
  }

  /** Whether the chat has to be looked through for hidden lines: not done yet, a line went off the screen since, or an earlier version took lines in and moved only its own cursor. */
  function lookDue({ threadId, cursor }: StoredTask): boolean {
    const db = hiddenTable();
    const rows = db.prepare("SELECT leaf, cursor FROM sync_v2_looks WHERE thread = ? ORDER BY leaf").all(threadId);
    if (rows[0]?.leaf !== "" || rows[0].cursor !== cursor) return true;
    if (rows.length === 1) return false;
    const shown = storedLeaf(db, threadId);
    const checked: string[] = [];
    for (const { leaf } of rows.slice(1)) {
      if (!pathHolds(db, threadId, shown, new Set([String(leaf)]))) break;
      checked.push(String(leaf));
    }
    if (checked.length) db.prepare("DELETE FROM sync_v2_looks WHERE thread = ? AND leaf IN (SELECT value FROM json_each(?))").run(threadId, JSON.stringify(checked));
    return checked.length < rows.length - 1;
  }

  function editOwesLook(threadId: string): boolean {
    hidden(threadId);
    return edited.has(threadId);
  }

  function hidden(threadId: string): Map<string, boolean> {
    if (!hiddenEnds) {
      hiddenEnds = new Map();
      for (const row of hiddenTable().prepare("SELECT DISTINCT thread FROM sync_v2_looks WHERE leaf != ''").all()) edited.add(String(row.thread));
      for (const row of hiddenTable().prepare("SELECT thread, tip, shown, at FROM sync_v2_held").all()) {
        const thread = String(row.thread);
        heldEnds.set(thread, (heldEnds.get(thread) ?? new Map<string, HeldEnd>()).set(String(row.tip), { shown: String(row.shown), at: Number(row.at) }));
      }
      for (const row of hiddenTable().prepare("SELECT thread, leaf FROM sync_v2_hidden").all()) hidden(String(row.thread)).set(String(row.leaf), false);
    }
    let ends = hiddenEnds.get(threadId);
    if (!ends) hiddenEnds.set(threadId, ends = new Map());
    return ends;
  }

  function hide(threadId: string, id: string, sure = false): void {
    // read first: after a restart the saved ends load here, and the new one is not checked yet
    const ends = hidden(threadId);
    hiddenTable().prepare("INSERT OR IGNORE INTO sync_v2_hidden VALUES (?, ?)").run(threadId, id);
    if (!ends.has(id)) {
      ends.set(id, true);
      oweLook(threadId, id);
    }
    const off = offEnds.get(threadId) ?? new Set<string>();
    if (sure) off.add(id);
    else off.delete(id);
    offEnds.set(threadId, off);
    settledEnds.delete(threadId);
  }

  /** Takes the ends off the list that the shown path holds, in one walk for all of them. True once the worker was asked. */
  async function dropShown(task: StoredTask, transport: PathReader): Promise<boolean> {
    const { threadId } = task;
    const ends = [...hidden(threadId).keys()].filter((end) => end && !offEnds.get(threadId)?.has(end));
    if (!ends.length) return false;
    const { leaf, stamp } = withMessageTransaction((db) => ({ leaf: storedLeaf(db, threadId), stamp: pathMoves.get(threadId) }));
    const off = new Set(await transport.offPath(threadId, leaf, ends));
    withMessageTransaction((db) => {
      const now = storedLeaf(db, threadId);
      // a line written on top meanwhile leaves every end where it was
      if (pathMoves.get(threadId) !== stamp || (now !== leaf && !(leaf && pathHolds(db, threadId, now, new Set([leaf]))))) return;
      const known = offEnds.get(threadId) ?? new Set<string>();
      offEnds.set(threadId, known);
      for (const end of off) known.add(end);
      const shown = ends.filter((end) => !off.has(end));
      forgetEnds(threadId, shown);
    });
    return true;
  }

  /** Keeps another PC's end off the screen, in the transaction that takes in its rows. */
  function hold(threadId: string, tip: string): void {
    hidden(threadId);
    const db = hiddenTable();
    const held = heldEnds.get(threadId) ?? new Map<string, HeldEnd>();
    const older = [...held].filter(([end]) => end === tip || pathHolds(db, threadId, tip, new Set([end])));
    const first = older[0]?.[1] ?? { shown: storedLeaf(db, threadId)!, at: Date.now() };
    const tips = older.map(([end]) => end);
    forgetEnds(threadId, tips);
    if (tips.length) db.prepare("DELETE FROM sync_v2_looks WHERE thread = ? AND leaf IN (SELECT value FROM json_each(?))").run(threadId, JSON.stringify(tips));
    db.prepare("INSERT INTO sync_v2_held VALUES (?, ?, ?, ?)").run(threadId, tip, first.shown, first.at);
    heldEnds.set(threadId, held.set(tip, first));
    hide(threadId, tip, true);
  }

  function answered(threadId: string, ends: string[]): void {
    const known = answeredEnds.get(threadId) ?? new Set<string>();
    for (const end of ends) known.add(end);
    answeredEnds.set(threadId, known);
  }

  /** The hidden ends no merge has answered for. */
  function undecided(threadId: string, among: Iterable<string> = hidden(threadId).keys()): string[] {
    const ends = [...among].filter((end) => end && !answeredEnds.get(threadId)?.has(end));
    if (!ends.length) return ends;
    const db = messageDatabase();
    const leaf = storedLeaf(db, threadId);
    return ends.filter((end) => end !== leaf && !pathHolds(db, threadId, leaf, new Set([end])));
  }

  /** Once per chat: brings back the lines an earlier version left off the screen without a word. */
  async function searchLeft(task: StoredTask, transport: ThreadSyncV2): Promise<void> {
    const { threadId } = task;
    // an edit's look waits for no send: its chat's next one needs it
    while (sends.size && !editOwesLook(threadId)) {
      // a send of this chat stands behind this very look
      if (sends.has(threadId)) return;
      await Promise.all(sends.values());
    }
    hidden(threadId);
    if (task.deleted || host.running(threadId)) return;
    if (!lookDue(task)) {
      edited.delete(threadId);
      return;
    }
    // two ends still to be settled: the head of this join would pick one of them
    if (new Set(engine.variants(task, "head").map((item) => item.version.value)).size > 1) return;
    const leaf = withMessageTransaction((db) => storedLeaf(db, threadId));
    // the look must see the whole chat
    if (!leaf || engine.changes(task, task.cursor, 1).length) return;
    const grown = (from: string) => withMessageTransaction((db) => leaf === from || pathHolds(db, threadId, leaf, new Set([from])));
    let look = foundLeft.get(threadId);
    foundLeft.delete(threadId);
    if (!look || look.moves !== pathMoves.get(threadId) || !grown(look.leaf)) {
      looking.add(threadId);
      const owed = hiddenTable().prepare("SELECT leaf FROM sync_v2_looks WHERE thread = ? AND leaf != ''").all(threadId).map((row) => String(row.leaf));
      look = { leaf, at: Date.now(), moves: pathMoves.get(threadId), cursor: task.cursor, owed, found: await transport.leftLines(task, leaf).finally(() => looking.delete(threadId)) };
    }
    if (closed) return;
    if (host.running(threadId) || withMessageTransaction((db) => storedLeaf(db, threadId)) !== leaf) {
      foundLeft.set(threadId, look);
      return;
    }
    const { found } = look;
    if (found.lines || found.tools || found.apart) {
      console.log(`chat sync v2: ${threadId} gets ${found.lines} lost lines back in ${found.merge?.rows.length ?? 0} moves, leaves ${found.tools} of tool steps and ${found.apart} with no shared row`);
    }
    if (found.merge) await applyConcurrentMerge(task, found.merge, look);
    if (await resumeMerge(task)) return;
    withMessageTransaction((db) => {
      db.prepare("DELETE FROM sync_v2_looks WHERE thread = ? AND leaf IN (SELECT value FROM json_each(?))").run(threadId, JSON.stringify(look.owed));
      db.prepare("INSERT OR REPLACE INTO sync_v2_looks VALUES (?, '', ?)").run(threadId, look.cursor);
    });
    edited.delete(threadId);
  }

  function release(threadId: string): void {
    if (!heldEnds.get(threadId)?.size) return;
    const open = new Set(undecided(threadId, heldEnds.get(threadId)!.keys()));
    letGo(threadId, [...heldEnds.get(threadId)!.keys()].filter((tip) => !open.has(tip)));
  }

  function letGo(threadId: string, tips: string[]): void {
    if (!tips.length) return;
    hiddenTable().prepare("DELETE FROM sync_v2_held WHERE thread = ? AND tip IN (SELECT value FROM json_each(?))").run(threadId, JSON.stringify(tips));
    for (const tip of tips) heldEnds.get(threadId)?.delete(tip);
  }

  function forgetEnds(threadId: string, tips: string[]): void {
    if (!tips.length) return;
    letGo(threadId, tips);
    hiddenTable().prepare("DELETE FROM sync_v2_hidden WHERE thread = ? AND leaf IN (SELECT value FROM json_each(?))").run(threadId, JSON.stringify(tips));
    for (const tip of tips) hidden(threadId).delete(tip);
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

  /** A new parent from another PC cannot close a loop or cut off a shown line. */
  function placement(target: StoredTask, changes: SyncChange[], incoming: boolean) {
    const { threadId } = target;
    const db = messageDatabase();
    const leaf = storedLeaf(db, threadId);
    // SAFETY: The sync engine validates each row before adding a change page.
    const parents = Object.fromEntries(changes.flatMap((change) => change.kind === "row" ? [[change.rowId, (change.value as Message).parentId ?? null] as const] : []));
    for (const change of incoming ? changes : []) {
      const lower = change.kind === "row" && change.conflict ? lowerPlace(db, engine, target, change.rowId, parents) : undefined;
      if (!lower) continue;
      parents[change.rowId] = lower;
      changes = changes.map((other) => other === change ? { ...change, value: { ...(change.value as Message), parentId: lower } } : other);
    }
    const known = leaf ? db.prepare(`SELECT m.id, json_extract(m.json, '$.parentId') AS parent, json_extract(m.json, '$.parentId') IS NOT c.value AS moved
      FROM json_each(?) c CROSS JOIN messages m ON m.thread_id = ? AND m.id = c.key WHERE moved OR m.role = 'user'`).all(JSON.stringify(parents), threadId) : [];
    const row = rowReader(db, threadId);
    const moved = known.flatMap((row) => row.moved ? [{ id: String(row.id), from: row.parent ? String(row.parent) : null }] : []);
    // SAFETY: The sync engine validates each head before adding a change page.
    const head = changes.findLast((change) => change.kind === "head")?.value as string | null | undefined;
    const goesOnShown = Boolean(leaf) && (head === undefined || leadsTo(db, threadId, head, leaf!, parents, PATH_ROWS, row));
    // the page and the rows near by tell it for most rows, so the path is read for the few that are left
    const cutOff = (rows: ReadonlyArray<{ id: string; from: string | null }>) => rows.flatMap(({ id, from }) => {
      if (!from || (goesOnShown && staysAbove(db, threadId, leaf, id, from, parents, row))) return [];
      const passed = new Set<string>();
      let at = parents[id] ?? null;
      while (at && at !== from && Object.hasOwn(parents, at) && !passed.has(at)) {
        passed.add(at);
        at = parents[at] ?? null;
      }
      return at !== from && !pathHolds(db, threadId, at, new Set([from])) && pathHolds(db, threadId, leaf, new Set([id])) !== false ? [{ id, from }] : [];
    });
    const cut = cutOff(moved);
    const placed = new Map<string, PlacedRow>();
    let end: string | undefined;
    /** The page with the `placed` rows on their new places. Its own end comes last: it can stand further down. */
    const withPlaced = (tip = end) => {
      // SAFETY: The sync engine validates each row before adding a change page.
      const sent = new Map(changes.flatMap((change) => change.kind === "row" ? [[change.rowId, change.value as Message] as const] : []));
      const { mutations, page } = moves([...placed.values()].map((row): Message => ({ ...(sent.get(row.id) ?? readMessage(threadId, row.id)!), ...row })));
      return { mutations, rows: [...moves([], tip).page, ...page, ...changes.filter((change) => change.kind !== "row" || !placed.has(change.rowId))] };
    };
    let request: SyncMovePage | undefined;
    if (incoming) {
      const loops = breakLoops(db, engine, target, parents, moved, aboveNotices(threadId, leaf), row);
      for (const { id, parentId } of loops.moves) placed.set(id, { id, parentId });
      end = loops.end;
      // the rows of a loop have new places, so others can be cut off now
      const bare = placed.size ? cutOff([...moved.filter(({ id }) => !placed.has(id)), ...loops.moves]) : cut;
      if (bare !== cut) cut.push(...bare);
      if (bare.length) request = { changes: placed.size ? withPlaced().rows : changes, moved: bare, parents };
    }
    return { leaf, changes, known, moved, cut, placed, end, request, withPlaced };
  }

  type Placement = ReturnType<typeof placement> & { along?: SyncPlacement };

  function applyTo(target: StoredTask, threadId: string, page: SyncChange[], local = false, pathChanged?: boolean, prepared?: Placement): void {
    withMessageTransaction((db) => {
      const plan: Placement = prepared ?? placement(target, page, false);
      const { leaf, changes, cut, placed, withPlaced } = plan;
      if (plan.known.length) checkedEnds.delete(threadId);
      if (plan.moved.length) pathMoves.set(threadId, (pathMoves.get(threadId) ?? 0) + 1);
      const along = plan.along ?? (plan.request && findAlongside(db, engine, target, plan.request));
      if (along) for (const row of along.rows) placed.set(row.id, row);
      const end = along?.end ?? plan.end;
      if (placed.size) {
        const { mutations, rows } = withPlaced(end);
        // the page's end was checked on the old places
        const { changes: kept, held } = prepared && leaf ? growing(target, rows, aboveNotices(threadId, leaf)!) : { changes: rows, held: undefined };
        if (held) hold(threadId, held);
        write(target, threadId, kept, local);
        // a new version would replace both of a row that has two: such a row changes its place on this PC only
        const sends = mutations.filter((mutation) => mutation.kind !== "row" || !hasTwoVersions(engine, target, mutation.value.id));
        // a held end is still to be joined: nobody has answered it
        if (end && !held && storedLeaf(db, threadId) === end) sends.push({ kind: "head", value: end });
        if (sends.length) commitMoves(target, sends);
      } else write(target, threadId, changes, local, pathChanged);
      const now = storedLeaf(db, threadId);
      const confirmed = along?.leaf === now && !room(target) ? along.shown : undefined;
      const holds = (id: string) => id === now || confirmed?.has(id) || pathHolds(db, threadId, now, new Set([id]));
      const kept = leaf ? holds(leaf) : true;
      if (leaf && !kept) {
        settledEnds.delete(threadId);
        const end = aboveNotices(threadId, leaf);
        if (end) hide(threadId, end, end === leaf && kept === false);
      }
      for (const { from } of cut) {
        const shown = holds(from);
        // a join of this PC's own keeps every row, also where the path is too long to look
        if (shown === false || (shown === undefined && !local)) hide(threadId, from, shown === false);
      }
    });
  }

  function moves(values: Message[], end?: string): { mutations: SyncMutation[]; page: SyncChange[] } {
    const mutations: SyncMutation[] = values.map((value) => ({ kind: "row", value }));
    const page: SyncChange[] = values.map((value) => ({ cursor: 0, kind: "row", rowId: value.id, value, conflict: false }));
    if (end) {
      mutations.push({ kind: "head", value: end });
      page.push({ cursor: 0, kind: "head", rowId: "", value: end, conflict: false });
    }
    return { mutations, page };
  }

  function commitMoves(task: StoredTask, mutations: SyncMutation[], show?: (at: number, size: number) => void): void {
    const { threadId } = task;
    const beforeSeq = engine.seen(threadId)[writer] ?? 0;
    for (let at = 0; at < mutations.length; at += 120) {
      engine.commit(task, project(threadId, task, mutations.slice(at, at + 120), true), undefined, () => show?.(at, 120));
    }
    const lastSeq = engine.seen(threadId)[writer] ?? 0;
    afterMessageCommit(() => {
      schedule(threadId);
      if (task.eligible) notifyLocalCommit({ botSyncId: task.botSyncId, threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq });
    });
  }

  /** Sends rows on this PC below other parents, with the chat's new end if there is one. */
  function place(task: StoredTask, rows: PlacedRow[], end?: string): void {
    const { mutations, page } = moves(rows.map((row): Message => ({ ...readMessage(task.threadId, row.id)!, ...row })), end);
    commitMoves(task, mutations, (at, size) => applyTo(task, task.threadId, page.slice(at, at + size), true));
  }

  /** The rows written here below `from` since `at`, below `to` instead: they come after both lines. */
  function goesOn(threadId: string, from: string | null, at: number, to: string): Array<{ id: string; parentId: string }> {
    if (!from) return [];
    // below `from` they stand below `to` already when `from` does, and a row on the way up from `to` would end up below itself
    const db = messageDatabase();
    if (pathHolds(db, threadId, from, new Set([to]), Number.MAX_SAFE_INTEGER)) return [];
    return wroteBelow(db, threadId, from, at, to).map((id) => ({ id, parentId: to }));
  }

  function write(target: Target, threadId: string, changes: SyncChange[], local: boolean, pathChanged?: boolean): void {
    const rooms = room(target);
    if (!rooms) return host.store.applySyncChanges(target.botId, threadId, changes, pathChanged);
    // SAFETY: The sync engine validates each row before adding a change page.
    rooms.apply(target.botId, threadId, local ? changes : changes.map((change) => change.kind === "row" ? { ...change, value: rooms.incoming(change.value as Message) } : change));
  }

  function stored(threadId: string): StoredTask | undefined {
    return storedTaskSchema.optional().parse(messageDatabase().prepare("SELECT * FROM sync_v2_store WHERE threadId = ?").get(threadId));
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
      .get(task.threadId, ...NOTICE_NAMES)));
  }

  const shownEnd = (threadId: string) => aboveNotices(threadId, withMessageTransaction((db) => storedLeaf(db, threadId)));

  function showsOwn(task: StoredTask, leaf = shownEnd(task.threadId)): boolean {
    return Boolean(leaf && !engine.variants(task, "row", leaf).length && ownChat(task));
  }

  // A deletion across a gap can hide the prefix, but cannot advance the cursor or answer a concurrent edit.
  function hideDeleted(task: StoredTask): void {
    if (task.deleted || room(task) || host.running(task.threadId)) return;
    const deletion = engine.pendingDeletion(task);
    if (!deletion || ownChat(task) || !currentTarget(task)) return;
    const { cursor } = task;
    const change: SyncChange = { cursor, kind: "delete", rowId: "", value: deletion.value, conflict: false };
    consume(task, { changes: [change], cursor, revive: false }, false);
  }

  function nextPage(task: StoredTask, boot = false) {
    const page = engine.changes(task, task.cursor);
    if (!page.length) return undefined;
    if (boot && !room(task) && (host.running(task.threadId) || engine.piled(task, task.cursor))) {
      engine.resumeBeside(task, shownEnd(task.threadId));
      return undefined;
    }
    if (boot && engine.needsHeadLook(task) && engine.mayFork(task)) return undefined;
    const deleted = (engine.deletion(task).deleted || Boolean(task.deleted && engine.pendingDeletion(task))) && (Boolean(task.deleted) || !ownChat(task));
    const leaf = page.some((change) => change.kind === "head") ? shownEnd(task.threadId) : null;
    const own = leaf !== null && showsOwn(task, leaf);
    const wanted = deleted && task.deleted ? [] : page.filter((change) => change.kind === "delete" ? deleted : change.kind !== "head" || !own);
    const { changes, held } = leaf && !deleted && !task.deleted ? growing(task, wanted, leaf) : { changes: wanted, held: undefined };
    const moves = room(task) ? false : host.store.syncPathChange(task.botId, task.threadId, underNotice(task, changes));
    return { changes, cursor: page.at(-1)!.cursor, moves, revive: Boolean(task.deleted && !deleted), held };
  }

  // A later turn on the PC that saw the delete can meet one still on its way from the other PC.
  function blocksJoin(task: StoredTask): boolean {
    const deletes = engine.variants(task, "delete").filter((item) => !item.version.legacy);
    if (!deletes.length) return false;
    const heads = engine.variants(task, "head").filter((item) => !item.version.legacy);
    return deletes.some((item) => !heads.some(({ version }) => (version.seen[item.writerId] ?? 0) >= item.version.seq));
  }

  /** The page without the heads that would take the shown end off the screen, and the last of those. */
  function growing(task: StoredTask, page: SyncChange[], shown: string): { changes: SyncChange[]; held?: string } {
    // SAFETY: The sync engine validates each row before adding a change page.
    const parents = Object.fromEntries(page.flatMap((change) => change.kind === "row" ? [[change.rowId, (change.value as Message).parentId ?? null] as const] : []));
    let held: string | undefined;
    const row = withMessageTransaction((db) => rowReader(db, task.threadId));
    let heads: ReturnType<typeof engine.variants> | undefined;
    const picked = () => (heads ??= engine.variants(task, "head"))[0]?.version;
    const changes = page.filter((change) => {
      if (change.kind !== "head") return true;
      if (!change.value) return !picked()?.value;
      const head = String(change.value);
      const grows = withMessageTransaction((db) => leadsTo(db, task.threadId, head, shown, parents, PATH_ROWS, row));
      const current = grows ? undefined : picked();
      if (!grows && !current?.legacy) {
        // resolveHeads skips deletion conflicts, so only the current pick can replace the shown end.
        if (blocksJoin(task)) return head === current?.value;
        held = head;
        return false;
      }
      shown = head;
      held = undefined;
      return true;
    });
    return { changes, held };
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

  /** The last line of each stretch the page brings that is not stored yet, tool steps aside. */
  function newLines(db: DatabaseSync, threadId: string, changes: SyncChange[]): string[] {
    // SAFETY: The sync engine validates each row before adding a change page.
    const rows = changes.flatMap((change) => change.kind === "row" ? [change.value as Message] : []).filter((row) => row.kind !== "activity" && row.kind !== "compaction");
    const above = new Set(rows.map((row) => row.parentId));
    const ends = rows.filter((row) => !above.has(row.id)).map((row) => row.id);
    if (!ends.length) return [];
    return db.prepare(`SELECT value FROM json_each(?) WHERE NOT EXISTS
      (SELECT 1 FROM messages WHERE thread_id = ? AND id = value)`).all(JSON.stringify(ends), threadId).map(({ value }) => String(value));
  }

  function consume(task: StoredTask, { changes, cursor, revive, held }: { changes: SyncChange[]; cursor: number; revive: boolean; held?: string }, moves: boolean, prepared = incoming(task, changes)): void {
    withMessageTransaction((db) => {
      if (!currentTarget(task)) throw new Error("Chat sync target changed");
      const prior = db.prepare("SELECT deleted FROM sync_v2_store WHERE threadId = ?").get(task.threadId);
      if (prior?.deleted !== task.deleted) throw new Error("Chat sync deletion changed");
      const looked = hiddenTable().prepare("UPDATE sync_v2_looks SET cursor = ? WHERE thread = ? AND leaf = '' AND cursor = ?").run(cursor, task.threadId, task.cursor).changes;
      const written = looked ? newLines(db, task.threadId, changes) : [];
      for (const [question, reply] of prepared.replies) db.prepare("INSERT OR REPLACE INTO sync_v2_replies VALUES (?, ?, ?)").run(task.threadId, question, reply);
      applyChanges(task, prepared, moves);
      if (held) hold(task.threadId, held);
      const now = storedLeaf(db, task.threadId);
      for (const id of written) if (!pathHolds(db, task.threadId, now, new Set([id]))) oweLook(task.threadId, id);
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
        if (value) applyChanges(task, incoming(task, [{ cursor, kind: "row", rowId, value, conflict: false }]), false);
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
    if (page.revive) {
      holdOwed(task);
      await restore(task, () => consume(task, page, moves, incoming(task, page.changes, settled)));
      return true;
    }
    const prepared = incoming(task, page.changes, settled);
    const { plan } = prepared;
    if (plan.request) {
      const before = chatStamp(task.threadId);
      plan.along = await historyReader().alongside(task, plan.request);
      if (host.running(task.threadId) || chatStamp(task.threadId) !== before) return true;
    }
    holdOwed(task);
    consume(task, page, moves, prepared);
    return true;
  }

  /** Another PC's question can go in below a note that waits here, and the bot would take the note as answered. */
  function holdOwed(task: StoredTask): void {
    if (!room(task)) host.store.holdPaneNotes(task.botId, task.threadId, owedNotes(host.store, task.botId, task.threadId, host.deviceId));
  }

  /** A peer's end is the one shown here when only an old notice, which never went out, hangs below it. */
  function underNotice(task: StoredTask, changes: SyncChange[]): SyncChange[] {
    let leaf: string | null | undefined;
    return changes.map((change) => {
      if (change.kind !== "head") return change;
      if (leaf === undefined) leaf = withMessageTransaction((db) => storedLeaf(db, task.threadId));
      if (leaf && change.value !== leaf && change.value === aboveNotices(task.threadId, leaf)) return { ...change, value: leaf };
      leaf = null;
      return change;
    });
  }

  function incoming(task: StoredTask, changes: SyncChange[], settled?: SettledQuestions) {
    const replies = new Map<string, string>();
    const moved: SyncMutation[] = [];
    const rooms = room(task);
    for (const change of changes) {
      if (change.kind !== "row") continue;
      const answer = settled?.get(change.rowId);
      if (answer && waiting(change)) {
        change.value = { ...change.value, card: answer.card };
        if (answer.reply) replies.set(change.rowId, answer.reply);
      }
      // SAFETY: The sync engine validates each row before adding a change page.
      const send = !rooms && engine.movedSend(task, change.value as Message);
      if (!send) continue;
      change.value = send.value;
      moved.push(send);
    }
    const plan: Placement = placement(task, underNotice(task, changes), true);
    return { replies, moved, plan };
  }

  function applyChanges(task: StoredTask, { plan, moved }: ReturnType<typeof incoming>, pathChanged?: boolean): void {
    if (moved.length) commitMoves(task, moved);
    applyTo(task, task.threadId, plan.changes, false, pathChanged, plan);
  }

  async function restore(task: StoredTask, consumePage?: () => void): Promise<void> {
    const { threadId, botId } = task;
    const rooms = room(task);
    const mail: string[] = [];
    await withLogKept(() => host.store.restoreThread(threadId, async (write, publish) => {
      let after = "";
      for (;;) {
        const saved = stored(threadId);
        if (closed || !owns(task, threadId) || saved?.deleted !== task.deleted || saved.cursor !== task.cursor ||
          saved.botSyncId !== task.botSyncId || saved.botId !== botId) throw new Error("Chat sync target changed");
        const rows = engine.recoveryRows(task, after, MERGE_PAGE);
        if (!rows.length) break;
        for (const change of rows) {
          // SAFETY: Recovery returns only validated rows.
          const row = change.value as Message;
          if (rooms) change.value = rooms.incoming(row);
          if (unreadMail(row)) mail.push(row.id);
        }
        write(rows);
        after = rows.at(-1)!.rowId;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      // The task, its end and the page that brought it back become visible together.
      withMessageTransaction((db) => {
        const metadata = storedTaskSchema.pick({ title: true, createdAt: true }).parse(engine.variants(task, "metadata")[0]?.version.value ?? task);
        const changes: SyncChange[] = [{ cursor: 0, kind: "metadata", rowId: "", value: metadata, conflict: false }];
        const head = engine.variants(task, "head")[0];
        if (head) changes.push({ cursor: 0, kind: "head", rowId: "", value: head.version.value, conflict: false });
        afterMessageCommit(publish);
        if (rooms) rooms.apply(botId, threadId, changes);
        else host.store.applySyncChanges(botId, threadId, changes, undefined, mail);
        db.prepare("UPDATE sync_v2_store SET title = ?, createdAt = ? WHERE threadId = ?").run(metadata.title, metadata.createdAt, threadId);
        consumePage?.();
      });
    }));
  }

  /** The conflict changes no look has settled: after the last one it did, through the newest. */
  function newConflict(task: StoredTask, db: DatabaseSync): { after: number; through: number } | undefined {
    const through = Number(db.prepare("SELECT cursor FROM sync_v2_changes WHERE thread = ? AND conflict = 1 AND cursor <= ? ORDER BY cursor DESC LIMIT 1")
      .get(task.threadId, task.cursor)?.cursor ?? 0);
    const after = Number(db.prepare("SELECT cursor FROM sync_v2_notices WHERE thread = ?").get(task.threadId)?.cursor ?? 0);
    return through > after ? { after, through } : undefined;
  }

  async function checkUnseen(task: StoredTask, transport: PathReader): Promise<void> {
    const { threadId } = task;
    if (!host.running(threadId)) withMessageTransaction((db) => {
      const unchecked = newConflict(task, db);
      if (unchecked) db.prepare("INSERT INTO sync_v2_notices VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET cursor = excluded.cursor").run(threadId, unchecked.through);
    });
    while (!settledEnds.has(threadId) && !task.deleted && !host.running(threadId)) {
      const ends = new Map(hidden(threadId));
      const open = undecided(threadId);
      for (const end of open) ends.delete(end);
      const first = !ends.delete("");
      const own = first && ownHead(threadId);
      const leaf = withMessageTransaction((db) => storedLeaf(db, threadId));
      if (own && own !== leaf && !ends.has(own)) ends.set(own, true);
      if (!ends.size && open.length && !first) return;
      if (!ends.size) {
        settledEnds.add(threadId);
        if (!first) return;
        hidden(threadId).set("", false);
        firstLooks.push(threadId);
        return;
      }
      const asked = hidden(threadId);
      const checked = checkedEnds.get(threadId);
      const split = keptSplits.get(threadId);
      const unseen = await transport.unseen(task, leaf, [...ends].map(([end, fresh]) => ({ end, fresh: fresh && !split, fork: fresh ? undefined : checked?.forks.get(end) })), checked?.leaf);
      // a line written on top meanwhile puts nothing out of sight, and asking again for each would hold up the other PCs' lines until the writing stops
      const onTop = withMessageTransaction((db) => {
        const now = storedLeaf(db, threadId);
        return now === leaf || Boolean(leaf && pathHolds(db, threadId, now, new Set([leaf])));
      });
      if (host.running(threadId) || !onTop || hidden(threadId) !== asked) continue;
      withMessageTransaction(() => {
        keepHidden(threadId, ["", ...open, ...unseen.ends.map(({ end }) => end)]);
        logGone(threadId, unseen, ends, split);
        afterMessageCommit(() => {
          keptSplits.delete(threadId);
          settledEnds.add(threadId);
          checkedEnds.set(threadId, { leaf, forks: new Map(unseen.ends.map(({ end, fork }) => [end, fork])) });
        });
      });
    }
  }

  /** Names each line a person typed that left the screen without their doing, once for good. */
  function logGone(threadId: string, unseen: SyncUnseen, ends: Map<string, boolean>, split?: string): void {
    const linesToLog = unseen.ends.flatMap(({ line }) => line ? [line] : []);
    if (!linesToLog.length) return;
    const added = new Set(hiddenTable().prepare("INSERT OR IGNORE INTO sync_v2_gone SELECT ?, value FROM json_each(?) RETURNING line")
      .all(threadId, JSON.stringify(linesToLog)).map(({ line }) => line));
    for (const { end, line, lines, by } of unseen.ends) {
      if (!line || !added.delete(line)) continue;
      const way = split ?? (ends.get(end) ? "another version shows" : "found after a restart");
      afterMessageCommit(() => console.log(`chat sync v2: ${threadId} no longer shows ${lines} typed here (${way}, by ${by?.slice(0, 8) ?? "unknown"})`));
    }
  }

  function keepHidden(threadId: string, ends: string[]): void {
    const db = hiddenTable();
    checkedEnds.delete(threadId);
    const kept = JSON.stringify(ends);
    db.prepare("DELETE FROM sync_v2_hidden WHERE thread = ? AND leaf NOT IN (SELECT value FROM json_each(?))").run(threadId, kept);
    db.prepare("INSERT OR IGNORE INTO sync_v2_hidden SELECT ?, value FROM json_each(?)").run(threadId, kept);
    afterMessageCommit(() => hiddenEnds?.set(threadId, new Map(ends.map((end) => [end, false]))));
  }

  // per task: one chat's bad row must not keep the app from starting
  const isolated = (threadId: string, work: () => void) => {
    try {
      work();
    } catch (error) {
      console.warn("chat sync v2: boot failed for a chat", threadId, error);
    }
  };
  for (const bot of host.store.bots) {
    for (const task of host.store.tasks(bot.id)) {
      const target = host.target(task.threadId);
      if (target) register(task.threadId, target);
    }
  }
  const saved = withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare("SELECT * FROM sync_v2_store").all()));
  for (const task of saved) {
    if (!owns(task, task.threadId)) continue;
    if (task.eligible) isolated(task.threadId, () => {
      if (task.cursor || engine.changes(task, 0, 1).length) hideDeleted(task);
    });
    const change: SyncChange = task.deleted
      ? { cursor: 0, kind: "delete", rowId: "", value: { deletedAt: 0 }, conflict: false }
      : { cursor: 0, kind: "metadata", rowId: "", value: { title: task.title, createdAt: task.createdAt }, conflict: false };
    const current = taskOf(task, task.threadId);
    // A pull registers the thread before any metadata or messages arrive.
    const pending = !current && !room(task) && !task.cursor && task.createdAt === 0 && task.title === "New task" && fresh(task.threadId);
    if (!current && host.store.trash.emptied.some(note => note.botId === task.botId && note.threadIds.includes(task.threadId))) continue;
    if (task.deleted || (!pending && (!current || current.title !== task.title || current.createdAt !== task.createdAt))) {
      applyTo(task, task.threadId, [change]);
    }
    if (!task.eligible) continue;
    isolated(task.threadId, () => {
      const page = nextPage(task, true);
      if (!page || !currentTarget(task)) return;
      if (page.held) deferredLive.set(task.threadId, "waiting");
      if (!page.revive && !Array.isArray(page.moves) && !page.changes.some(waiting)) {
        const prepared = incoming(task, page.changes);
        if (!prepared.plan.request) consume(task, page, page.moves, prepared);
      }
    });
  }
  // A packet can be saved before its chat is registered or applied before its page is shown.
  const stagedAtBoot = withMessageTransaction((db) => z.array(storedTaskSchema.pick({ threadId: true, botSyncId: true })).parse(db.prepare(`
    SELECT t.thread AS threadId, t.bot AS botSyncId FROM sync_v2_threads t
    LEFT JOIN sync_v2_store s ON s.threadId = t.thread
    WHERE EXISTS (SELECT 1 FROM sync_v2_packets p WHERE p.thread = t.thread AND p.applied = 0)
       OR EXISTS (SELECT 1 FROM sync_v2_changes c WHERE c.thread = t.thread AND c.cursor > s.cursor)`).all()));
  for (const scope of stagedAtBoot) void serial(() => queueChat(scope.threadId, () => adoptStaged(scope))).catch(() => {});
  let closed = false;
  const flushNow = async (threadId: string) => {
    // close() drained the queue without this flush; running it now would reopen the worker
    if (closed) return "skipped" as const;
    return serial(() => queueChat(threadId, () => flush(threadId)));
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
    const paired = mutations.length > 1 && mutations.some((mutation) => mutation.kind === "head");
    const rivals: string[] = [];
    const outcome = withMessageTransaction(() => {
      const task = register(threadId, target);
      if (!task) {
        write();
        return { changed: false, commit: null, pictures: false };
      }
      let pictures = false;
      const beforeSeq = engine.seen(threadId)[writer] ?? 0;
      const line = paired && !isRoomScope(target.botSyncId) && mutations.length === 2 && mutations[0]?.kind === "row" ? mutations[0].value : undefined;
      if (line && answersQuestion(line) && line.answersCard === undefined && !engine.variants(task, "row", line.id).length) {
        // Save the empty link before another PC can put a question above this line.
        const question = messageDatabase().prepare(`SELECT 1 FROM messages WHERE thread_id = ? AND kind = 'options'
          AND json_extract(json, '$.card.askUser') = 1 AND json_extract(json, '$.card.answered') IS NULL
          AND json_extract(json, '$.card.dismissed') IS NOT 1`).get(threadId);
        if (!question) line.answersCard = "";
      }
      const outgoing = project(threadId, target, mutations).filter((mutation) => {
        const rowId = mutation.kind === "row" ? mutation.value.id : "";
        if (mutation.kind === "row" && deferredLive.has(threadId)) {
          const db = messageDatabase();
          const held = db.prepare("SELECT cursor, json FROM sync_v2_changes WHERE thread = ? AND cursor > ? AND kind = 'row' AND row_id = ? ORDER BY cursor DESC LIMIT 1")
            .get(threadId, task.cursor, rowId);
          const shown = held && readMessage(threadId, rowId);
          if (held && shown) {
            mutation.value = applyTap(shown, mutation.value, JSON.parse(String(held.json)));
            db.prepare("UPDATE sync_v2_changes SET json = ? WHERE thread = ? AND cursor = ?").run(JSON.stringify(mutation.value), threadId, held.cursor);
          }
        }
        const variants = engine.variants(task, mutation.kind, rowId);
        if (mutation.kind === "head" && paired && variants.length > 1) rivals.push(...variants.flatMap(({ version }) => version.value ? [String(version.value)] : []));
        return variants.length !== 1 || JSON.stringify(variants[0].version.value) !== JSON.stringify(mutation.value);
      });
      const metadata = taskOf(target, threadId);
      if (metadata && !outgoing.some((mutation) => mutation.kind === "metadata" || mutation.kind === "delete")) {
        if (!engine.variants(task, "metadata").length || task.title !== metadata.title || task.createdAt !== metadata.createdAt) {
          outgoing.unshift({ kind: "metadata", value: { title: metadata.title, createdAt: metadata.createdAt } });
        }
      }
      const shown = paired ? shownEnd(threadId) : undefined;
      engine.commit(task, outgoing, undefined, (db) => {
        write();
        // this line's head has seen the other PCs' ends, so they are no longer offered
        for (const end of rivals) if (end !== shown && !pathHolds(db, threadId, storedLeaf(db, threadId), new Set([end]))) hide(threadId, end);
        // an edit takes only its own question off the screen: the look brings back what another PC typed beside it
        if (shown && !pathHolds(db, threadId, storedLeaf(db, threadId), new Set([shown]))) {
          hidden(threadId);
          if (mutations.some((mutation) => mutation.kind === "row" && answersQuestion(mutation.value))) edited.add(threadId);
          oweLook(threadId, shown);
        }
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
            pictures = Boolean(task.eligible);
          }
        }
      }, false, shown);
      const afterSeq = engine.seen(threadId)[writer] ?? 0;
      const commit: LocalCommitNotice | null = task.eligible && outgoing.length > 0 && afterSeq > beforeSeq
        ? { botSyncId: task.botSyncId, threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq }
        : null;
      if (commit && outgoing.some((mutation) => mutation.kind === "delete")) commit.deleted = true;
      return { changed: outgoing.length > 0, commit, pictures };
    });
    if ([...hidden(threadId).keys()].some(Boolean) && mutations.some((mutation) => mutation.kind === "head")) {
      settledEnds.delete(threadId);
      // a head on its own is a version the person picked
      if (mutations.length === 1) withMessageTransaction(() => {
        keepHidden(threadId, hidden(threadId).has("") ? [""] : []);
        release(threadId);
      });
    }
    if (outcome.changed) schedule(threadId);
    const folder = outcome.pictures && host.enabled() && host.folder();
    if (folder) sendPictures(threadId, folder);
    notifyLocalCommit(outcome.commit);
  });

  async function client(): Promise<ThreadSyncV2 | null> {
    const folder = host.folder();
    if (!host.enabled() || !folder) return null;
    if (worker && (workerFolder !== folder || worker.failed)) {
      const old = worker;
      await old.close();
      if (worker === old) worker = undefined;
    }
    if (!worker) {
      worker = new ThreadSyncV2({ ...options, folder });
      workerFolder = folder;
    }
    return worker;
  }

  function historyReader(): ThreadSyncV2 {
    if (!history || history.failed) history = new ThreadSyncV2(options);
    return history;
  }

  // Keep the folder worker ready for other sends even when a send started the first look.
  async function lookHeads(task: StoredTask): Promise<void> {
    await client();
    await historyReader().lookHeads(task);
  }

  function serial<T>(work: () => Promise<T>, lane: keyof typeof queues = "folder"): Promise<T> {
    jobs++;
    const next = queues[lane].then(work);
    queues[lane] = next.then(() => {}, (error) => console.warn("chat sync v2:", error)).then(() => {
      if (--jobs || !history) return;
      const reader = history;
      history = undefined;
      return reader.close().catch((error) => console.warn("chat sync v2:", error));
    });
    return next;
  }

  /** One chat's work in the order it came. What needs no worker goes here alone, so no other chat's read holds it. */
  function inChat<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    waitingDownloads.get(threadId)?.start();
    const next = (lanes.get(threadId) ?? Promise.resolve()).then(() => {
      running.set(threadId, done);
      return work();
    });
    const done: Promise<void> = next.then(() => {}, (error) => console.warn("chat sync v2:", error)).then(() => {
      running.delete(threadId);
      if (lanes.get(threadId) === done) lanes.delete(threadId);
    });
    lanes.set(threadId, done);
    return next;
  }

  /** The queue's work on one chat. */
  function queueChat<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    return inChat(threadId, async () => {
      queuedChat = threadId;
      try {
        return await work();
      } finally {
        queuedChat = undefined;
      }
    });
  }

  async function flush(threadId: string): Promise<"running" | "written" | "skipped"> {
    if (host.running(threadId)) return "running";
    const task = stored(threadId);
    if (!task?.eligible) return "skipped";
    if (await resumeMerge(task)) return "running";
    if (deferredLive.has(threadId) || undecided(threadId).length) {
      const deferred = await projectLive(task);
      if (deferred || host.running(threadId)) return "running";
    } else host.landed?.(threadId);
    const transport = await client();
    if (!transport) return "skipped";
    if (host.running(threadId)) return "running";
    const folder = workerFolder!;
    bytesPublished += (await transport.flush(task, undefined, engine.seen(task.threadId)[writer] ?? 0)).bytesWritten;
    sendPictures(threadId, folder);
    if (syncHold.until(threadId) === "caught-up") await pull(threadId).catch((error) => console.warn("chat sync v2: pull failed", error));
    return "written";
  }

  function sendPictures(threadId: string, folder: string): void {
    setImmediate(() => {
      if (closed || !host.enabled() || host.folder() !== folder) return;
      try {
        flushPictures(threadId, folder);
      } catch (error) {
        console.warn("picture sync: publish failed", error);
      }
    }).unref();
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
      host.onPictures?.();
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

  function imported(task: StoredTask, cursor: number, before: number | null): void {
    if (task.cursor === cursor || room(task)) return;
    const latest = lastMessageAt(task.threadId);
    host.store.applySyncImport(() => host.imported(task.botId, latest !== null && (before === null || latest > before)));
  }

  async function pull(threadId: string, target = host.target(threadId), ready?: () => void): Promise<void> {
    if (!host.enabled() || !target || !owns(target, threadId)) return;
    const task = register(threadId, target);
    if (!task?.eligible || task.botId !== target.botId || task.botSyncId !== target.botSyncId || !currentTarget(task, true)) return;
    const transport = await client();
    if (!transport || await resumeMerge(task)) return;
    caughtUp.delete(threadId);
    const pulled = await transport.pull(task);
    if (!host.enabled() || host.folder() !== workerFolder) return;
    if (host.running(threadId)) {
      syncHold.defer(threadId);
      return saveBeside(task);
    }
    const show = host.store.beginHistory(threadId, !task.cursor || deferredLive.has(threadId) || engine.piled(task, task.cursor));
    // A downloaded page and its receipt have to land before the first local line.
    await showPull(task, transport, pulled.heads?.length || pulled.sqlRowsTouched ? undefined : ready).finally(show);
    if (!host.enabled() || host.folder() !== workerFolder) return;
    const applied = syncHold.pulled(workerFolder!, task, pulled.heads);
    if (room(target)) return;
    const gaps = missingUpdates(pulled, applied).filter((gap) => host.away?.(gap.writer, threadId) ?? true);
    // leftovers no message stands on wait: asked about again only once something came in or went out
    const look = gaps.length ? JSON.stringify([workerFolder, task.cursor, gaps, pulled.held]) : "";
    if (look && look !== looked.get(threadId)) await transport.relay(task, gaps);
    looked.set(threadId, look);
  }

  async function showPull(task: StoredTask, transport: ThreadSyncV2, ready?: () => void): Promise<void> {
    const { threadId, cursor } = task;
    const before = lastMessageAt(threadId);
    let own = ownHead(threadId);
    const needed = await adopt(task, transport);
    if (task.cursor === cursor) {
      await searchLeft(task, transport);
      own = ownHead(threadId);
    }
    await resolveHeads(task, transport, task.cursor !== cursor || !hidden(threadId).has(""), own, true, ready);
    // Repeated picks of our end can still have two writers until resolveHeads folds them.
    if (task.cursor !== cursor && (editOwesLook(threadId) || own && !heldEnds.get(threadId)?.size &&
      !messageDatabase().prepare("SELECT 1 FROM sync_v2_changes WHERE thread = ? AND cursor > ? AND (kind != 'head' OR json != ?) LIMIT 1")
        .get(threadId, cursor, JSON.stringify(own)) && shownEnd(threadId) === own)) await searchLeft(task, transport);
    await checkUnseen(task, transport);
    if (!host.running(threadId)) {
      deferredLive.delete(threadId);
      host.landed?.(threadId, needed);
    }
    imported(task, cursor, before);
  }

  async function requested(threadId: string): Promise<void> {
    if (!host.enabled()) return;
    const target = host.target(threadId);
    if (!target) return;
    const bot = !room(target) && host.store.bot(target.botId);
    const first = bot && bot.threadId === threadId && host.store.taskByThread(bot.id, threadId)?.createdAt === bot.createdAt && fresh(threadId);
    const files = host.fetchChat?.(threadId, first ? target.botSyncId : undefined);
    if (!files && app.running(threadId)) return;
    if (!files && !waitingDownloads.has(threadId) && looking.has(threadId) && running.get(threadId) === lanes.get(threadId) && !editOwesLook(threadId)) return;
    if (files) await files;
    if (closed) return;
    await pullFirst(threadId, undefined, Boolean(files));
    if (first && fresh(threadId)) {
      const transport = await client();
      if (!transport) return;
      for (const id of await transport.threads(target.botSyncId)) {
        if (id !== threadId && !host.running(id)) await pullFirst(id, target);
      }
    }
  }

  /** A send's pull: no look starts before it is through, so it waits at most for the rest of the one that runs. A look that is due is left to the next poll. */
  function pullFirst(threadId: string, target?: Target, downloaded = false): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // A sibling can move the bot to another task. Finish that import before the send picks its chat.
      const work = inChat(threadId, () => pull(threadId, target, target || downloaded ? undefined : resolve));
      const done: Promise<void> = work.then(resolve, reject).then(() => {
        if (sends.get(threadId) === done) sends.delete(threadId);
      });
      sends.set(threadId, done);
    });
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

  async function resolveReparentConflicts(task: StoredTask, unchecked: { after: number; through: number }): Promise<boolean> {
    const stamp = chatStamp(task.threadId);
    const { rows: resolved, end } = await historyReader().conflicts(task, unchecked.after, unchecked.through, shownEnd(task.threadId));
    if (host.running(task.threadId) || chatStamp(task.threadId) !== stamp) return false;
    if (!resolved.length) return true;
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
      if (end && i + 120 >= resolved.length) {
        mutations.push({ kind: "head", value: end });
        changes.push({ cursor: 0, kind: "head", rowId: "", value: end, conflict: false });
      }
      // Frontier rows already carry outgoing sync ids, so commit as-is and map incoming on apply.
      engine.commit(task, mutations, undefined, () => applyTo(task, task.threadId, changes, false));
    }
    const afterSeq = engine.seen(task.threadId)[writer] ?? 0;
    schedule(task.threadId);
    if (task.eligible && afterSeq > beforeSeq) {
      notifyLocalCommit({ botSyncId: task.botSyncId, threadId: task.threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq });
    }
    return true;
  }

  async function resumeMerge(task: StoredTask): Promise<boolean> {
    const saved = messageDatabase().prepare("SELECT plan, done FROM sync_v2_merge_plans WHERE thread = ?").get(task.threadId);
    if (!saved) return false;
    await writeMerge(task, JSON.parse(String(saved.plan)), Number(saved.done));
    return closed || host.running(task.threadId);
  }

  /** `asked` is the end the merge was read for and when: lines written since go on below the joined ones. */
  async function applyConcurrentMerge(task: StoredTask, merge: SyncMerge, asked = { leaf: storedLeaf(messageDatabase(), task.threadId), at: Date.now() }): Promise<void> {
    holdOwed(task);
    const plan: MergePlan = {
      batch: randomUUID(), at: asked.at, beforeSeq: engine.seen(task.threadId)[writer] ?? 0,
      oldLeaf: asked.leaf, tip: merge.tip,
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
        if (!room(task) && current.role === "user" && current.sendId && current.sentAfterId === entry.oldParent) message.sentAfterId = entry.parentId;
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
      const leaf = storedLeaf(messageDatabase(), threadId);
      if (final && leaf === oldLeaf) {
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
        if (final && leaf !== oldLeaf && leaf && !pathHolds(db, threadId, leaf, new Set([tip]))) hide(threadId, tip);
      });
      if (final && leaf !== oldLeaf) {
        // a turn began between two pages: its lines go on below the joined ones
        const later = goesOn(threadId, oldLeaf, at, tip);
        if (later.length) place(task, later, aboveNotices(threadId, leaf) ?? undefined);
      }
      if (final) break;
    }
    release(threadId);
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

  async function resolveHeads(task: StoredTask, transport: PathReader, changed: boolean, own: string | null | undefined, withHidden = true, ready?: () => void): Promise<void> {
    if (deferredHeads.delete(task.threadId)) changed = true;
    if (changed && task.deleted) repeatDeletion(task);
    for (;;) {
      if (host.running(task.threadId) || task.deleted || blocksJoin(task) || engine.changes(task, task.cursor, 1).length) return;
      if (withHidden && await dropShown(task, transport)) continue;
      const unchecked = newConflict(task, messageDatabase());
      if (unchecked && !await resolveReparentConflicts(task, unchecked)) continue;
      const heads = engine.variants(task, "head").filter((item) => !item.version.legacy);
      if (!heads.length) return;
      let resolve = heads.length > 1;
      if (resolve && heads.every((item) => item.version.value === heads[0].version.value)) {
        // Equal heads still look like a fork to older builds; one elected writer folds them so the others never race it.
        const resolvers = heads.filter((item) => engine.automatic(task, item));
        resolve = (resolvers.length ? resolvers : heads).map((item) => item.writerId).sort()[0] === writer;
      }
      const { threadId } = task;
      const waits = heldEnds.get(threadId);
      const open = undecided(threadId, withHidden ? undefined : waits?.keys() ?? []).filter((end) => host.store.row(threadId, end));
      if (!resolve && !changed && !open.length && !waits?.size) return;
      const shown = shownEnd(threadId);
      if (showsOwn(task, shown)) return;
      const value = z.string().nullable().parse(heads[0].version.value);
      if (value) {
        const distinct = new Set<string>();
        // An older peer can publish a fork and its automatic resolution in the same pull.
        const repeated = changed && heads.some((item) => engine.automatic(task, item));
        if (repeated && engine.needsHeadLook(task)) {
          // A send that started this look can use the same agreed end as one arriving during it.
          if (heads.length === 1 && shown === value && (!own || own === value) && !open.length && !waits?.size && !editOwesLook(threadId)) {
            // A queued send still has to pull the folder. Let it start this look after that pull.
            if (!ready && sends.has(threadId)) {
              deferredHeads.add(threadId);
              return;
            }
            looking.add(threadId);
            ready?.();
          }
          await lookHeads(task).finally(() => looking.delete(threadId));
          continue;
        }
        const choices = repeated ? engine.choiceHeads(task, heads) : [];
        for (const item of [...heads, ...choices]) {
          const head = z.string().nullable().parse(item.version.value);
          if (head && head !== value) distinct.add(head);
        }
        for (const end of [own, waits?.size ? shown : null, ...open]) if (end && end !== value) distinct.add(end);
        const otherHeads = [...distinct].filter((head) => !withMessageTransaction((db) => pathHolds(db, task.threadId, value, new Set([head]))));
        if (otherHeads.length) {
          const stamp = chatStamp(task.threadId);
          const merged = await transport.merge(task, value, otherHeads, own ?? null);
          if (host.running(task.threadId) || chatStamp(task.threadId) !== stamp) continue;
          if (merged) {
            await applyConcurrentMerge(task, merged);
            if (storedLeaf(messageDatabase(), threadId) === merged.tip) answered(threadId, merged.ends);
            return;
          }
          answered(threadId, otherHeads);
          settledEnds.delete(threadId);
        }
      }
      // a line went on below the old end while this one was held: it belongs below the end that would have shown
      const held = value === shown ? [...waits ?? []].flatMap(([tip, { shown: from, at }]) => {
        const later = tip !== value && answeredEnds.get(threadId)?.has(tip) ? goesOn(threadId, from, at, tip) : [];
        return later.length ? [{ tip, later }] : [];
      }).at(-1) : undefined;
      const main = held?.tip ?? value;
      let split: SyncSplit | undefined;
      if (own && main && own !== main && !withMessageTransaction((db) => pathHolds(db, task.threadId, main, new Set([own])))) {
        const stamp = chatStamp(task.threadId);
        split = await transport.split(task, main, own);
        // the chat moved or a turn began while the worker read
        if (host.running(task.threadId) || chatStamp(task.threadId) !== stamp) continue;
      }
      const reason = split && (split.reason ?? (split.end || soonAfterWake(split.first.at, JOIN_WINDOW_MS) ? split.lateReason : "outside wake window"));
      if (split && !reason) {
        joinStale(task, split);
        return release(threadId);
      }
      const end = split?.end ?? main;
      if (held) place(task, held.later, value ?? undefined);
      else if (resolve || split?.end) {
        // One head that has seen every head lets older builds, which pick by writer id, converge too.
        const beforeSeq = engine.seen(task.threadId)[writer] ?? 0;
        engine.commit(task, [{ kind: "head", value: end }], undefined, () => {
          applyChanges(task, incoming(task, [{ cursor: 0, kind: "head", rowId: "", value: end, conflict: false }]));
        });
        const afterSeq = engine.seen(task.threadId)[writer] ?? 0;
        schedule(task.threadId);
        if (task.eligible && afterSeq > beforeSeq) {
          notifyLocalCommit({ botSyncId: task.botSyncId, threadId: task.threadId, writerId: writer, firstSeq: beforeSeq + 1, lastSeq: afterSeq });
        }
      }
      else if (waits?.size && shown !== value) applyChanges(task, incoming(task, [{ cursor: 0, kind: "head", rowId: "", value, conflict: false }]));
      release(threadId);
      if (!split || end !== main) return;
      keptSplits.set(threadId, `kept split, ${reason}`);
      settledEnds.delete(threadId);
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

  function showCatchingUp(threadId: string): void {
    if (deferredLive.get(threadId) === "showing") return;
    if (deferredLive.has(threadId)) deferredLive.set(threadId, "showing");
    host.catchingUp?.(threadId);
  }

  async function adopt(
    task: StoredTask,
    transport: PathReader,
    canContinue: () => boolean = () => host.enabled() && host.folder() === workerFolder && !host.running(task.threadId),
    counts?: LiveIngestResult,
    emptyBefore = false,
  ): Promise<LiveThreadProgress | undefined> {
    let needed: LiveThreadProgress | undefined;
    // an immediate set while a worker's reply is handled runs before waiting requests; from here on they get in between pages
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (engine.needsHeadLook(task) && engine.mayFork(task) && canContinue()) await lookHeads(task);
    const piled = (!emptyBefore || !counts || counts.staged > 128) && canContinue() && engine.piled(task, task.cursor);
    if (piled || deferredLive.has(task.threadId) && canContinue()) showCatchingUp(task.threadId);
    let settled: Promise<SettledQuestions> | undefined;
    const questions = () => settled ??= transport.settledQuestions(task, task.cursor);
    const pages = async (moveLog?: () => Promise<void>) => {
      for (let page = 1; canContinue(); page++) {
        if (!await land(task, transport, questions)) {
          const drained = engine.applyPending(task);
          if (counts) {
            counts.applied += drained.applied;
            counts.conflicts += drained.conflicts;
            counts.quarantined += drained.quarantined;
            counts.rejected += drained.rejected;
          }
          if (drained.needed) {
            needed = { threadId: task.threadId, botSyncId: task.botSyncId, seen: drained.needed };
            hideDeleted(task);
          } else if (!drained.applied) caughtUp.add(task.threadId);
          if (!drained.applied) break;
        }
        // about 100 MB of log
        if (page % 16 === 0) await moveLog?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    await (piled ? withLogKept(pages) : pages());
    return needed;
  }

  // Only ask the worker when a live batch needs a history read.
  const liveReader: PathReader = {
    async settledQuestions(scope, after) {
      return (await client() ?? historyReader()).settledQuestions(scope, after);
    },
    async onPath(threadId, ids) {
      return (await client() ?? historyReader()).onPath(threadId, ids);
    },
    async offPath(threadId, leaf, ids) {
      return (await client() ?? historyReader()).offPath(threadId, leaf, ids);
    },
    async split(scope, main, own) {
      return (await client() ?? historyReader()).split(scope, main, own);
    },
    async unseen(scope, leaf, ends, checked) {
      return (await client() ?? historyReader()).unseen(scope, leaf, ends, checked);
    },
    async merge(scope, main, others, own) {
      return (await client() ?? historyReader()).merge(scope, main, others, own);
    },
  };

  function waitsHere({ threadId, cursor }: StoredTask): boolean {
    return Boolean(messageDatabase().prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM sync_v2_packets WHERE thread = ?1 AND applied = 0)
      OR EXISTS (SELECT 1 FROM sync_v2_changes WHERE thread = ?1 AND cursor > ?2) OR EXISTS (SELECT 1 FROM sync_v2_merge_plans WHERE thread = ?1)`).get(threadId, cursor));
  }

  async function saveBeside(task: StoredTask): Promise<void> {
    const { threadId } = task;
    if (room(task) || task.deleted || !host.target(threadId)) return;
    if (!deferredLive.has(threadId) && !waitsHere(task)) return;
    deferredLive.set(threadId, "waiting");
    while (!closed && host.enabled() && host.running(threadId) && currentTarget(task)
      && engine.readBeside(task, rows => host.store.saveBeside(threadId, rows))) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  async function projectLive(task: StoredTask, counts?: LiveIngestResult, emptyBefore = false, gap = false): Promise<boolean> {
    if (closed || !host.enabled() || !task.eligible || !currentTarget(task, true)) return false;
    if (host.running(task.threadId)) {
      deferredLive.set(task.threadId, "waiting");
      await saveBeside(task);
      return true;
    }
    const show = deferredLive.has(task.threadId) || (counts?.joined && counts.joined.length > 1) || (!emptyBefore && engine.piled(task, task.cursor))
      ? host.store.beginHistory(task.threadId) : undefined;
    return showLive(task, counts, emptyBefore, gap).finally(show);
  }

  async function showLive(task: StoredTask, counts: LiveIngestResult | undefined, emptyBefore: boolean, gap: boolean): Promise<boolean> {
    const cursor = task.cursor;
    const before = lastMessageAt(task.threadId);
    const own = ownHead(task.threadId);
    if (await resumeMerge(task)) {
      deferredLive.set(task.threadId, "waiting");
      return true;
    }
    const needed = await adopt(task, liveReader, () => !closed && host.enabled() && !host.running(task.threadId), counts, emptyBefore);
    if (host.running(task.threadId)) {
      deferredLive.set(task.threadId, "waiting");
      return true;
    }
    await resolveHeads(task, liveReader, task.cursor !== cursor, own, !gap);
    if (!gap) await checkUnseen(task, liveReader);
    if (host.running(task.threadId)) {
      deferredLive.set(task.threadId, "waiting");
      return true;
    }
    deferredLive.delete(task.threadId);
    host.landed?.(task.threadId, needed);
    if (host.target(task.threadId)) imported(task, cursor, before);
    return false;
  }

  /** What waits here for a chat right before its next turn, and the look when it is due. Never the join of the hidden ends, which can take minutes. */
  async function letIn(threadId: string): Promise<void> {
    const target = host.target(threadId);
    const task = target && !room(target) ? stored(threadId) : undefined;
    if (closed || !host.enabled() || !task?.eligible || task.deleted) return;
    hidden(threadId);
    if (!lookDue(task) && !waitsHere(task)) return;
    if (await projectLive(task, undefined, false, true)) return;
    // the worker reads for one chat at a time: behind another one the look stays due
    const transport = (jobs || sends.size || looking.size) && !editOwesLook(threadId) ? null : await client();
    if (transport) await searchLeft(task, transport);
  }

  function emptyLiveResult(rejected = 0): LiveIngestResult {
    return { applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected, staged: 0, duplicates: 0, deferred: false };
  }

  /** Where live packets of a chat go here, or null when this PC takes none of it. */
  function liveTarget({ botSyncId, threadId }: Pick<LivePacketBatch, "botSyncId" | "threadId">): { target: Target; existing: StoredTask | undefined } | null {
    if (closed || !host.enabled() || isRoomScope(botSyncId)) return null;
    const knownTarget = host.target(threadId);
    if (knownTarget && knownTarget.botSyncId !== botSyncId) return null;
    const target = knownTarget ?? host.bots().find((bot) => bot.botSyncId === botSyncId) ?? null;
    if (!target || isRoomScope(target.botSyncId)) return null;
    const existing = stored(threadId);
    return (existing ? existing.eligible && existing.botSyncId === target.botSyncId : fresh(threadId)) ? { target, existing } : null;
  }

  /** The first run of a peer's packets after `after`, up to `through`, that this PC lacks and takes. */
  function missingPackets(scope: Omit<LivePacketBatch, "packets">, after: number, through: number, skip = 0): LivePacketGap | null {
    const live = liveTarget(scope);
    const gap = live && engine.missingPackets(scope.threadId, scope.writerId, after, through, skip);
    if (skip) return gap;
    if (live && !gap && unlisted(live.existing)) void serial(() => queueChat(scope.threadId, () => adoptStaged(scope))).catch(() => {});
    return gap;
  }

  function unlisted(task?: StoredTask): boolean {
    return !task || (!task.cursor && !task.deleted && !taskOf(task, task.threadId));
  }

  async function adoptStaged(scope: Pick<LivePacketBatch, "botSyncId" | "threadId">): Promise<void> {
    const live = liveTarget(scope);
    const task = live && (live.existing ?? register(scope.threadId, live.target));
    if (task) await projectLive(task);
  }

  async function ingestLivePackets(input: LivePacketBatch): Promise<LiveIngestResult> {
    const live = liveTarget(input);
    if (!live) return emptyLiveResult(input.packets.length);
    const { target, existing } = live;
    const emptyBefore = caughtUp.delete(input.threadId);
    const ingested = engine.ingestLivePackets({ botSyncId: target.botSyncId, threadId: input.threadId }, input.writerId, input.packets);
    // An answer that is on screen already is no news, also when its last piece comes again.
    const joined = ingested.joined?.filter(({ rowId }) => !host.store.row(input.threadId, rowId));
    const result: LiveIngestResult = { ...ingested, joined, deferred: false };
    if (result.rejected > 0 && result.staged === 0) return result;
    if (!existing && result.staged === 0) return result;
    const task = existing ?? register(input.threadId, target);
    if (!task?.eligible) return result;
    if (host.running(input.threadId)) {
      if (result.staged > 0) {
        deferredLive.set(input.threadId, "waiting");
        await saveBeside(task);
      }
      result.deferred = result.staged > 0;
      return result;
    }
    const leaf = withMessageTransaction((db) => storedLeaf(db, input.threadId));
    result.deferred = await projectLive(task, result, emptyBefore);
    result.grown = withMessageTransaction((db) => {
      const now = storedLeaf(db, input.threadId);
      return now === leaf || Boolean(leaf && pathHolds(db, input.threadId, now, new Set([leaf])));
    });
    return result;
  }

  function localPackets(threadId: string, afterSeq = 0, limit = 128, maxBytes?: number): { botSyncId: string; threadId: string; writerId: string; packets: RawSyncPacket[] } | null {
    const task = stored(threadId);
    if (!task?.eligible || isRoomScope(task.botSyncId)) return null;
    return { botSyncId: task.botSyncId, threadId, writerId: writer, packets: engine.localPackets(threadId, afterSeq, limit, maxBytes) };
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
    caughtUp.delete(task.threadId);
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
        await checkUnseen(task, transport);
      }
      if (progress.error) {
        if (progress.phase === "legacy" && !defer) { defer = true; continue; }
        return;
      }
      defer = false;
      if (progress.phase === "done") {
        await checkUnseen(task, transport);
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
      setImmediate(async () => {
        const syncs = () => !closed && host.enabled() && host.folder() === folder && stored(threadId)?.deleted === 0 && Boolean(host.target(threadId));
        try {
          await republishPictures(folder, host.dataDir, threadId, picturePages, syncs);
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
    const downloads: Promise<void>[] = [];
    let failure: unknown;
    const pullOne = async (threadId: string, target: Target) => {
      const read = () => queueChat(threadId, () => pull(threadId, target));
      try {
        const files = host.fetchChat?.(threadId, undefined, true);
        if (!files) return await read();
        const folder = host.folder();
        // The poll waits for the download, but local lines and other completed chats can go through.
        downloads.push(files.then(() => {
          if (!closed && host.folder() === folder) return serial(read);
        }).catch(error => { failure ??= error; }));
      } catch (error) {
        failure ??= error;
      }
    };
    await serial(() => pollFolder(pullOne));
    await Promise.all(downloads);
    if (!closed && firstLooks.length) {
      hiddenTable().prepare("INSERT OR IGNORE INTO sync_v2_hidden SELECT value, '' FROM json_each(?)").run(JSON.stringify(firstLooks));
      firstLooks.length = 0;
    }
    if (failure) throw failure;
  }

  async function pollFolder(pullOne: (threadId: string, target: Target) => Promise<void>): Promise<void> {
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
    for (const task of tasks) await queueChat(task.threadId, () => migrate(task, true));
    for (const task of tasks) await queueChat(task.threadId, () => migrate(task));
    const seen = new Set(tasks.map((task) => task.threadId));
    const pendingTasks = withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare(
      `SELECT s.* FROM sync_v2_store s WHERE s.eligible = 1 AND EXISTS (
        SELECT 1 FROM sync_v2_sources u WHERE u.thread = s.threadId AND u.done = 0)`).all()));
    for (const task of pendingTasks) if (!seen.has(task.threadId)) await queueChat(task.threadId, () => migrate(task));
    if (!withMessageTransaction((db) => db.prepare("SELECT ended FROM sync_v2_migration_log WHERE id = 1").get()!.ended)) {
      const status = migrationStatus();
      if (status.threads && status.threads === status.completed) {
        withMessageTransaction((db) => db.prepare("UPDATE sync_v2_migration_log SET ended = 1 WHERE id = 1").run());
        console.log(`chat sync v2: migration complete (${status.threads} threads, ${status.rows} local rows, ${status.published} versions)`);
      }
    }
    const openThread = host.openThread?.();
    const openTarget = openThread ? host.target(openThread) : null;
    if (openThread && openTarget) await pullOne(openThread, openTarget);
    for (const target of [...host.bots(), ...host.rooms?.scopes() ?? []]) {
      for (const threadId of await transport.threads(target.botSyncId)) {
        if (threadId !== openThread || !openTarget) await pullOne(threadId, target);
      }
    }
    const folder = workerFolder!;
    if (!host.enabled() || host.folder() !== folder) return;
    const queued = withMessageTransaction((db) => z.array(z.object({ thread: z.string() })).parse(
      db.prepare("SELECT DISTINCT thread FROM sync_v2_pictures").all()
    ));
    for (const { thread } of queued) schedule(thread);
    const syncs = () => !closed && host.enabled() && host.folder() === folder;
    setImmediate(async () => {
      if (!syncs()) return;
      try {
        const threadIds = withMessageTransaction((db) => z.array(z.object({ threadId: z.string() })).parse(
          db.prepare("SELECT threadId FROM sync_v2_store WHERE eligible = 1 AND deleted = 0").all()
        )).map(({ threadId }) => threadId).filter((threadId) => host.target(threadId));
        await publishUnsyncedPictures({
          folder, dataDir: host.dataDir, threadIds,
          messagesFor: picturePages,
          rowFor: (threadId, rowId) => host.store.row(threadId, rowId),
          sentFiles: sentFileIds,
          syncs: (threadId) => syncs() && stored(threadId)?.deleted === 0 && Boolean(host.target(threadId)),
        });
      } catch (error) {
        console.warn("picture sync: backfill failed", error);
      }
    }).unref();
  }

  return {
    writerId: writer,
    running: (threadId: string) => app.running(threadId),
    localPackets,
    missingPackets,
    /** Whether this chat is putting a held turn or several pages on screen. */
    piled(threadId: string): boolean {
      const task = stored(threadId);
      return Boolean(task?.eligible && host.enabled() && !host.running(threadId) && (deferredLive.has(threadId) || engine.piled(task, task.cursor)));
    },
    progress,
    ingestLivePackets: (input: LivePacketBatch) => inChat(input.threadId, () => ingestLivePackets(input)),
    schedule,
    migrationStatus,
    flush: flushNow,
    /** A settled turn publishes now instead of on the three-second timer. */
    settle(threadId: string): Promise<"running" | "written" | "skipped"> {
      clearTimeout(timers.get(threadId));
      timers.delete(threadId);
      if (deferredLive.has(threadId) && host.enabled() && !host.running(threadId)) showCatchingUp(threadId);
      return publish(threadId);
    },
    // during a turn nothing could go in, and a look can take seconds: a person's line waits for neither, only for the rest of another chat's look or of the one an edit here made due
    pull: requested,
    downloaded(threadId: string): Promise<void> | undefined {
      if (!host.target(threadId)) return;
      const waiting = waitingDownloads.get(threadId);
      const open = host.openThread?.() === threadId;
      if (waiting) {
        if (open) waiting.start();
        return waiting.done;
      }
      if (open) return inChat(threadId, () => pull(threadId));
      // Reserve the chat's place before a send can arrive. Either the download queue or that chat's next request starts it.
      let start!: () => void;
      const ready = new Promise<void>((resolve) => { start = resolve; });
      const done = inChat(threadId, async () => {
        await ready;
        waitingDownloads.delete(threadId);
        return pull(threadId);
      });
      waitingDownloads.set(threadId, { start, done });
      void serial(async () => {
        if (waitingDownloads.get(threadId)?.done !== done) return;
        start();
        await done.catch(() => {});
      }, "downloads");
      return done;
    },
    /** Settles when a turn nobody waits for can start: the lines that waited until now are in. */
    letIn(threadId: string): Promise<void> {
      const task = stored(threadId);
      if (task) holdOwed(task);
      return gaps.hold(threadId, app.running(threadId), async (work) => queuedChat === threadId && !editOwesLook(threadId) ? undefined : inChat(threadId, work), () => letIn(threadId));
    },
    startNow: (threadId: string) => gaps.end(threadId),
    poll,
    /** Sends every sealed segment and fresh picture again; files the folder already holds are kept. */
    republish(): void {
      republishChats();
    },
    republishing: () => republishing > 0,
    /** Rebuilds a returning bot's chats from this PC's own sync records. */
    async rebuild(botId: string): Promise<void> {
      const tasks = withMessageTransaction((db) => z.array(storedTaskSchema).parse(db.prepare("SELECT * FROM sync_v2_store WHERE botId = ?").all(botId)))
        .filter((task) => !isRoomScope(task.botSyncId));
      for (const task of tasks) if (!task.deleted) await inChat(task.threadId, () => restore(task));
      if (tasks.length) host.store.applySyncImport(() => host.imported(botId, true));
    },
    /** A synced room thread whose delete has not arrived. */
    holds(threadId: string): boolean {
      const task = stored(threadId);
      return Boolean(task && !task.deleted && isRoomScope(task.botSyncId));
    },
    messageWriter(threadId: string): (messageId: string) => string | null {
      const task = stored(threadId);
      return (messageId) => task ? engine.rowOrigin(task, messageId) : null;
    },
    /** A failed turn leaves the note for the next prompt. */
    notes(threadId: string, path: readonly Message[] = host.store.activePath(threadId)): string[] {
      const db = messageDatabase();
      const row = db.prepare("SELECT missed, tip FROM sync_v2_joins WHERE thread = ?").get(threadId);
      if (!row) return [];
      const at = path.findIndex((message) => message.id === row.tip);
      if (at < 0 || path.slice(at + 1).some((message) => message.role === "bot" && message.kind === "text" && !isVoiceLine(message))) {
        db.prepare("DELETE FROM sync_v2_joins WHERE thread = ?").run(threadId);
        return [];
      }
      const missed = Number(row.missed);
      return missed ? [`[Chat sync] ${missed} message${missed === 1 ? "" : "s"} from the other PC arrived before your last reply.`] : [];
    },
    start(): void {
      const moved = followBotIds();
      const painted = Promise.resolve(host.painted?.());
      void painted.then(poll).catch(() => {});
      if (!pollTimer) {
        const tick = wakeClock(THREAD_SYNC_POLL_MS);
        pollTimer = setInterval(() => {
          tick();
          void painted.then(poll).catch(() => {});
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
      await Promise.all(Object.values(queues));
      await Promise.all(lanes.values());
      await history?.close();
      await worker?.close();
      onlySyncBeside(false);
      ownership.close();
    },
  };
}
