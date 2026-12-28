import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { parsePaneNote } from "../shared/pane-note.ts";
import { isConflictNotice } from "../shared/sync-notice.ts";
import { writeFileAtomic } from "./atomic.ts";
import { dropPendingThreadPictures, hasThreadPictures, publishThreadPictures } from "./picture-sync.ts";
import type { Message } from "./store.ts";
import { newestLaunch } from "./worker-permissions.ts";
import { withoutOtherPc } from "./usage-pc.ts";

export const THREAD_SYNC_FORMAT = "orbit.thread-sync" as const;
const THREAD_SYNC_VERSION = 1 as const;
const THREAD_SYNC_DIR = "threads";
const LEDGER_FILE = "thread-sync.json";
const ROWS_DIR = "thread-sync-rows";

const ID = z.string().trim().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
// `<revision>:<writerDeviceId>` of the copy that last set a row
const STAMP = /^[1-9]\d*:[A-Za-z0-9][A-Za-z0-9._-]*$/;
// No dots, so `<threadId>.conflict-...json` can never parse as a thread file.
const THREAD_ID = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const THREAD_FILE = /^([A-Za-z0-9_-]{1,96})\.json$/;
const TOMBSTONE_FILE = /^([A-Za-z0-9_-]{1,96})\.deleted\.json$/;

const messageSchema = z.object({
  id: z.string().min(1).max(200),
  role: z.enum(["bot", "user"]),
  kind: z.string().min(1).max(40),
  at: z.number(),
}).passthrough();

export const fileSchema = z.object({
  format: z.literal(THREAD_SYNC_FORMAT),
  version: z.literal(THREAD_SYNC_VERSION),
  revision: z.number().int().positive(),
  writerDeviceId: ID,
  updatedAt: z.number().int().positive(),
  task: z.object({
    threadId: THREAD_ID,
    title: z.string().max(200),
    createdAt: z.number().int().nonnegative(),
  }).strict(),
  activeLeafId: z.string().max(200).nullable(),
  messages: z.array(messageSchema),
  seen: z.record(z.string(), z.number().int().positive()).optional(),
  stamps: z.record(z.string(), z.string().regex(STAMP)).optional(),
}).strict();

const pendingPicturesSchema = z.object({ folder: z.string(), botSyncId: ID });
const ledgerEntrySchema = z.object({
  picturesPending: pendingPicturesSchema.optional(),
  syncedRevision: z.number().int().nonnegative(),
  syncedWriter: ID.optional(),
  dirty: z.boolean(),
}).strict();

// the copy this PC holds: the highest revision it carries from each writer, and the revision that last set each row
const rowsSchema = z.object({
  seen: z.record(z.string(), z.number().int().positive()),
  stamps: z.record(z.string(), z.string().regex(STAMP)),
  // Device that holds each row's files. A reaction restamps the editor, not this.
  origins: z.record(z.string(), ID).optional(),
}).strict();

type SyncedRows = z.infer<typeof rowsSchema>;

// the base copy the deleting PC last synced; tombstones from before this field read as base 0
const tombstoneSchema = z.object({
  syncedRevision: z.number().int().nonnegative().optional(),
  syncedWriter: ID.optional(),
});

export interface SyncedThreadFile {
  format: typeof THREAD_SYNC_FORMAT;
  version: typeof THREAD_SYNC_VERSION;
  revision: number;
  writerDeviceId: string;
  updatedAt: number;
  task: { threadId: string; title: string; createdAt: number };
  activeLeafId: string | null;
  messages: Message[];
  /** Highest revision of each writer this copy carries; absent on files from before row stamps. */
  seen?: Record<string, number>;
  /** `revision:writer` of the copy that last set each row. */
  stamps?: Record<string, string>;
}

interface ThreadSyncEntry {
  syncedRevision: number;
  /** Writer of the copy this PC last wrote or imported; equal revisions from another writer diverged. */
  syncedWriter?: string;
  dirty: boolean;
  picturesPending?: z.infer<typeof pendingPicturesSchema>;
}

