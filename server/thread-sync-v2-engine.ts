import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";

import { isAskUserCard, selectedAskStates } from "../shared/open-question.ts";
import { applySyncedRows, messageDatabase, withMessageTransaction } from "./message-db.ts";
import type { Message } from "./store.ts";
import { syncRoots, syncWriteRoot } from "./sync-roots.ts";
import { depthLead } from "./thread-sync-v2-depth.ts";
import { DRIVE_HEAD_COPY, THREAD_SYNC_V2_HEAD_BYTES } from "./thread-sync-v2.ts";
import { redactToolMessage } from "./tool-detail.ts";
import { withoutOtherPc } from "./usage-pc.ts";
import type { SealCrash, SettledQuestions, SyncApplyResult, SyncChange, SyncFlushResult, SyncFragment, SyncHead, SyncKind, SyncMutation, SyncOptions, SyncPacket, SyncRecovery, SyncScope, SyncSeen, SyncState, SyncVariant, SyncVersion } from "./thread-sync-v2.ts";

const idSchema = z.string().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const threadIdSchema = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const seenSchema = z.record(idSchema, integer);
const stampSchema = z.string().regex(/^[1-9]\d*:[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/).nullable();
const rowSchema = z.object({ id: z.string().min(1).max(200), at: z.number().finite(), role: z.enum(["user", "bot"]), kind: z.string().min(1).max(40) }).passthrough();
const recordedSchema = z.array(z.object({ ref: z.string(), label: z.string() }));
const metadataSchema = z.object({ title: z.string().max(200), createdAt: integer }).strict();
const deleteSchema = z.object({ deletedAt: integer }).strict();
const versionSchema = z.object({
  seq: integer.positive(), seen: seenSchema, kind: z.enum(["row", "metadata", "head", "delete"]),
  rowId: z.string().max(200), baseStamp: stampSchema, value: z.unknown(), origin: idSchema.optional(),
  legacy: z.object({ sourceHash: z.string().regex(/^[a-f0-9]{64}$/), stamp: z.string().optional(), source: z.enum(["main", "conflict"]).optional() }).strict().optional(),
}).strict();
const fragmentSchema = versionSchema.extend({
  kind: z.literal("fragment"),
  value: z.object({
    firstSeq: integer.positive(), index: integer, count: integer.positive(),
    hash: z.string().regex(/^[a-f0-9]{64}$/), data: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  }).strict(),
});
const packetSchema = z.union([versionSchema, fragmentSchema]);
const headSchema = z.object({
  v: z.literal(2), threadId: threadIdSchema, writerId: idSchema, generation: integer.positive(),
  sealedThrough: integer, firstSeq: integer.positive(), lastSeq: integer, seen: seenSchema,
  versions: z.array(packetSchema),
}).strict();

function validateVersion(version: SyncVersion): void {
  versionSchema.parse(version);
  if (version.kind === "row") {
    const row = rowSchema.parse(version.value);
    if (row.id !== version.rowId || !version.origin) throw new Error("Invalid row identity or file owner");
    if (row.recorded) recordedSchema.parse(row.recorded);
  } else {
    if (version.rowId !== "" || version.origin !== undefined) throw new Error("Invalid non-row identity");
    if (version.kind === "metadata") metadataSchema.parse(version.value);
    else if (version.kind === "head") z.string().max(200).nullable().parse(version.value);
    else deleteSchema.parse(version.value);
  }
  if (version.baseStamp) {
    const [seq, writer] = version.baseStamp.split(":");
    if ((version.seen[writer] ?? 0) < Number(seq)) throw new Error("Base stamp is outside version ancestry");
  }
}

function validatePacket(packet: SyncPacket, writer: string): void {
  if ((packet.seen[writer] ?? 0) >= packet.seq) throw new Error("Invalid version sequence");
  if (packet.kind === "fragment") {
    const part = packet.value;
    if (part.index >= part.count || packet.seq !== part.firstSeq + part.index || !part.data
      || (packet.seen[writer] ?? 0) >= part.firstSeq) throw new Error("Invalid fragment range");
    return;
  }
  validateVersion(packet);
}

export function decodeThreadHead(bytes: Buffer, scope: SyncScope, writer: string, headBytes = THREAD_SYNC_V2_HEAD_BYTES): SyncHead {
  if (bytes.length > headBytes) throw new Error("Oversized sync file");
  const head: SyncHead = headSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (head.threadId !== scope.threadId || head.writerId !== writer || head.firstSeq !== head.sealedThrough + 1
    || head.lastSeq !== head.firstSeq + head.versions.length - 1) throw new Error("Invalid sync range");
  for (const [index, version] of head.versions.entries()) {
    if (version.seq !== head.firstSeq + index) throw new Error("Invalid version sequence");
    validatePacket(version, writer);
  }
  return head;
}

function readHead(path: string, limit: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid sync head file size");
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) return bytes.subarray(0, offset);
      offset += count;
    }
    throw new Error("Sync head grew during read");
  } finally {
    closeSync(fd);
  }
}

export interface RawSyncPacket {
  seq: number;
  hash: string;
  bytes: string;
}

export interface LivePacketIngestResult extends SyncApplyResult {
  staged: number;
  duplicates: number;
}

export const syncOptionsSchema = z.object({ folder: z.string().min(1), dataDir: z.string().min(1), deviceId: idSchema, headBytes: integer.optional(), staged: z.boolean().optional() });

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof -- Canonical hashing accepts validated sync values with arbitrary future row fields. */
export function syncContentHash(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, canonical(child)]));
    return item;
  };
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */

const IDENTITY_TABLE = "CREATE TABLE IF NOT EXISTS sync_v2_identity (id INTEGER PRIMARY KEY CHECK (id = 1), device TEXT NOT NULL, writer TEXT NOT NULL)";
let ancestryMarks = 0;

/** The Drive mirror needs this writer id before any engine sees a folder. */
export function ensureSyncV2Identity(deviceId: string): void {
  withMessageTransaction((db) => {
    db.exec(IDENTITY_TABLE);
    db.prepare("INSERT OR IGNORE INTO sync_v2_identity VALUES (1, ?, ?)").run(idSchema.parse(deviceId), randomUUID());
  });
}

function notePulledHead(result: SyncApplyResult, path: string, head: SyncHead, bytes: Buffer, copy: { older?: true; refused?: true } = {}): void {
  (result.heads ??= []).push({
    path,
    hash: createHash("md5").update(bytes).digest("hex"), writer: head.writerId, lastSeq: head.lastSeq, seen: head.seen, ...copy,
  });
}

export function createSyncEngine(input: SyncOptions) {
  const options = syncOptionsSchema.parse(input);
  if (!options.dataDir || !options.folder || resolve(options.dataDir) === resolve(options.folder)) throw new Error("Separate local and sync directories are required");
  const headBytes = options.headBytes ?? THREAD_SYNC_V2_HEAD_BYTES;
  if (!Number.isSafeInteger(headBytes) || headBytes < 4096 || headBytes > THREAD_SYNC_V2_HEAD_BYTES) throw new Error("Invalid head size");
  mkdirSync(options.dataDir, { recursive: true });
  const database = messageDatabase();
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA synchronous = FULL");
  withMessageTransaction((db) => {
    db.exec(`
      ${IDENTITY_TABLE};
      CREATE TABLE IF NOT EXISTS sync_v2_threads (thread TEXT PRIMARY KEY, bot TEXT NOT NULL, next_seq INTEGER NOT NULL DEFAULT 1,
        cut INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0, head TEXT);
      CREATE TABLE IF NOT EXISTS sync_v2_packets (thread TEXT NOT NULL, writer TEXT NOT NULL, seq INTEGER NOT NULL,
        json TEXT NOT NULL, hash TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread, writer, seq));
      CREATE INDEX IF NOT EXISTS sync_v2_pending ON sync_v2_packets(thread, applied, writer, seq);
      CREATE TABLE IF NOT EXISTS sync_v2_progress (thread TEXT NOT NULL, writer TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(thread, writer));
      CREATE TABLE IF NOT EXISTS sync_v2_frontier (thread TEXT NOT NULL, kind TEXT NOT NULL, row_id TEXT NOT NULL,
        writer TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY(thread, kind, row_id, writer, seq));
      CREATE TABLE IF NOT EXISTS sync_v2_heads (thread TEXT NOT NULL, writer TEXT NOT NULL, generation INTEGER NOT NULL,
        cut INTEGER NOT NULL, last_seq INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(thread, writer));
      CREATE TABLE IF NOT EXISTS sync_v2_seals (thread TEXT NOT NULL, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
        json TEXT NOT NULL, journaled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread, first_seq));
      CREATE TABLE IF NOT EXISTS sync_v2_files (thread TEXT NOT NULL, writer TEXT NOT NULL, name TEXT NOT NULL,
        PRIMARY KEY(thread, writer, name));
      CREATE TABLE IF NOT EXISTS sync_v2_quarantine (thread TEXT NOT NULL, writer TEXT NOT NULL, hash TEXT NOT NULL,
        reason TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(thread, writer, hash));
      CREATE TABLE IF NOT EXISTS sync_v2_changes (cursor INTEGER PRIMARY KEY, thread TEXT NOT NULL, kind TEXT NOT NULL,
        row_id TEXT NOT NULL, json TEXT NOT NULL, conflict INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sync_v2_changes_thread ON sync_v2_changes(thread, cursor);
      CREATE TABLE IF NOT EXISTS sync_v2_content (thread TEXT NOT NULL, kind TEXT NOT NULL, row_id TEXT NOT NULL,
        hash TEXT NOT NULL, PRIMARY KEY(thread, kind, row_id, hash));
      CREATE TABLE IF NOT EXISTS sync_v2_selection (thread TEXT NOT NULL, kind TEXT NOT NULL, row_id TEXT NOT NULL,
        writer TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(thread, kind, row_id));
    `);
    db.prepare("INSERT OR IGNORE INTO sync_v2_identity VALUES (1, ?, ?)").run(options.deviceId, randomUUID());
  });
  database.exec("CREATE TEMP TABLE IF NOT EXISTS sync_v2_ancestry (thread TEXT PRIMARY KEY, mark INTEGER NOT NULL)");
  const statements = new Map<string, StatementSync>();
  const checkedHeads = new Map<string, number>();
  const storedSegments = new Map<string, string>();
  const disagreed = new Map<string, Map<string, { writer: string; generation: number }>>();
  // ids are JSON text, so a lone surrogate or a number from another build still names the row SQLite would find
  type Ancestry = { mark: number; seen: SyncSeen; parents: Map<string, string[]>; depths: Map<string, number> };
  const ancestries = new Map<string, Ancestry>();
  const sql = (text: string): StatementSync => {
    let statement = statements.get(text);
    if (!statement) {
      statement = database!.prepare(text);
      statements.set(text, statement);
    }
    return statement;
  };
  function get<S extends z.ZodType>(schema: S, query: string, ...params: SQLInputValue[]): z.infer<S> {
    return schema.parse(sql(query).get(...params));
  }

  function all<S extends z.ZodType>(schema: S, query: string, ...params: SQLInputValue[]): z.infer<S>[] {
    return z.array(schema).parse(sql(query).all(...params));
  }

  const countSchema = z.object({ n: integer });
  const jsonSchema = z.object({ json: z.string() });
  const writerSeqSchema = z.object({ writer: idSchema, seq: integer });
  const writerSchema = z.object({ writer: idSchema });
  const writerJsonSchema = jsonSchema.extend({ writer: idSchema });
  const seqJsonSchema = jsonSchema.extend({ seq: integer });
  const botSchema = z.object({ bot: idSchema }).optional();
  const hashSchema = z.object({ hash: z.string() }).optional();
  const nextSeqSchema = z.object({ next_seq: integer });
  const sealSchema = jsonSchema.extend({ first_seq: integer, last_seq: integer });
  const localHeadSchema = z.object({ cut: integer, generation: integer, head: z.string().nullable() });
  const peerHeadSchema = z.object({ generation: integer, cut: integer, last_seq: integer, hash: z.string() });
  const parentSchema = z.object({ parent: z.string().nullable() });
  const identity = get(z.object({ device: idSchema, writer: idSchema }), "SELECT device, writer FROM sync_v2_identity WHERE id = 1");
  if (identity.device !== options.deviceId) throw new Error("This local sync database belongs to another device");
  const writerId = identity.writer;
  const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const emptyResult = (): SyncApplyResult => ({ applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected: 0 });
  const totalChanges = () => get(countSchema, "SELECT total_changes() AS n").n;
  const stamp = (writer: string, seq: number) => `${seq}:${writer}`;
  const saw = (version: SyncVersion, writer: string, seq: number) => (version.seen[writer] ?? 0) >= seq;
  const contentHash = (version: SyncVersion | SyncMutation) => syncContentHash(version.kind === "head" && "legacy" in version && version.legacy?.source
    ? { head: version.value, source: version.legacy.source } : version.value);

  function scopeDir(scope: SyncScope): string {
    idSchema.parse(scope.botSyncId);
    threadIdSchema.parse(scope.threadId);
    const known = get(botSchema, "SELECT bot FROM sync_v2_threads WHERE thread = ?", scope.threadId)?.bot;
    if (known && known !== scope.botSyncId) throw new Error("Thread already belongs to another sync bot");
    if (!known) sql("INSERT OR IGNORE INTO sync_v2_threads(thread, bot) VALUES (?, ?)").run(scope.threadId, scope.botSyncId);
    return join(options.folder, "threads-v2", scope.botSyncId, scope.threadId);
  }

  function seen(thread: string): SyncSeen {
    const rows = all(writerSeqSchema, "SELECT writer, seq FROM sync_v2_progress WHERE thread = ?", thread);
    return Object.fromEntries(rows.map((row) => [row.writer, row.seq]));
  }

  function variants(scope: SyncScope, kind: SyncKind, rowId = ""): SyncVariant[] {
    const found = kept(scope, kind, rowId);
    return kind === "head" ? mainHeadFirst(scope, found) : found;
  }

  /** variants() with the heads unpicked: which head leads takes a walk down both lines. */
  function kept(scope: SyncScope, kind: SyncKind, rowId: string): SyncVariant[] {
    scopeDir(scope);
    const preferred = sql("SELECT writer, seq FROM sync_v2_selection WHERE thread = ? AND kind = ? AND row_id = ?").get(scope.threadId, kind, rowId);
    const rank = (item: SyncVariant) => !item.version.legacy ? 0 : preferred?.writer === item.writerId && preferred?.seq === item.version.seq ? 1 : 2;
    return all(writerJsonSchema, "SELECT writer, json FROM sync_v2_frontier WHERE thread = ? AND kind = ? AND row_id = ? ORDER BY writer DESC, seq DESC", scope.threadId, kind, rowId)
      .map((row): SyncVariant => ({ writerId: row.writer, version: previewVersion(JSON.parse(row.json)) }))
      .sort((a, b) => rank(a) - rank(b));
  }

  function mainHeadFirst(scope: SyncScope, heads: SyncVariant[]): SyncVariant[] {
    const native = heads.filter((item) => !item.version.legacy);
    if (new Set(native.map((item) => item.version.value)).size < 2) return heads;
    const chosen = choiceHeads(scope, native);
    const candidates = chosen.length ? chosen : native;
    const leafOf = (item: SyncVariant) => z.string().nullable().parse(item.version.value);
    const times = new Map<string | null, number>();
    const leafAt = (leaf: string | null) => {
      if (!times.has(leaf)) {
        const row = leaf ? variants(scope, "row", leaf)[0] : undefined;
        times.set(leaf, row ? rowSchema.parse(row.version.value).at : -Infinity);
      }
      return times.get(leaf)!;
    };
    const lead = (a: string | null, b: string | null) => {
      if (a === b) return 0;
      if (a === null || b === null) return a === null ? -1 : 1;
      const known = ancestry(scope.threadId, true)!;
      return depthLead(JSON.stringify(a), JSON.stringify(b), (id) => parentsOf(scope.threadId, known, id), known.depths) || leafAt(a) - leafAt(b);
    };
    const pick = candidates.sort((a, b) => lead(leafOf(b), leafOf(a))
      || (a.writerId < b.writerId ? 1 : a.writerId > b.writerId ? -1 : b.version.seq - a.version.seq))[0];
    const first = native.find((item) => item.writerId === pick.writerId && item.version.seq === pick.version.seq)
      ?? native.find((item) => item.version.value === pick.version.value) ?? pick;
    return [first, ...heads.filter((item) => item !== first)];
  }

  function ancestry(thread: string, needed: boolean): Ancestry | undefined {
    const now = seen(thread);
    const mark = get(z.object({ mark: integer }).optional(), "SELECT mark FROM temp.sync_v2_ancestry WHERE thread = ?", thread)?.mark;
    let entry = ancestries.get(thread);
    ancestries.delete(thread);
    // The mark rolls back with a failed transaction, so a cache that saw rolled-back rows is dropped.
    if (entry && (entry.mark !== mark || Object.entries(entry.seen).some(([writer, seq]) => (now[writer] ?? 0) < seq))) entry = undefined;
    const behind = entry ? Object.entries(now).some(([writer, seq]) => seq !== (entry!.seen[writer] ?? 0)) : false;
    if (!entry && !needed) return undefined;
    if (!entry) {
      entry = { mark: 0, seen: now, parents: new Map(), depths: new Map() };
    } else if (behind) {
      for (const [writer, seq] of Object.entries(now)) {
        if (seq === (entry.seen[writer] ?? 0)) continue;
        const touched = all(z.object({ id: z.string() }), `SELECT DISTINCT f.row_id AS id FROM sync_v2_packets p CROSS JOIN sync_v2_frontier f
          ON f.thread = p.thread AND f.kind = 'row' AND f.row_id = json_extract(p.json, '$.rowId') AND f.writer = p.writer AND f.seq = p.seq
          WHERE p.thread = ? AND p.writer = ? AND p.seq > ? AND p.seq <= ?`, thread, writer, entry.seen[writer] ?? 0, seq);
        for (const { id } of touched) {
          const key = JSON.stringify(id);
          const before = entry.parents.get(key);
          if (!before) continue;
          entry.parents.delete(key);
          if (!isDeepStrictEqual(parentsOf(thread, entry, key), before)) entry.depths.clear();
        }
      }
    }
    if (entry.mark !== mark || behind) {
      entry.seen = now;
      entry.mark = ++ancestryMarks;
      sql("INSERT INTO temp.sync_v2_ancestry VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET mark = excluded.mark").run(thread, entry.mark);
    }
    ancestries.set(thread, entry);
    if (ancestries.size > 8) ancestries.delete(ancestries.keys().next().value!);
    return entry;
  }

  /** Every parent the kept versions of a row name; none for a root or a row not here. */
  function parentsOf(thread: string, entry: Ancestry, id: string): string[] {
    let parents = entry.parents.get(id);
    if (!parents) {
      parents = all(parentSchema, `SELECT DISTINCT json -> '$.value.parentId' AS parent FROM sync_v2_frontier
        WHERE thread = ? AND kind = 'row' AND row_id = CAST(json_extract(?, '$') AS TEXT) ORDER BY parent`, thread, id)
        .flatMap(({ parent }) => parent === null || parent === "null" ? [] : [parent]);
      entry.parents.set(id, parents);
    }
    return parents;
  }

  function automatic(scope: SyncScope, item: SyncVariant): boolean {
    if (item.version.kind !== "head" || !item.version.baseStamp) return false;
    const [seq, writer] = item.version.baseStamp.split(":");
    const base = get(jsonSchema.optional(), "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?", scope.threadId, writer, Number(seq));
    return Boolean(base) && JSON.parse(base!.json).value === item.version.value;
  }

  // A head that restates its base head carries no choice, so the pick is made as if it were never written.
  function choiceHeads(scope: SyncScope, native: SyncVariant[]): SyncVariant[] {
    // Progress moves only after a version applies, so the head being applied is found in the frontier.
    const found = native.filter((item) => !automatic(scope, item));
    for (const progress of all(writerSeqSchema, "SELECT writer, seq FROM sync_v2_progress WHERE thread = ?", scope.threadId)) {
      if (found.some((item) => item.writerId === progress.writer)) continue;
      // a head another found head has seen drops out below, so older packets are not read
      const floor = Math.max(0, ...found.map((item) => item.version.seen[progress.writer] ?? 0));
      for (let below = progress.seq + 1; ;) {
        const page = all(seqJsonSchema, `SELECT seq, json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq < ? AND seq > ?
          AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 8`, scope.threadId, progress.writer, below, floor);
        const item = page.map((row): SyncVariant => ({ writerId: progress.writer, version: JSON.parse(row.json) })).find((head) => !automatic(scope, head));
        if (item) found.push(item);
        if (item || page.length < 8) break;
        below = page.at(-1)!.seq;
      }
    }
    return found.filter((item) => !found.some((other) => other !== item && saw(other.version, item.writerId, item.version.seq)));
  }

  function previewVersion(version: SyncVersion): SyncVersion {
    if (version.kind !== "row") return version;
    // SAFETY: validateVersion checks the message envelope before this projection.
    return { ...version, value: withoutOtherPc(redactToolMessage(version.value as Message)) };
  }

  function quarantine(thread: string, writer: string, bytes: Buffer, reason: string): number {
    return Number(sql("INSERT OR IGNORE INTO sync_v2_quarantine VALUES (?, ?, ?, ?, ?)").run(thread, writer, hash(bytes), reason, bytes).changes);
  }

  function applyVersion(scope: SyncScope, writer: string, version: SyncVersion, result: SyncApplyResult): void {
    version = previewVersion(version);
    const added = sql("INSERT OR IGNORE INTO sync_v2_content VALUES (?, ?, ?, ?)").run(scope.threadId, version.kind, version.rowId, contentHash(version)).changes;
    if (version.legacy && !added) return;
    const current = version.legacy ? variants(scope, version.kind, version.rowId) : kept(scope, version.kind, version.rowId);
    if (current.some((old) => saw(old.version, writer, version.seq))) return;
    for (const old of current) {
      if (saw(version, old.writerId, old.version.seq)) {
        sql("DELETE FROM sync_v2_frontier WHERE thread = ? AND kind = ? AND row_id = ? AND writer = ? AND seq = ?")
          .run(scope.threadId, version.kind, version.rowId, old.writerId, old.version.seq);
      }
    }
    sql("INSERT INTO sync_v2_frontier VALUES (?, ?, ?, ?, ?, ?)")
      .run(scope.threadId, version.kind, version.rowId, writer, version.seq, JSON.stringify(version));
    if (version.legacy) {
      const prior = current[0];
      sql("INSERT INTO sync_v2_selection VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread, kind, row_id) DO UPDATE SET writer = excluded.writer, seq = excluded.seq")
        .run(scope.threadId, version.kind, version.rowId, prior?.writerId ?? writer, prior?.version.seq ?? version.seq);
    }
    const next = variants(scope, version.kind, version.rowId);
    const selected = next[0].version;
    const deletes = version.kind === "delete" ? next : variants(scope, "delete");
    const deletionConflict = version.kind === "delete"
      ? all(writerSeqSchema, "SELECT writer, seq FROM sync_v2_frontier WHERE thread = ? AND kind != 'delete'", scope.threadId)
        .some((row) => !deletes.some((item) => saw(item.version, row.writer, row.seq)))
      : deletes.some((item) => !saw(item.version, writer, version.seq));
    const native = next.filter((item) => !item.version.legacy);
    const conflict = (version.kind !== "head" && native.length > 1 && new Set(native.map((item) => contentHash(item.version))).size > 1)
      || (!version.legacy && deletionConflict && deletes.some((item) => !item.version.legacy));
    if (conflict) result.conflicts++;
    if (version.kind === "row" && !options.staged) {
      // SAFETY: validateVersion checks the row envelope and preserves future message fields.
      const row = selected.value as Message;
      result.rowsTouched += applySyncedRows(scope.threadId, [row], undefined, database!);
    }
    if (version.kind === "head" && !options.staged) result.rowsTouched += applySyncedRows(scope.threadId, [], z.string().nullable().parse(selected.value), database!);
    if (options.staged && writer === writerId && !version.legacy) return;
    sql("INSERT INTO sync_v2_changes(thread, kind, row_id, json, conflict) VALUES (?, ?, ?, ?, ?)")
      .run(scope.threadId, version.kind, version.rowId, JSON.stringify(selected.value), Number(conflict));
  }

  function reconcileLegacyHead(scope: SyncScope): void {
    const heads = variants(scope, "head");
    let selected = heads[0];
    if (!selected?.version.legacy || heads.length < 2) return;
    const sourceRank = (item: SyncVariant) => {
      const sources = heads.filter((head) => head.version.value === item.version.value).map((head) => head.version.legacy?.source);
      return sources.includes("main") ? 2 : sources.includes("conflict") ? 0 : 1;
    };
    const leafTime = (item: SyncVariant) => {
      if (!item.version.value) return -Infinity;
      const row = variants(scope, "row", z.string().parse(item.version.value))[0];
      return row ? rowSchema.parse(row.version.value).at : -Infinity;
    };
    const descends = (candidate: SyncVariant, prior: SyncVariant) => {
      // Keep ancestry outermost so each parent uses the row-id index.
      return sql(`WITH RECURSIVE ancestry(id) AS (
        SELECT json_extract(json, '$.value.parentId') FROM sync_v2_frontier
          WHERE thread = ? AND kind = 'row' AND row_id = ?
        UNION SELECT json_extract(f.json, '$.value.parentId') FROM ancestry a CROSS JOIN sync_v2_frontier f ON f.row_id = CAST(a.id AS TEXT)
          WHERE f.thread = ? AND f.kind = 'row'
      ) SELECT 1 FROM ancestry WHERE id IS ? LIMIT 1`)
        .get(scope.threadId, z.string().nullable().parse(candidate.version.value), scope.threadId, z.string().nullable().parse(prior.version.value));
    };
    for (const candidate of heads.slice(1)) {
      if (candidate.version.value === selected.version.value || !candidate.version.value) continue;
      if (sourceRank(candidate) !== sourceRank(selected)) {
        if (sourceRank(candidate) > sourceRank(selected)) selected = candidate;
        continue;
      }
      if (descends(candidate, selected)) selected = candidate;
      else if (!descends(selected, candidate) && (leafTime(candidate) > leafTime(selected)
        || (leafTime(candidate) === leafTime(selected) && String(candidate.version.value) > String(selected.version.value)))) selected = candidate;
    }
    if (selected === heads[0]) return;
    withMessageTransaction(() => {
      sql("INSERT INTO sync_v2_selection VALUES (?, 'head', '', ?, ?) ON CONFLICT(thread, kind, row_id) DO UPDATE SET writer = excluded.writer, seq = excluded.seq")
        .run(scope.threadId, selected.writerId, selected.version.seq);
      if (!options.staged) applySyncedRows(scope.threadId, [], z.string().nullable().parse(selected.version.value), database!);
      sql("INSERT INTO sync_v2_changes(thread, kind, row_id, json, conflict) VALUES (?, 'head', '', ?, 0)")
        .run(scope.threadId, JSON.stringify(selected.version.value));
    });
  }

  function reconcilePendingHead(scope: SyncScope): void {
    ancestry(scope.threadId, false);
    const cursor = () => get(countSchema, "SELECT COALESCE(MAX(cursor), 0) AS n FROM sync_v2_changes WHERE thread = ?", scope.threadId).n;
    if (checkedHeads.get(scope.threadId) === cursor()) return;
    reconcileLegacyHead(scope);
    checkedHeads.set(scope.threadId, cursor());
  }

  function assemble(thread: string, writer: string, packet: SyncFragment): SyncVersion {
    const part = packet.value;
    const rows = all(jsonSchema, "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq BETWEEN ? AND ? ORDER BY seq",
      thread, writer, part.firstSeq, part.firstSeq + part.count - 1);
    if (rows.length !== part.count) throw new Error("Missing version fragments");
    const pieces = rows.map((row, index) => {
      const fragment: SyncFragment = JSON.parse(row.json);
      if (fragment.kind !== "fragment" || fragment.value.firstSeq !== part.firstSeq || fragment.value.index !== index
        || fragment.value.count !== part.count || fragment.value.hash !== part.hash
        || !isDeepStrictEqual(fragment.seen, packet.seen) || fragment.baseStamp !== packet.baseStamp
        || fragment.rowId !== packet.rowId || fragment.origin !== packet.origin) throw new Error("Conflicting version fragments");
      return Buffer.from(fragment.value.data, "base64");
    });
    const bytes = Buffer.concat(pieces);
    if (hash(bytes) !== part.hash) throw new Error("Version fragment checksum mismatch");
    const version: SyncVersion = JSON.parse(bytes.toString("utf8"));
    validateVersion(version);
    if (version.seq !== part.firstSeq + part.count - 1 || version.rowId !== packet.rowId || version.origin !== packet.origin
      || version.baseStamp !== packet.baseStamp || !isDeepStrictEqual(version.seen, packet.seen)) throw new Error("Version fragment context mismatch");
    return version;
  }

  function advance(scope: SyncScope, writer: string, packet: SyncPacket, result: SyncApplyResult): void {
    if (packet.kind !== "fragment") applyVersion(scope, writer, packet, result);
    else if (packet.value.index === packet.value.count - 1) applyVersion(scope, writer, assemble(scope.threadId, writer, packet), result);
    sql("UPDATE sync_v2_packets SET applied = 1 WHERE thread = ? AND writer = ? AND seq = ?").run(scope.threadId, writer, packet.seq);
    sql("INSERT INTO sync_v2_progress VALUES (?, ?, ?) ON CONFLICT(thread, writer) DO UPDATE SET seq = excluded.seq")
      .run(scope.threadId, writer, packet.seq);
    result.applied++;
  }

  function packetsFor(version: SyncVersion): SyncPacket[] {
    const bytes = Buffer.from(JSON.stringify(version));
    if (bytes.length < headBytes / 2) return [version];
    const chunkSize = Math.floor(headBytes / 4);
    let count = Math.ceil(bytes.length / chunkSize);
    let encoded: Buffer;
    for (;;) {
      encoded = Buffer.from(JSON.stringify({ ...version, seq: version.seq + count - 1 }));
      const nextCount = Math.ceil(encoded.length / chunkSize);
      if (nextCount === count) break;
      count = nextCount;
    }
    const checksum = hash(encoded);
    return Array.from({ length: count }, (_, index) => {
      const packet: SyncFragment = {
        seq: version.seq + index, seen: version.seen, kind: "fragment", rowId: version.rowId, baseStamp: version.baseStamp,
        value: { firstSeq: version.seq, index, count, hash: checksum, data: encoded.subarray(index * chunkSize, (index + 1) * chunkSize).toString("base64") },
      };
      if (version.origin) packet.origin = version.origin;
      return packet;
    });
  }

  function commit(scope: SyncScope, mutations: Array<SyncMutation | SyncRecovery>, crash?: string, localWrite?: (db: DatabaseSync) => void, recovery = false): SyncApplyResult {
    scopeDir(scope);
    if (mutations.length > 128) throw new Error("Sync batches are limited to 128 changes");
    const result = emptyResult();
    const before = totalChanges();
    withMessageTransaction(() => {
      localWrite?.(database!);
      let seq = get(nextSeqSchema, "SELECT next_seq FROM sync_v2_threads WHERE thread = ?", scope.threadId).next_seq;
      const context = seen(scope.threadId);
      for (const source of mutations) {
        const mutation = source.kind === "row" ? { ...source, value: withoutOtherPc(redactToolMessage(source.value)) } : source;
        const rowId = mutation.kind === "row" ? mutation.value.id : "";
        if (recovery && sql("SELECT 1 FROM sync_v2_content WHERE thread = ? AND kind = ? AND row_id = ? AND hash = ?")
          .get(scope.threadId, mutation.kind, rowId, contentHash(mutation))) continue;
        const current = variants(scope, mutation.kind, rowId)[0];
        let origin: string | undefined;
        if (mutation.kind === "row") {
          const { reactions: _reactions, parentId: _parentId, ...content } = mutation.value;
          // SAFETY: A row frontier only contains values checked by validateVersion.
          const { reactions: _priorReactions, parentId: _priorParentId, ...priorContent } = (current?.version.value ?? {}) as Message;
          origin = mutation.origin ?? (current && isDeepStrictEqual(content, priorContent) ? current.version.origin : options.deviceId);
        }
        const version: SyncVersion = {
          seq, seen: recovery ? {} : { ...context }, kind: mutation.kind, rowId,
          baseStamp: !recovery && current ? stamp(current.writerId, current.version.seq) : null, value: mutation.value,
        };
        if (recovery && "legacy" in mutation) version.legacy = mutation.legacy;
        if (origin) version.origin = origin;
        validateVersion(version);
        const packets = packetsFor(version);
        for (const packet of packets) {
          const json = JSON.stringify(packet);
          sql("INSERT INTO sync_v2_packets(thread, writer, seq, json, hash) VALUES (?, ?, ?, ?, ?)").run(scope.threadId, writerId, packet.seq, json, hash(json));
          advance(scope, writerId, packet, result);
        }
        seq += packets.length;
        context[writerId] = seq - 1;
      }
      sql("UPDATE sync_v2_threads SET next_seq = ? WHERE thread = ?").run(seq, scope.threadId);
      if (recovery && result.applied) reconcileLegacyHead(scope);
      if (crash === "before-commit") process.exit(91);
    });
    if (crash === "after-commit") process.exit(91);
    result.sqlRowsTouched = totalChanges() - before;
    return result;
  }

  function durableFile(path: string, bytes: Buffer, immutable = false): void {
    const tmp = `${path}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      if (!immutable) renameSync(tmp, path);
      else {
        try {
          linkSync(tmp, path);
        } catch (error) {
          // SAFETY: Node filesystem errors carry a string code.
          const code = (error as NodeJS.ErrnoException).code;
          // One PC owns this writer directory, so a refused link can rename into place.
          if (code !== "EEXIST" && !existsSync(path)) renameSync(tmp, path);
          else throw error;
        }
      }
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
    if (process.platform !== "win32") {
      const directory = openSync(dirname(path), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
  }

  function document(scope: SyncScope, generation: number, cut: number, versions: SyncPacket[]): SyncHead {
    return {
      v: 2, threadId: scope.threadId, writerId, generation, sealedThrough: cut,
      firstSeq: cut + 1, lastSeq: versions.at(-1)?.seq ?? cut, seen: seen(scope.threadId), versions,
    };
  }

  function publishSegment(dir: string, seal: { first_seq: number; last_seq: number; json: string }, scope: SyncScope): number {
    const path = join(dir, `seg-${seal.first_seq}-${seal.last_seq}.json.gz`);
    let written = 0;
    if (!existsSync(path)) {
      const bytes = gzipSync(seal.json);
      durableFile(path, bytes, true);
      written = bytes.length;
    }
    const compressed = readFileSync(path);
    const decoded = gunzipSync(compressed, { maxOutputLength: headBytes });
    if (decoded.toString("utf8") !== seal.json) {
      quarantine(scope.threadId, writerId, compressed, "Immutable segment changed");
      throw new Error("Immutable segment changed");
    }
    decodeThreadHead(decoded, scope, writerId, headBytes);
    return written;
  }

  function flush(scope: SyncScope, crash?: SealCrash, through?: number): SyncFlushResult {
    scopeDir(scope);
    const ownerPath = join(scope.botSyncId, scope.threadId, writerId);
    const root = syncRoots(options.folder, "threads-v2").find((path) => existsSync(join(path, ownerPath, "head.json")))
      ?? syncWriteRoot(options.folder, "threads-v2", ownerPath);
    const dir = join(root, ownerPath);
    mkdirSync(dir, { recursive: true });
    let bytesWritten = 0;
    let state = get(localHeadSchema, "SELECT cut, generation, head FROM sync_v2_threads WHERE thread = ?", scope.threadId);
    const lastSeq = integer.parse(through ?? get(nextSeqSchema, "SELECT next_seq FROM sync_v2_threads WHERE thread = ?", scope.threadId).next_seq - 1);
    const previousHead: SyncHead | null = state.head ? JSON.parse(state.head) : null;
    if (lastSeq < Math.max(state.cut, previousHead?.lastSeq ?? 0)) throw new Error("Cannot rewind a published sync head");
    const sealPrefix = (seal: { first_seq: number; last_seq: number; json: string }) => {
      if (crash === "before-publish") process.exit(91);
      bytesWritten += publishSegment(dir, seal, scope);
      if (crash === "after-publish") process.exit(91);
      withMessageTransaction(() => {
        sql("UPDATE sync_v2_seals SET journaled = 1 WHERE thread = ? AND first_seq = ?").run(scope.threadId, seal.first_seq);
      });
      if (crash === "after-journal") process.exit(91);
      withMessageTransaction(() => {
        sql("UPDATE sync_v2_threads SET cut = ? WHERE thread = ?").run(seal.last_seq, scope.threadId);
      });
      state.cut = seal.last_seq;
      if (crash === "after-trim") process.exit(91);
    };
    const unfinished = all(sealSchema, "SELECT first_seq, last_seq, json FROM sync_v2_seals WHERE thread = ? AND last_seq > ? ORDER BY first_seq", scope.threadId, state.cut);
    for (const seal of unfinished) sealPrefix(seal);
    for (;;) {
      const versions: SyncPacket[] = [];
      let size = Buffer.byteLength(JSON.stringify(document(scope, state.generation + 1, state.cut, [])));
      let overflow = false;
      let cursor = state.cut;
      for (;;) {
        const page = all(seqJsonSchema, "SELECT seq, json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 128", scope.threadId, writerId, cursor, lastSeq);
        for (const row of page) {
          const packet: SyncPacket = JSON.parse(row.json);
          const added = Buffer.byteLength(row.json) + Number(versions.length > 0)
            + String(packet.seq).length - String(versions.at(-1)?.seq ?? state.cut).length;
          if (size + added > headBytes) {
            overflow = true;
            break;
          }
          size += added;
          versions.push(packet);
          cursor = row.seq;
        }
        if (overflow || page.length < 128) break;
      }
      if (overflow) {
        if (!versions.length) throw new Error("Version context exceeds the head size");
        const seal = { first_seq: state.cut + 1, last_seq: versions.at(-1)!.seq, json: JSON.stringify(document(scope, state.generation + 1, state.cut, versions)) };
        withMessageTransaction(() => {
          sql("INSERT INTO sync_v2_seals(thread, first_seq, last_seq, json) VALUES (?, ?, ?, ?)").run(scope.threadId, seal.first_seq, seal.last_seq, seal.json);
        });
        sealPrefix(seal);
        continue;
      }
      const candidate = document(scope, state.generation || 1, state.cut, versions);
      const previous: SyncHead | null = state.head ? JSON.parse(state.head) : null;
      if (!previous || previous.lastSeq !== candidate.lastSeq || previous.sealedThrough !== candidate.sealedThrough) {
        candidate.generation = state.generation + 1;
        state = { ...state, generation: candidate.generation, head: JSON.stringify(candidate) };
        withMessageTransaction(() => {
          sql("UPDATE sync_v2_threads SET generation = ?, head = ? WHERE thread = ?").run(state.generation, state.head, scope.threadId);
        });
      }
      const bytes = Buffer.from(state.head!);
      const path = join(dir, "head.json");
      if (!existsSync(path) || !readFileSync(path).equals(bytes)) {
        durableFile(path, bytes);
        bytesWritten += bytes.length;
      }
      const segments = get(countSchema, "SELECT COUNT(*) AS n FROM sync_v2_seals WHERE thread = ?", scope.threadId).n;
      return { bytesWritten, headBytes: bytes.length, segments, sealedThrough: state.cut };
    }
  }

  function storeValidatedPackets(
    scope: SyncScope,
    writer: string,
    entries: ReadonlyArray<{ packet: SyncPacket; quarantineBytes: Buffer }>,
    result: SyncApplyResult,
    afterInsert?: () => void,
    older = false,
  ): { ok: true; staged: number; duplicates: number } | { ok: false } {
    const prepared: { seq: number; json: string; wireHash: string }[] = [];
    let conflicted = false;
    let staged = 0;
    let duplicates = 0;
    withMessageTransaction(() => {
      for (const { packet, quarantineBytes } of entries) {
        const known = get(hashSchema, "SELECT hash FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?", scope.threadId, writer, packet.seq);
        const wireHash = hash(JSON.stringify(packet));
        if (known?.hash === wireHash) {
          duplicates++;
          continue;
        }
        if (known) {
          result.quarantined += quarantine(scope.threadId, writer, quarantineBytes, `Conflicting bytes for sequence ${packet.seq}`);
          if (older) continue;
          result.rejected++;
          conflicted = true;
          return;
        }
        try {
          // Preserve peer byte fingerprints while storing scrubbed row content.
          const json = JSON.stringify(packet.kind === "fragment" ? packet : previewVersion(packet));
          prepared.push({ seq: packet.seq, json, wireHash });
        } catch (error) {
          result.quarantined += quarantine(scope.threadId, writer, quarantineBytes, String(error));
          result.rejected++;
          conflicted = true;
          return;
        }
      }
      for (const { seq, json, wireHash } of prepared) {
        staged += Number(sql("INSERT OR IGNORE INTO sync_v2_packets(thread, writer, seq, json, hash) VALUES (?, ?, ?, ?, ?)")
          .run(scope.threadId, writer, seq, json, wireHash).changes);
      }
      afterInsert?.();
    });
    return conflicted ? { ok: false } : { ok: true, staged, duplicates };
  }

  function ingest(scope: SyncScope, writer: string, head: SyncHead, bytes: Buffer, segment: boolean, result: SyncApplyResult): boolean {
    const prior = get(peerHeadSchema.optional(), "SELECT generation, cut, last_seq, hash FROM sync_v2_heads WHERE thread = ? AND writer = ?", scope.threadId, writer);
    const older = !segment && prior && head.generation < prior.generation;
    if (!segment && prior && !older) {
      if (head.sealedThrough < prior.cut || head.lastSeq < prior.last_seq) { result.rejected++; return false; }
      if (head.generation === prior.generation && hash(bytes) !== prior.hash) {
        result.quarantined += quarantine(scope.threadId, writer, bytes, "Head generation changed bytes");
        result.rejected++;
        return false;
      }
      if (head.generation === prior.generation) return true;
    }
    const saved = storeValidatedPackets(
      scope,
      writer,
      head.versions.map((packet) => ({ packet, quarantineBytes: bytes })),
      result,
      segment || older ? undefined : () => {
        sql("INSERT INTO sync_v2_heads VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(thread, writer) DO UPDATE SET generation = excluded.generation, cut = excluded.cut, last_seq = excluded.last_seq, hash = excluded.hash")
          .run(scope.threadId, writer, head.generation, head.sealedThrough, head.lastSeq, hash(bytes));
      },
      older,
    );
    // An older head can fill gaps without replacing the accepted generation.
    if (older && saved.ok) result.rejected++;
    return saved.ok && !older;
  }

  /** Reads this PC's own committed packet range without forwarding peer imports. */
  function localPackets(threadId: string, afterSeq = 0, limit = 128): RawSyncPacket[] {
    threadIdSchema.parse(threadId);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error("Invalid packet range");
    return all(
      z.object({ seq: integer.positive(), json: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) }),
      "SELECT seq, json, hash FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ? ORDER BY seq LIMIT ?",
      threadId, writerId, afterSeq, limit,
    ).map((row) => ({ seq: row.seq, hash: row.hash, bytes: Buffer.from(row.json, "utf8").toString("base64") }));
  }

  /** Validates and stages a peer packet range directly without touching mirror files, heads, or holds. */
  function ingestLivePackets(scope: SyncScope, writer: string, packets: readonly RawSyncPacket[]): LivePacketIngestResult {
    const result: LivePacketIngestResult = { ...emptyResult(), staged: 0, duplicates: 0 };
    const before = totalChanges();
    if (!idSchema.safeParse(scope.botSyncId).success || !threadIdSchema.safeParse(scope.threadId).success || !idSchema.safeParse(writer).success) {
      result.rejected += Math.max(1, packets.length);
      return result;
    }
    if (writer === writerId || packets.length === 0 || packets.length > 128) {
      result.rejected += Math.max(1, packets.length);
      return result;
    }
    const knownBot = get(botSchema, "SELECT bot FROM sync_v2_threads WHERE thread = ?", scope.threadId)?.bot;
    if (knownBot && knownBot !== scope.botSyncId) {
      result.rejected += packets.length;
      return result;
    }
    const firstSeq = packets[0]!.seq;
    if (!integer.positive().safeParse(firstSeq).success) {
      result.rejected += packets.length;
      return result;
    }
    const maxEncoded = Math.ceil(headBytes / 3) * 4;
    const decoded: Array<{ packet: SyncPacket; quarantineBytes: Buffer }> = [];
    let totalBytes = 0;
    try {
      for (const [index, entry] of packets.entries()) {
        if (entry.seq !== firstSeq + index || !/^[a-f0-9]{64}$/.test(entry.hash)) throw new Error("Invalid live packet header");
        if (!entry.bytes || entry.bytes.length > maxEncoded) throw new Error("Oversized live packet");
        const raw = Buffer.from(entry.bytes, "base64");
        if (raw.length === 0 || raw.length > headBytes || raw.toString("base64") !== entry.bytes) throw new Error("Invalid live packet encoding");
        totalBytes += raw.length;
        if (packets.length > 1 && totalBytes > headBytes) throw new Error("Oversized live packet batch");
        if (hash(raw) !== entry.hash) throw new Error("Live packet hash mismatch");
        const packet: SyncPacket = packetSchema.parse(JSON.parse(raw.toString("utf8")));
        if (packet.seq !== entry.seq) throw new Error("Live packet sequence mismatch");
        validatePacket(packet, writer);
        decoded.push({ packet, quarantineBytes: raw });
      }
    } catch {
      result.rejected += packets.length;
      return result;
    }
    scopeDir(scope);
    const saved = storeValidatedPackets(scope, writer, decoded, result);
    if (!saved.ok) {
      result.sqlRowsTouched = totalChanges() - before;
      return result;
    }
    result.staged = saved.staged;
    result.duplicates = saved.duplicates;
    if (!options.staged) drain(scope, result);
    result.sqlRowsTouched = totalChanges() - before;
    return result;
  }

  const stored = (scope: SyncScope, writer: string, versions: SyncPacket[]) => versions.every((packet) =>
    get(hashSchema, "SELECT hash FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?", scope.threadId, writer, packet.seq)?.hash === hash(JSON.stringify(packet)));

  function olderCopy(scope: SyncScope, head: SyncHead): boolean {
    const prior = get(peerHeadSchema.optional(), "SELECT generation, cut, last_seq, hash FROM sync_v2_heads WHERE thread = ? AND writer = ?", scope.threadId, head.writerId);
    return Boolean(prior && head.generation < prior.generation) && stored(scope, head.writerId, head.versions);
  }

  // Stored packets are never rewritten, so a matched segment still matches until ctime moves; a restore can keep size and mtime, not ctime.
  function segmentStored(scope: SyncScope, writer: string, path: string): boolean {
    try {
      const { ino, size, mtimeMs, ctimeMs } = statSync(path);
      const key = `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
      if (storedSegments.get(path) === key) return true;
      if (!stored(scope, writer, decodeThreadHead(gunzipSync(readFileSync(path), { maxOutputLength: headBytes }), scope, writer, headBytes).versions)) return false;
      storedSegments.set(path, key);
      return true;
    } catch {
      return false;
    }
  }

  // A peer file that disagreed still does after it leaves the mirror, until its writer's head moves on.
  function agrees(scope: SyncScope, present: Set<string>, differing: { writer: string; path: string }[]): boolean {
    const generation = (writer: string) => get(peerHeadSchema.optional(), "SELECT generation, cut, last_seq, hash FROM sync_v2_heads WHERE thread = ? AND writer = ?", scope.threadId, writer)?.generation ?? 0;
    const files = disagreed.get(scope.threadId) ?? new Map<string, { writer: string; generation: number }>();
    for (const [path, file] of files) if (present.has(path) || generation(file.writer) > file.generation) files.delete(path);
    for (const { writer, path } of differing) files.set(path, { writer, generation: generation(writer) });
    if (files.size) disagreed.set(scope.threadId, files);
    else disagreed.delete(scope.threadId);
    return !files.size;
  }

  function drain(scope: SyncScope, result: SyncApplyResult, limit = Infinity, preview?: (version: SyncVersion) => void): void {
    const writers = all(writerSchema, "SELECT DISTINCT writer FROM sync_v2_packets WHERE thread = ? AND applied = 0", scope.threadId);
    const progress = preview && seen(scope.threadId);
    for (;;) {
      let advanced = 0;
      for (const { writer } of writers) {
        const context = progress ?? seen(scope.threadId);
        const start = (context[writer] ?? 0) + 1;
        const page = all(jsonSchema, "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq >= ? ORDER BY seq LIMIT 128", scope.threadId, writer, start);
        let expected = start;
        const visit = () => {
          for (const row of page) {
            const packet: SyncPacket = JSON.parse(row.json);
            if (packet.seq !== expected || Object.entries(packet.seen).some(([peer, seq]) => (context[peer] ?? 0) < seq)) break;
            let version: SyncVersion | undefined;
            try {
              if (packet.kind !== "fragment") version = packet;
              else if (packet.value.index === packet.value.count - 1) version = assemble(scope.threadId, writer, packet);
            } catch (error) {
              if (preview) break;
              result.quarantined += quarantine(scope.threadId, writer, Buffer.from(row.json), String(error));
              result.rejected++;
              break;
            }
            if (preview) {
              if (version) preview(version);
            } else advance(scope, writer, packet, result);
            context[writer] = packet.seq;
            expected++;
            advanced++;
            if (result.applied >= limit) break;
          }
        };
        if (preview) visit();
        else withMessageTransaction(visit);
        if (result.applied >= limit) { reconcilePendingHead(scope); return; }
      }
      if (!advanced) break;
    }
    if (!preview) reconcilePendingHead(scope);
  }

  function settledQuestions(scope: SyncScope, after: number) {
    const rows = new Map<string, Message>();
    let head: SyncChange["value"] = null;
    const collect = ({ kind, value }: Pick<SyncChange, "kind" | "value">) => {
      if (kind === "head") head = value;
      if (kind !== "row") return;
      // SAFETY: Both the pending packets and the change log contain validated rows.
      const row = value as Message;
      const { id, parentId, role, kind: type, at } = row;
      rows.set(id, isAskUserCard(row) || role === "user" ? row : { id, parentId, role, kind: type, at });
    };
    for (;;) {
      const page = changes(scope, after);
      page.forEach(collect);
      if (page.length < 128) break;
      after = page.at(-1)!.cursor;
    }
    drain(scope, emptyResult(), Infinity, collect);
    const settled: SettledQuestions = new Map();
    const next = new Map<string, string>();
    const path = new Set<Message>();
    for (let id = z.string().nullable().parse(head); id; ) {
      const row = rows.get(id);
      if (!row || path.has(row)) break;
      path.add(row);
      id = row.parentId ?? null;
    }
    const { states } = selectedAskStates([...rows.values()], [...path].reverse());
    for (const [row, state] of [...states].reverse()) {
      const card = row.card!;
      const key = JSON.stringify([row.from?.botId, card.subtitle?.trim()]);
      if (card.answered || card.dismissed) settled.set(row.id, { card });
      else if (state.state === "answered" && state.by) settled.set(row.id, { card: { ...card, answered: state.reply }, reply: state.by.id });
      else if (state.state === "askedAgain" && next.has(key)) settled.set(row.id, { card: { ...card, dismissed: true }, reply: next.get(key) });
      next.set(key, row.id);
    }
    return settled;
  }

  function pull(scope: SyncScope): SyncApplyResult {
    scopeDir(scope);
    const result = emptyResult();
    const before = totalChanges();
    const heads: { writer: string; path: string; relativePath: string; head: SyncHead; bytes: Buffer; canonical: boolean }[] = [];
    const segments: { writer: string; path: string; name: string }[] = [];
    const rejected: typeof heads = [];
    const writers = new Set<string>();
    const writersWithCopies = new Set<string>();
    const recorded: { writer: string; path: string }[] = [];
    const present = new Set<string>();
    const differing: { writer: string; path: string }[] = [];
    for (const root of syncRoots(options.folder, "threads-v2")) {
      const dir = join(root, scope.botSyncId, scope.threadId);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !idSchema.safeParse(entry.name).success || entry.name === writerId) continue;
        const writer = entry.name;
        if (writers.has(writer)) writersWithCopies.add(writer);
        writers.add(writer);
        const writerDir = join(dir, writer);
        for (const name of readdirSync(writerDir)) {
          const segment = /^seg-[1-9]\d*-[1-9]\d*\.json\.gz$/.test(name);
          if (!segment && !/^head(?: \([1-9]\d*\))?\.json$/.test(name) && !DRIVE_HEAD_COPY.test(name)) continue;
          const path = join(writerDir, name);
          present.add(path);
          if (segment) {
            segments.push({ writer, path, name });
            continue;
          }
          if (name !== "head.json") writersWithCopies.add(writer);
          try {
            const bytes = readHead(path, headBytes);
            const head = decodeThreadHead(bytes, scope, writer, headBytes);
            heads.push({ writer, path, relativePath: `${basename(root)}/${scope.botSyncId}/${scope.threadId}/${writer}/${name}`, head, bytes, canonical: name === "head.json" });
          } catch {
            result.rejected++;
            differing.push({ writer, path });
          }
        }
      }
    }
    function ingestSegment({ writer, path, name }: typeof segments[number]): void {
      if (sql("SELECT 1 FROM sync_v2_files WHERE thread = ? AND writer = ? AND name = ?").get(scope.threadId, writer, name)) {
        recorded.push({ writer, path });
        return;
      }
      let bytes: Buffer;
      let head: SyncHead;
      try {
        bytes = gunzipSync(readFileSync(path), { maxOutputLength: headBytes });
        head = decodeThreadHead(bytes, scope, writer, headBytes);
        if (name !== `seg-${head.firstSeq}-${head.lastSeq}.json.gz`) throw new Error("Segment filename range mismatch");
      } catch {
        result.rejected++;
        differing.push({ writer, path });
        return;
      }
      if (ingest(scope, writer, head, bytes, true, result)) sql("INSERT OR IGNORE INTO sync_v2_files VALUES (?, ?, ?)").run(scope.threadId, writer, name);
      else differing.push({ writer, path });
    }
    for (const segment of segments) if (!writersWithCopies.has(segment.writer)) ingestSegment(segment);
    // A writer with copies gets its newest valid head before any overlapping segments.
    heads.sort((a, b) => b.head.generation - a.head.generation || Number(b.canonical) - Number(a.canonical) || a.path.localeCompare(b.path));
    for (const copy of heads) {
      const { writer, relativePath, head, bytes } = copy;
      if (ingest(scope, writer, head, bytes, false, result)) notePulledHead(result, relativePath, head, bytes);
      else rejected.push(copy);
    }
    for (const segment of segments) if (writersWithCopies.has(segment.writer)) ingestSegment(segment);
    // An older copy clears only while every peer file of the thread, in every root, agrees with stored packets.
    const settled = rejected.length > 0 && agrees(scope, present, [...differing,
      ...rejected.filter(({ head }) => !olderCopy(scope, head)), ...recorded.filter(({ writer, path }) => !segmentStored(scope, writer, path))]);
    for (const { relativePath, head, bytes } of rejected) notePulledHead(result, relativePath, head, bytes, settled ? { older: true } : { refused: true });
    if (!options.staged) drain(scope, result);
    result.sqlRowsTouched = totalChanges() - before;
    return result;
  }

  function deletion(scope: SyncScope): Pick<SyncState, "deleted" | "deleteConflicts"> {
    scopeDir(scope);
    const deletes = variants(scope, "delete");
    let deleteConflicts = 0;
    if (deletes.length) {
      const rows = all(writerSeqSchema, "SELECT writer, seq FROM sync_v2_frontier WHERE thread = ? AND kind != 'delete'", scope.threadId);
      deleteConflicts = rows.filter((row) => !deletes.some((deletion) => saw(deletion.version, row.writer, row.seq))).length;
    }
    return { deleted: deletes.some((item) => !item.version.legacy) && deleteConflicts === 0, deleteConflicts };
  }

  function state(scope: SyncScope): SyncState {
    return {
      writerId, ...deletion(scope), seen: seen(scope.threadId),
      quarantined: get(countSchema, "SELECT COUNT(*) AS n FROM sync_v2_quarantine WHERE thread = ?", scope.threadId).n,
      outbox: get(countSchema, "SELECT COUNT(*) AS n FROM sync_v2_packets WHERE thread = ? AND writer = ?", scope.threadId, writerId).n,
    };
  }

  function changes(scope: SyncScope, after = 0, limit = 128): SyncChange[] {
    scopeDir(scope);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error("Invalid change page");
    return all(jsonSchema.extend({ cursor: integer, kind: z.enum(["row", "metadata", "head", "delete"]), row_id: z.string(), conflict: integer }),
      "SELECT cursor, kind, row_id, json, conflict FROM sync_v2_changes WHERE thread = ? AND cursor > ? ORDER BY cursor LIMIT ?", scope.threadId, after, limit)
      .map((row) => ({ cursor: row.cursor, kind: row.kind, rowId: row.row_id, value: row.kind === "row" ? redactToolMessage(JSON.parse(row.json)) : JSON.parse(row.json), conflict: Boolean(row.conflict) }));
  }

  function applyPending(scope: SyncScope): SyncApplyResult {
    scopeDir(scope);
    const result = emptyResult();
    drain(scope, result, 128);
    return result;
  }

  function threads(botSyncId: string): string[] {
    idSchema.parse(botSyncId);
    return [...new Set(syncRoots(options.folder, "threads-v2").flatMap((root) => {
      const dir = join(root, botSyncId);
      return existsSync(dir) ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && threadIdSchema.safeParse(entry.name).success)
        .map((entry) => entry.name) : [];
    }))].sort();
  }

  function conflicted(scope: SyncScope): boolean {
    const deletes = variants(scope, "delete").filter((item) => !item.version.legacy);
    const rows = deletes.length ? all(writerSeqSchema,
      "SELECT writer, seq FROM sync_v2_frontier WHERE thread = ? AND kind != 'delete' AND json_extract(json, '$.legacy') IS NULL", scope.threadId) : [];
    if (deletes.some((item) => rows.some((row) => !saw(item.version, row.writer, row.seq)))) return true;
    // duplicate keys come from the primary key alone; json is read only for those groups, CROSS JOIN keeps them outer
    const dupes = all(z.object({ kind: z.string(), row_id: z.string(), json: z.string() }),
      `SELECT f.kind AS kind, f.row_id AS row_id, f.json AS json FROM (SELECT kind, row_id FROM sync_v2_frontier WHERE thread = ? AND kind != 'head' GROUP BY kind, row_id HAVING COUNT(*) > 1) d
        CROSS JOIN sync_v2_frontier f ON f.thread = ? AND f.kind = d.kind AND f.row_id = d.row_id
        WHERE json_extract(f.json, '$.legacy') IS NULL`, scope.threadId, scope.threadId);
    const hashes = new Map<string, Set<string>>();
    for (const row of dupes) {
      const key = `${row.kind}\0${row.row_id}`;
      let set = hashes.get(key);
      if (!set) hashes.set(key, (set = new Set()));
      set.add(contentHash(previewVersion(JSON.parse(row.json))));
      if (set.size > 1) return true;
    }
    return false;
  }

  function hadNativeConflict(scope: SyncScope): boolean {
    const fields = new Map<string, SyncVariant[]>();
    const deletes: SyncVariant[] = [];
    const concurrent = (a: SyncVariant, b: SyncVariant) => a.writerId !== b.writerId
      && !saw(a.version, b.writerId, b.version.seq) && !saw(b.version, a.writerId, a.version.seq);
    const packets = all(writerJsonSchema,
      "SELECT writer, json FROM sync_v2_packets WHERE thread = ? AND applied = 1 AND json_extract(json, '$.legacy') IS NULL ORDER BY writer, seq", scope.threadId);
    for (const row of packets) {
      const packet: SyncPacket = JSON.parse(row.json);
      if (packet.kind === "fragment" && packet.value.index !== packet.value.count - 1) continue;
      const version = packet.kind === "fragment" ? assemble(scope.threadId, row.writer, packet) : packet;
      if (version.legacy) continue;
      const item = { writerId: row.writer, version };
      const key = JSON.stringify([version.kind, version.rowId]);
      const previous = fields.get(key) ?? [];
      if ((version.kind !== "head" && previous.some((prior) => concurrent(item, prior) && contentHash(prior.version) !== contentHash(version))) || deletes.some((prior) => concurrent(item, prior))) return true;
      if (version.kind === "delete") {
        if ([...fields.values()].some((values) => values.some((prior) => concurrent(item, prior)))) return true;
        deletes.push(item);
      }
      previous.push(item);
      fields.set(key, previous);
    }
    return false;
  }

  function recoveryRows(scope: SyncScope, after = ""): SyncChange[] {
    const rows = all(z.object({ row_id: z.string() }),
      "SELECT DISTINCT row_id FROM sync_v2_frontier WHERE thread = ? AND kind = 'row' AND row_id > ? ORDER BY row_id LIMIT 128",
      scope.threadId, after);
    return rows.map(({ row_id }) => ({
      cursor: 0, kind: "row", rowId: row_id, value: variants(scope, "row", row_id)[0].version.value, conflict: false,
    }));
  }

  /** The ownership check stays; a workspace change points the thread at the bot's new sync id. */
  function rebind(threadId: string, botSyncId: string): boolean {
    threadIdSchema.parse(threadId);
    idSchema.parse(botSyncId);
    const known = get(botSchema, "SELECT bot FROM sync_v2_threads WHERE thread = ?", threadId)?.bot;
    if (!known || known === botSyncId) return false;
    withMessageTransaction(() => {
      sql("UPDATE sync_v2_threads SET bot = ? WHERE thread = ?").run(botSyncId, threadId);
    });
    return true;
  }

  const recover = (scope: SyncScope, mutations: SyncRecovery[], crash?: string) => commit(scope, mutations, crash, undefined, true);
  return { writerId, commit, recover, flush, pull, localPackets, ingestLivePackets, state, deletion, seen, variants, automatic, choiceHeads, changes, settledQuestions, applyPending, threads, conflicted, hadNativeConflict, recoveryRows, rebind };
}