export type ThreadSyncLedger = Record<string, ThreadSyncEntry>;

export interface LocalThread {
  title: string;
  createdAt: number;
  messages: Message[];
  activeLeafId: string | null;
}

export interface ThreadSyncHost {
  folder: string;
  /** Local data dir; row stamps live beside the ledger. */
  dataDir: string;
  deviceId: string;
  ledger: ThreadSyncLedger;
  saveLedger(): void;
  local(threadId: string): LocalThread | null;
  running(threadId: string): boolean;
  adopt(botId: string, file: SyncedThreadFile): void;
  remove(botId: string, threadId: string): void;
  now?(): number;
}

export type ThreadSyncResult = "written" | "imported" | "current" | "conflict" | "running" | "skipped" | "deleted";

export function loadThreadSyncLedger(dataDir: string): ThreadSyncLedger {
  const ledger: ThreadSyncLedger = {};
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dataDir, LEDGER_FILE), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ledger;
    for (const [threadId, value] of Object.entries(raw)) {
      const entry = ledgerEntrySchema.safeParse(value);
      if (THREAD_ID.safeParse(threadId).success && entry.success) ledger[threadId] = entry.data;
    }
  } catch {}
  return ledger;
}

export function saveThreadSyncLedger(dataDir: string, ledger: ThreadSyncLedger): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(join(dataDir, LEDGER_FILE), `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
}

/** Only threads already synced need the flag; a never-synced thread counts as dirty once it has messages. */
export function markThreadDirty(ledger: ThreadSyncLedger, threadId: string): boolean {
  const entry = ledger[threadId];
  if (!entry || entry.dirty) return false;
  entry.dirty = true;
  return true;
}

/** A bot's main chat and any thread changed since its last upload; loading every transcript would pin them all in memory. */
export function threadsToUpload(mainThreadId: string, threadIds: readonly string[], ledger: ThreadSyncLedger): string[] {
  return threadIds.filter((threadId) => threadId === mainThreadId || ledger[threadId]?.dirty);
}

export function chatSyncBotId(
  settings: { syncChats: boolean; folder: string | null; botMap: Record<string, string> },
  botId: string,
): string | null {
  if (!settings.syncChats || !settings.folder) return null;
  return settings.botMap[botId] ?? null;
}

export function threadSyncDir(folder: string, botSyncId: string): string {
  return join(folder, THREAD_SYNC_DIR, ID.parse(botSyncId));
}

const readCache = new Map<string, { mtimeMs: number; size: number; file: SyncedThreadFile | null }>();
const unreadable = new Set<string>();

// a Drive placeholder or half-synced file fails every retry; one line per failure streak, none for a thread never uploaded
function warnUnreadable(path: string, code: string): void {
  if (code === "ENOENT") {
    unreadable.delete(path);
    return;
  }
  if (unreadable.has(path)) return;
  unreadable.add(path);
  console.warn(`chat sync: cannot read ${path} (${code})`);
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? (error instanceof SyntaxError ? "EPARSE" : String(error));
}

/** Cached by mtime and size unless `fresh`; callers must not mutate the result. */
export function readSyncedThread(path: string, fresh = false): SyncedThreadFile | null {
  try {
    const { mtimeMs, size } = statSync(path);
    const cached = readCache.get(path);
    if (!fresh && cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.file;
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    const file = parsed.success ? parsed.data as SyncedThreadFile : null;
    readCache.set(path, { mtimeMs, size, file });
    if (file) unreadable.delete(path);
    else warnUnreadable(path, "ESCHEMA");
    return file;
  } catch (error) {
    readCache.delete(path);
    warnUnreadable(path, errorCode(error));
    return null;
  }
}

/** Newer, or the same revision from a writer this PC never synced with. */
function isForeign(entry: ThreadSyncEntry | undefined, remote: SyncedThreadFile): boolean {
  const synced = entry?.syncedRevision ?? 0;
  if (remote.revision !== synced) return remote.revision > synced;
  return entry?.syncedWriter !== undefined && remote.writerDeviceId !== entry.syncedWriter;
}

/** A turn is live or starting on THIS thread; a bot busy elsewhere must not block its other threads. */
export function threadTurnRunning(
  threadId: string,
  turn: { live: boolean; startingThreadId: string | undefined; busy: boolean; activeThreadId: string | undefined },
): boolean {
  return turn.live || turn.startingThreadId === threadId || (turn.busy && turn.activeThreadId === threadId);
}

function isDirty(host: ThreadSyncHost, threadId: string, local: LocalThread | null): boolean {
  const entry = host.ledger[threadId];
  if (!local) return false;
  return entry ? entry.dirty : local.messages.length > 0;
}

// screen pixels are attachments in all but name; message JSON only
function persisted(message: Message): Message {
  message = withoutOtherPc(message);
  if (message.kind !== "screen" || !message.png) return message;
  const { png: _png, mime: _mime, ...rest } = message;
  return rest;
}

/** Key order differs between parsed files and in-memory messages. */
function canonical(message: Message): string {
  return JSON.stringify(message, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value);
}

export function isBotInitiated(row: Message): boolean {
  return row.role === "bot" || Boolean(row.from) || Boolean(row.comm) || Boolean(row.origin);
}

/** Conflict notices stay on the PC that showed them; rows under one hang off its parent instead. */
export function shared(local: LocalThread): { messages: Message[]; activeLeafId: string | null } {
  const notices = new Map(local.messages.filter(isConflictNotice).map((message) => [message.id, message.parentId ?? null]));
  const lift = (id: string | null | undefined) => {
    while (id && notices.has(id)) id = notices.get(id);
    return id;
  };
  return {
    messages: local.messages
      .filter((message) => !notices.has(message.id))
      .map((message) => persisted(notices.has(message.parentId ?? "") ? { ...message, parentId: lift(message.parentId) } : message)),
    activeLeafId: lift(local.activeLeafId) ?? null,
  };
}

/** Every local message is in the remote or a parked conflict copy; a higher revision alone does not prove ancestry.
 * A clean thread's row the remote holds under the same id was patched there (a card answered on another PC), so it counts. */
function preserved(dir: string, threadId: string, local: LocalThread, remote: SyncedThreadFile): boolean {
  const kept = new Set(remote.messages.map((message) => message.id));
  let missing = shared(local).messages.filter((message) => !kept.has(message.id)).map(canonical);
  for (const name of missing.length ? readdirSync(dir) : []) {
    if (!name.startsWith(`${threadId}.conflict-`)) continue;
    const parked = new Set(readSyncedThread(join(dir, name), true)?.messages.map(canonical));
    missing = missing.filter((key) => !parked.has(key));
    if (!missing.length) break;
  }
  return !missing.length;
}

const stamp = (revision: number, writer: string) => `${revision}:${writer}`;

/** Whether a copy with this `seen` carried the revision that set a row, and so could have patched it since. */
function sawStamp(seen: Record<string, number>, own: string): boolean {
  const at = own.indexOf(":");
  return (seen[own.slice(at + 1)] ?? 0) >= Number(own.slice(0, at));
}

function mergeSeen(...vectors: (Record<string, number> | undefined)[]): Record<string, number> {
  const seen: Record<string, number> = {};
  for (const vector of vectors) {
    for (const [writer, revision] of Object.entries(vector ?? {})) seen[writer] = Math.max(seen[writer] ?? 0, revision);
  }
  return seen;
}

const rowsPath = (host: { dataDir: string }, threadId: string) => join(host.dataDir, ROWS_DIR, `${threadId}.json`);

function readRows(host: { dataDir: string }, threadId: string): SyncedRows | null {
  try {
    return rowsSchema.parse(JSON.parse(readFileSync(rowsPath(host, threadId), "utf8")));
  } catch {
    return null;
  }
}

/** Device that holds this row's files. Older rows fall back to the last editor. */
export function messageWriter(dataDir: string, threadId: string): (messageId: string) => string | null {
  let rows: SyncedRows | null | undefined;
  return (messageId) => {
    if (rows === undefined) rows = THREAD_ID.safeParse(threadId).success ? readRows({ dataDir }, threadId) : null;
    return rowWriter(rows, messageId);
  };
}

function rowWriter(rows: SyncedRows | null, messageId: string) {
  const origin = rows?.origins?.[messageId];
  if (origin) return origin;
  const own = rows?.stamps[messageId];
  if (!own) return null;
  return own.slice(own.indexOf(":") + 1);
}

/** Older launches have no origin on the row. Read the legacy ledger at most once per page. */
export function workerRows<T>(threadId: string, project: (row: Message) => T, deviceId: string, dataDir: string, writer?: (id: string) => string | null, pcName?: (deviceId: string) => string | undefined) {
  const originFor = writer ?? messageWriter(dataDir, threadId);
  return (message: Message) => {
    if (message.kind !== "launch" && !(message.kind === "note" && message.workerSessionId)) return project(message);
    let origin = message.origin;
    if (!origin && THREAD_ID.safeParse(threadId).success) origin = originFor(message.id) ?? undefined;
    const shown = project(message);
    if (!origin) return shown;
    const remoteWorker = origin !== deviceId;
    // A page can start below the launch this PC's window needs to tell a waiting helper from one that ended.
    const launch = remoteWorker && message.kind === "note" && message.workerPermission !== "open" && !parsePaneNote(message.text ?? "").status && newestLaunch(threadId, message.workerSessionId!);
    const ran = { remoteWorker, workerPc: pcName?.(origin) };
    return { ...shown, ...ran, ...(launch && { workerLaunch: { ...project(launch), ...ran } }) };
  };
}

function writeRows(host: ThreadSyncHost, threadId: string, rows: SyncedRows): void {
  mkdirSync(join(host.dataDir, ROWS_DIR), { recursive: true });
  writeFileAtomic(rowsPath(host, threadId), `${JSON.stringify(rows)}\n`, { mode: 0o600 });
}

function contentStamp(message: Message): string {
  const { reactions: _reactions, ...rest } = message;
  return canonical(rest);
}

/** File owner stays with the PC that wrote the row. A reaction-only edit does not move it. */
function fileOrigins(
  host: ThreadSyncHost,
  file: SyncedThreadFile & SyncedRows,
  prev: SyncedThreadFile | null,
  rows: SyncedRows | null,
): Record<string, string> {
  const prior = rows?.origins ?? {};
  const fresh = stamp(file.revision, host.deviceId);
  const before = new Map(prev?.messages.map((message) => [message.id, message]));
  const origins: Record<string, string> = {};
  for (const message of file.messages) {
    const own = file.stamps[message.id];
    // toFile keeps a stamp only on an unchanged row, so only restamped rows need the content check.
    let kept = own === fresh ? undefined : own;
    const old = before.get(message.id);
    if (!kept && prev && old && contentStamp(old) === contentStamp(message)) {
      kept = prev.stamps?.[message.id] ?? stamp(prev.revision, prev.writerDeviceId);
    }
    origins[message.id] = kept ? prior[message.id] ?? kept.slice(kept.indexOf(":") + 1) : host.deviceId;
  }
  return origins;
}

function originsForImport(
  rows: SyncedRows | null,
  ours: ReadonlyMap<string, Message>,
  equal: ReadonlySet<string>,
  messages: readonly Message[],
  stamps: Record<string, string>,
): Record<string, string> {
  const prior = rows?.origins ?? {};
  const origins: Record<string, string> = {};
  for (const message of messages) {
    const value = stamps[message.id] ?? "";
    const writer = value.slice(value.indexOf(":") + 1);
    const previous = prior[message.id];
    const mine = ours.get(message.id);
    const same = previous !== undefined && mine !== undefined
      && (mine === message || equal.has(message.id) || contentStamp(mine) === contentStamp(message));
    origins[message.id] = same ? previous : writer;
  }
  return origins;
}

/** A row equal to its copy in `prev` keeps that stamp; every other row was set by this revision. */
function toFile(
  host: ThreadSyncHost,
  threadId: string,
  local: LocalThread,
  revision: number,
  prev: SyncedThreadFile | null = null,
  rows: SyncedRows | null = null,
): SyncedThreadFile & SyncedRows {
  const { messages, activeLeafId } = shared(local);
  const before = new Map(prev?.messages.map((message) => [message.id, canonical(message)]));
  const stamps = Object.fromEntries(messages.map((message) => [
    message.id,
    prev && before.get(message.id) === canonical(message)
      ? prev.stamps?.[message.id] ?? stamp(prev.revision, prev.writerDeviceId)
      : stamp(revision, host.deviceId),
  ]));
  return {
    format: THREAD_SYNC_FORMAT,
    version: THREAD_SYNC_VERSION,
    revision,
    writerDeviceId: host.deviceId,
    updatedAt: host.now?.() ?? Date.now(),
    task: { threadId, title: local.title, createdAt: local.createdAt },
    activeLeafId,
    messages,
    seen: { ...rows?.seen, [host.deviceId]: revision },
    stamps,
  };
}

function writeThreadFile(path: string, file: SyncedThreadFile): void {
  writeFileAtomic(path, `${JSON.stringify(file)}\n`, { mode: 0o600 });
}

function parkConflict(host: ThreadSyncHost, dir: string, threadId: string, file: SyncedThreadFile): void {
  const name = `${threadId}.conflict-${file.writerDeviceId.replace(/[^A-Za-z0-9_-]/g, "_")}-${host.now?.() ?? Date.now()}.json`;
  writeThreadFile(join(dir, name), file);
}

/** Parks the remote copy beside the thread file, then rebases on it so the next upload publishes ours. */
function keepConflict(host: ThreadSyncHost, dir: string, threadId: string, remote: SyncedThreadFile): ThreadSyncResult {
  parkConflict(host, dir, threadId, remote);
  const here = new Set(host.local(threadId)?.messages.map((message) => message.id));
  const lines = remote.messages.filter((message) => !isBotInitiated(message) && !here.has(message.id)).length;
  if (lines) console.log(`chat sync: ${threadId} does not show ${lines} typed there (old folder format, by ${remote.writerDeviceId.slice(0, 8)})`);
  host.ledger[threadId] = { syncedRevision: remote.revision, syncedWriter: remote.writerDeviceId, dirty: true };
  host.saveLedger();
  return "conflict";
}

const tombstonePath = (dir: string, threadId: string) => join(dir, `${threadId}.deleted.json`);

/** Deleting a synced thread leaves a tombstone so other PCs delete it too instead of re-importing it. */
export function deleteSyncedThread(host: ThreadSyncHost, botSyncId: string, threadId: string): void {
  if (!THREAD_ID.safeParse(threadId).success) return;
  const dir = threadSyncDir(host.folder, botSyncId);
  mkdirSync(dir, { recursive: true });
  const { syncedRevision = 0, syncedWriter } = host.ledger[threadId] ?? {};
  const tombstone = { format: THREAD_SYNC_FORMAT, threadId, deletedAt: host.now?.() ?? Date.now(), writerDeviceId: host.deviceId, syncedRevision, syncedWriter };
  writeFileAtomic(tombstonePath(dir, threadId), `${JSON.stringify(tombstone)}\n`, { mode: 0o600 });
  rmSync(join(dir, `${threadId}.json`), { force: true });
  rmSync(rowsPath(host, threadId), { force: true });
  delete host.ledger[threadId];
  host.saveLedger();
  try {
    dropPendingThreadPictures(host.dataDir, threadId);
  } catch (error) {
    console.warn("picture sync: delete cleanup failed", error);
  }
}

/** Deletes the local copy of a tombstoned thread once no turn runs on it; work the deleting PC never saw is parked as a conflict file first. */
function applyTombstone(host: ThreadSyncHost, botId: string, botSyncId: string, threadId: string): ThreadSyncResult {
  if (!THREAD_ID.safeParse(threadId).success) return "skipped";
  const local = host.local(threadId);
  if (!local) return "current";
  if (host.running(threadId)) return "running";
  const dir = threadSyncDir(host.folder, botSyncId);
  let base: z.infer<typeof tombstoneSchema>;
  try {
    base = tombstoneSchema.parse(JSON.parse(readFileSync(tombstonePath(dir, threadId), "utf8")));
  } catch (error) {
    warnUnreadable(tombstonePath(dir, threadId), errorCode(error));
    return "skipped";
  }
  const entry = host.ledger[threadId];
  const baseRevision = base.syncedRevision ?? 0;
  const unseen = entry !== undefined && (entry.syncedRevision > baseRevision
    || (entry.syncedRevision === baseRevision && base.syncedWriter !== undefined && entry.syncedWriter !== base.syncedWriter));
  if (local.messages.length && (unseen || isDirty(host, threadId, local))) {
    parkConflict(host, dir, threadId, toFile(host, threadId, local, (entry?.syncedRevision ?? 0) + 1));
  }
  host.remove(botId, threadId);
  rmSync(rowsPath(host, threadId), { force: true });
  delete host.ledger[threadId];
  host.saveLedger();
  try {
    dropPendingThreadPictures(host.dataDir, threadId);
  } catch (error) {
    console.warn("picture sync: delete cleanup failed", error);
  }
  return "deleted";
}

export function uploadThread(host: ThreadSyncHost, botSyncId: string, threadId: string): ThreadSyncResult {
  if (!THREAD_ID.safeParse(threadId).success) return "skipped";
  if (existsSync(tombstonePath(threadSyncDir(host.folder, botSyncId), threadId))) return "skipped";
  if (host.running(threadId)) return "running";
  const local = host.local(threadId);
  if (!local || local.messages.length === 0) return "skipped";
  if (!isDirty(host, threadId, local)) return "current";
  const dir = threadSyncDir(host.folder, botSyncId);
  const path = join(dir, `${threadId}.json`);
  const exists = existsSync(path);
  const remote = exists ? readSyncedThread(path, true) : null;
  // a half-synced Drive file reads as garbage; retry later rather than clobber it
  if (exists && !remote) return "skipped";
  if (remote && isForeign(host.ledger[threadId], remote)) return keepConflict(host, dir, threadId, remote);
  const revision = Math.max(host.ledger[threadId]?.syncedRevision ?? 0, remote?.revision ?? 0) + 1;
  mkdirSync(dir, { recursive: true });
  const priorRows = readRows(host, threadId);
  const file = toFile(host, threadId, local, revision, remote, priorRows);
  writeThreadFile(path, file);
  writeRows(host, threadId, { seen: file.seen, stamps: file.stamps, origins: fileOrigins(host, file, remote, priorRows) });
  const picturesPending = file.messages.some(hasThreadPictures) ? { folder: host.folder, botSyncId } : undefined;
  host.ledger[threadId] = { syncedRevision: revision, syncedWriter: host.deviceId, dirty: false, ...(picturesPending && { picturesPending }) };
  host.saveLedger();
  if (picturesPending) setImmediate(() => publishPendingPictures(host, threadId, picturesPending)).unref();
  return "written";
}

function publishPendingPictures(host: ThreadSyncHost, threadId: string, pending: NonNullable<ThreadSyncEntry["picturesPending"]>): void {
  const entry = host.ledger[threadId];
  if (entry?.picturesPending !== pending || pending.folder !== host.folder || host.running(threadId)) return;
  try {
    const current = host.local(threadId);
    if (!current || existsSync(tombstonePath(threadSyncDir(host.folder, pending.botSyncId), threadId))) return;
    if (publishThreadPictures({ folder: host.folder, dataDir: host.dataDir, threadId, messages: shared(current).messages, now: host.now?.() ?? Date.now() })) {
      delete entry.picturesPending;
      host.saveLedger();
    }
  } catch (error) {
    console.warn("picture sync: publish failed", error);
  }
}

export function pullThread(host: ThreadSyncHost, botId: string, botSyncId: string, threadId: string): ThreadSyncResult {
  if (!THREAD_ID.safeParse(threadId).success) return "skipped";
  const dir = threadSyncDir(host.folder, botSyncId);
  if (existsSync(tombstonePath(dir, threadId))) return "skipped";
  const path = join(dir, `${threadId}.json`);
  const cached = readSyncedThread(path);
  if (!cached || cached.task.threadId !== threadId) return "skipped";
  if (!isForeign(host.ledger[threadId], cached)) return "current";
  if (host.running(threadId)) return "running";
  // Drive can swap in another revision at the same size and mtime; act only on bytes read now
  const remote = readSyncedThread(path, true);
  if (!remote || remote.task.threadId !== threadId) return "skipped";
  const entry = host.ledger[threadId];
  if (!isForeign(entry, remote)) return "current";
  const local = host.local(threadId);
  // an equal revision here is a sibling of our own copy, so even a clean thread holds unsynced messages
  const diverged = remote.revision === entry?.syncedRevision;
  if (local && (diverged || isDirty(host, threadId, local) || !preserved(dir, threadId, local, remote))) {
    return keepConflict(host, dir, threadId, remote);
  }
  const rows = readRows(host, threadId);
  const stamps: Record<string, string> = {};
  let messages = remote.messages;
  let kept = false;
  let undated = false;
  const ours = new Map((local ? shared(local).messages : []).map((message) => [message.id, message]));
  const equal = new Set<string>();
  if (local) {
    messages = remote.messages.map((theirs) => {
      const mine = ours.get(theirs.id);
      if (!mine) return theirs;
      if (canonical(mine) === canonical(theirs)) {
        equal.add(theirs.id);
        return theirs;
      }
      const own = rows?.stamps[theirs.id];
      // only a writer that carried the revision setting our row can have patched it since; any other copy is stale or concurrent
      if (own === undefined || !remote.seen) undated = true;
      else if (!sawStamp(remote.seen, own)) {
        kept = true;
        stamps[theirs.id] = own;
        return mine;
      }
      return theirs;
    });
    if (kept) parkConflict(host, dir, threadId, remote);
    if (undated) parkConflict(host, dir, threadId, toFile(host, threadId, local, (entry?.syncedRevision ?? 0) + 1));
  }
  for (const message of messages) stamps[message.id] ??= remote.stamps?.[message.id] ?? stamp(remote.revision, remote.writerDeviceId);
  const origins = originsForImport(rows, ours, equal, messages, stamps);
  host.adopt(botId, structuredClone({ ...remote, messages }));
  writeRows(host, threadId, { seen: mergeSeen(rows?.seen, remote.seen, { [remote.writerDeviceId]: remote.revision }), stamps, origins });
  // kept rows are ours to publish; the ledger is clean only when the remote copy won every row
  host.ledger[threadId] = { syncedRevision: remote.revision, syncedWriter: remote.writerDeviceId, dirty: kept };
  host.saveLedger();
  return "imported";
}

export function pullBotThreads(host: ThreadSyncHost, botId: string, botSyncId: string): Record<string, ThreadSyncResult> {
  let names: string[];
  try {
    names = readdirSync(threadSyncDir(host.folder, botSyncId));
  } catch {
    return {};
  }
  const results: Record<string, ThreadSyncResult> = {};
  // `<id>.deleted.json` sorts before `<id>.json`, so a tombstone's result wins
  for (const name of names.sort()) {
    const deleted = TOMBSTONE_FILE.exec(name)?.[1];
    const threadId = deleted ?? THREAD_FILE.exec(name)?.[1];
    if (!threadId || results[threadId]) continue;
    results[threadId] = deleted ? applyTombstone(host, botId, botSyncId, threadId) : pullThread(host, botId, botSyncId, threadId);
  }
  return results;
}

export const THREAD_SYNC_POLL_MS = 30_000;

export interface ThreadSyncTargets {
  host: ThreadSyncHost;
  bots: { botId: string; botSyncId: string }[];
}

type FileStat = { mtimeMs: number; size: number };

/** Pulls files whose size or mtime moved since `seen`; a skipped or running file stays unrecorded so the next scan retries it. */
function scanBotThreads(
  host: ThreadSyncHost,
  botId: string,
  botSyncId: string,
  seen: Map<string, FileStat>,
  missing: Set<string>,
  full: boolean,
): void {
  let dir: string;
  let names: string[];
  try {
    dir = threadSyncDir(host.folder, botSyncId);
    names = readdirSync(dir);
  } catch (error) {
    if (full || !missing.has(botSyncId)) console.log(`chat sync: ${botSyncId} no thread dir (${errorCode(error)})`);
    missing.add(botSyncId);
    return;
  }
  missing.delete(botSyncId);
  const counts = { imported: 0, current: 0, conflict: 0, deleted: 0 };
  const skipped: string[] = [];
  for (const name of names.sort()) {
    const deleted = TOMBSTONE_FILE.exec(name)?.[1];
    const threadId = deleted ?? THREAD_FILE.exec(name)?.[1];
    if (!threadId) continue;
    const path = join(dir, name);
    let stat: FileStat;
    try {
      const { mtimeMs, size } = statSync(path);
      stat = { mtimeMs, size };
    } catch (error) {
      warnUnreadable(path, errorCode(error));
      skipped.push(name);
      continue;
    }
    const last = seen.get(path);
    if (last && last.mtimeMs === stat.mtimeMs && last.size === stat.size) continue;
    let result: ThreadSyncResult = "skipped";
    try {
      result = deleted ? applyTombstone(host, botId, botSyncId, threadId) : pullThread(host, botId, botSyncId, threadId);
    } catch (error) {
      console.warn("chat sync: pull failed", error);
    }
    if (result === "imported" || result === "current" || result === "conflict" || result === "deleted") {
      seen.set(path, stat);
      counts[result]++;
    } else {
      skipped.push(name);
    }
  }
  if (!full) return;
  const conflicts = counts.conflict ? ` conflict ${counts.conflict}` : "";
  const deletes = counts.deleted ? ` deleted ${counts.deleted}` : "";
  console.log(`chat sync: ${botSyncId} imported ${counts.imported} current ${counts.current}${conflicts}${deletes} skipped [${skipped.join(", ")}]`);
}

/** Rescans Drive while chat sync is on; `start` runs a full, logged scan first. */
export function createThreadSyncPoll(
  targets: () => ThreadSyncTargets | null | Promise<ThreadSyncTargets | null>,
  intervalMs = THREAD_SYNC_POLL_MS,
) {
  const seen = new Map<string, FileStat>();
  const missing = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const scanTarget = (target: ThreadSyncTargets | null, full: boolean) => {
    if (!target) return;
    for (const bot of target.bots) scanBotThreads(target.host, bot.botId, bot.botSyncId, seen, missing, full);
    const { host } = target;
    const botSyncIds = new Set(target.bots.map(({ botSyncId }) => botSyncId));
    for (const [threadId, entry] of Object.entries(host.ledger)) {
      if (entry.picturesPending && botSyncIds.has(entry.picturesPending.botSyncId)) {
        const pending = entry.picturesPending;
        setImmediate(() => publishPendingPictures(host, threadId, pending)).unref();
      }
    }
  };
  const scan = (full: boolean) => {
    const pending = targets();
    // profile import deletes a tombstoned bot before this scan lists targets
    if (pending instanceof Promise) {
      void pending.then((target) => scanTarget(target, full)).catch((error) => console.warn("chat sync: scan failed", error));
      return;
    }
    scanTarget(pending, full);
  };
  return {
    start(): void {
      seen.clear();
      scan(true);
      if (timer) return;
      timer = setInterval(() => scan(false), intervalMs);
      timer.unref?.();
    },
    stop(): void {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
