import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";

import { isAskUserCard, selectedAskStates } from "../shared/open-question.ts";
import { applySyncedRows, messageDatabase, withMessageTransaction } from "./message-db.ts";
import { addedByWink, wordsOrWork } from "./message-marks.ts";
import type { Message } from "./store.ts";
import { syncRoots, syncWriteRoot } from "./sync-roots.ts";
import { choiceTimes, mergeChoices, recordChoices, visibleRow, visibleVersion } from "./thread-sync-v2-choices.ts";
import { depthLead } from "./thread-sync-v2-depth.ts";
import { DRIVE_HEAD_COPY, SYNC_RELAY_FILE, THREAD_SYNC_V2_HEAD_BYTES } from "./thread-sync-v2.ts";
import { redactToolMessage } from "./tool-detail.ts";
import { withoutOtherPc } from "./usage-pc.ts";
import type { SealCrash, SettledQuestions, SyncApplyResult, SyncChange, SyncFlushResult, SyncFragment, SyncGap, SyncHead, SyncKind, SyncMutation, SyncOptions, SyncPacket, SyncRecovery, SyncScope, SyncSeen, SyncState, SyncVariant, SyncVersion } from "./thread-sync-v2.ts";

const idSchema = z.string().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const threadIdSchema = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const seenSchema = z.record(idSchema, integer);
const stampSchema = z.string().regex(/^[1-9]\d*:[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/).nullable();
const rowSchema = z.object({ id: z.string().min(1).max(200), at: z.number().finite(), role: z.enum(["user", "bot"]), kind: z.string().min(1).max(40), syncChoices: choiceTimes.optional() }).passthrough();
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

const relaySchema = z.object({
  v: z.literal(1), threadId: threadIdSchema, writerId: idSchema,
  versions: z.array(packetSchema).nonempty(), hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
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
  /** The batch's new rows that are whole now, also those the folder brought before. */
  joined?: SyncVersion[];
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
      CREATE TABLE IF NOT EXISTS sync_v2_looked (thread TEXT NOT NULL, writer TEXT NOT NULL, what TEXT NOT NULL,
        through INTEGER NOT NULL, down INTEGER NOT NULL, hit INTEGER NOT NULL, PRIMARY KEY(thread, writer, what)) WITHOUT ROWID;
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
  /** What a writer's newest applied message names, how far its updates were read for it, and how far the folder holds them. */
  const movedThrough = new Map<string, { through: number; seen: string | null; held: number }>();
  const disagreed = new Map<string, Map<string, { writer: string; generation: number }>>();
  // ids are JSON text, so a lone surrogate or a number from another build still names the row SQLite would find
  type Ancestry = { mark: number; seen: SyncSeen; parents: Map<string, string[]>; depths: Map<string, number> };
  const ancestries = new Map<string, Ancestry>();
  const beside = new Map<string, { seen: SyncSeen; heads: SyncVariant[] }>();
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
  const optionalJson = jsonSchema.optional();
  const writerSeqSchema = z.object({ writer: idSchema, seq: integer });
  const writerSchema = z.object({ writer: idSchema }).optional();
  const originSchema = z.object({ origin: idSchema.nullable() });
  const writerJsonSchema = jsonSchema.extend({ writer: idSchema });
  const seqSchema = z.object({ seq: integer });
  const localPacketSchema = z.object({ seq: integer.positive(), json: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) });
  const seqJsonSchema = jsonSchema.extend({ seq: integer });
  const botSchema = z.object({ bot: idSchema }).optional();
  const hashSchema = z.object({ hash: z.string() }).optional();
  const nextSeqSchema = z.object({ next_seq: integer });
  const sealSchema = jsonSchema.extend({ first_seq: integer, last_seq: integer });
  const localHeadSchema = z.object({ cut: integer, generation: integer, head: z.string().nullable() });
  const peerHeadSchema = z.object({ generation: integer, cut: integer, last_seq: integer, hash: z.string() });
  const newestSchema = z.object({ through: integer.nullable(), applied: integer.nullable(), seen: z.string().nullable() });
  const fileSchema = z.object({ file: z.string() });
  const lineSchema = z.object({ id: z.string(), seq: integer });
  const lookedSchema = z.object({ through: integer, down: integer, hit: integer }).optional();
  const childSchema = z.object({ child: z.string() });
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
    ? { head: version.value, source: version.legacy.source } : version.kind === "row" ? visibleRow(version.value as Message) : version.value);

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
    if (kind === "row") for (const item of found) item.version = visibleVersion(item.version);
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

  /** variants(scope, "row", rowId)[0]'s origin. A single version is read without its message. */
  function rowOrigin(scope: SyncScope, rowId: string): string | null {
    const found = all(originSchema, "SELECT json_extract(json, '$.origin') AS origin FROM sync_v2_frontier WHERE thread = ? AND kind = 'row' AND row_id = ? LIMIT 2", scope.threadId, rowId);
    return (found.length > 1 ? variants(scope, "row", rowId)[0]!.version.origin : found[0]?.origin) ?? null;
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

  function automatic(scope: SyncScope, item: SyncVariant, older?: SyncVariant): boolean {
    if (item.version.kind !== "head" || !item.version.baseStamp) return false;
    if (older && item.version.baseStamp === stamp(older.writerId, older.version.seq)) return older.version.value === item.version.value;
    const [seq, writer] = item.version.baseStamp.split(":");
    const base = get(optionalJson, "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?", scope.threadId, writer, Number(seq));
    return Boolean(base) && JSON.parse(base!.json).value === item.version.value;
  }

  // The head at down counts if hit is set. None above it through the last checked packet counts.
  function newestHead(scope: SyncScope, writer: string, what: "choice" | "join", floor: number, top: number): SyncVariant | undefined {
    if (top <= floor) return;
    // In a run of repeated ends the next head in the scan is the packet we would open by key.
    const counts = (head: SyncVariant, older?: SyncVariant) => what === "choice"
      ? !head.version.legacy && !automatic(scope, head, older)
      : older?.version.seq !== head.version.seq - 1 && Boolean(below(scope, writer, head.version.seq));
    const look = (from: number, to: number): SyncVariant | undefined => {
      if (from <= to) return;
      const heads = sql(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq <= ? AND seq > ?
        AND json_extract(json, '$.kind') = 'head' ORDER BY seq DESC`);
      let head: SyncVariant | undefined;
      for (const row of heads.iterate(scope.threadId, writer, from, to)) {
        const item: SyncVariant = { writerId: writer, version: JSON.parse(jsonSchema.parse(row).json) };
        if (head && counts(head, item)) return head;
        head = item;
      }
      return head && counts(head) ? head : undefined;
    };
    const saved = get(lookedSchema, "SELECT through, down, hit FROM sync_v2_looked WHERE thread = ? AND writer = ? AND what = ?", scope.threadId, writer, what);
    const known = saved && saved.through <= top && saved.through >= floor ? saved : undefined;
    let found = look(top, known?.through ?? floor);
    let looked = { through: top, down: found?.version.seq ?? floor, hit: Number(Boolean(found)) };
    if (!found && known?.hit) {
      looked = { ...known, through: top };
      if (known.down > floor) found = stamped(scope, stamp(writer, known.down));
    } else if (!found && known) {
      found = look(known.down, floor);
      looked = { through: top, down: found?.version.seq ?? Math.min(known.down, floor), hit: Number(Boolean(found)) };
    }
    if (!isDeepStrictEqual(looked, saved)) {
      sql(`INSERT INTO sync_v2_looked VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(thread, writer, what)
        DO UPDATE SET through = excluded.through, down = excluded.down, hit = excluded.hit WHERE through <= excluded.through`)
        .run(scope.threadId, writer, what, looked.through, looked.down, looked.hit);
    }
    return found;
  }

  function below(scope: SyncScope, writer: string, seq: number): string | null | undefined {
    const row = seq > 1 ? stamped(scope, stamp(writer, seq - 1)).version : undefined;
    if (row?.kind !== "row" || !row.baseStamp) return undefined;
    const parent = z.string().nullish().parse(rowSchema.parse(row.value).parentId);
    return parent === rowSchema.parse(stamped(scope, row.baseStamp).version.value).parentId ? undefined : parent;
  }

  // Only advance a continuous record. An older version can have written packets in between.
  function notePacket(scope: SyncScope, writer: string, packet: SyncPacket): void {
    const { threadId } = scope;
    const { seq } = packet;
    if (seq === 1) sql(`INSERT OR IGNORE INTO sync_v2_looked VALUES (?1, ?2, 'choice', 0, 0, 0), (?1, ?2, 'join', 0, 0, 0)`).run(threadId, writer);
    const picked = packet.kind === "head" && !packet.legacy && !automatic(scope, { writerId: writer, version: packet });
    const joined = packet.kind === "head" && below(scope, writer, seq);
    sql(`UPDATE sync_v2_looked SET through = ?3,
      down = CASE WHEN (CASE what WHEN 'choice' THEN ?4 ELSE ?5 END) THEN ?3 ELSE down END,
      hit = hit OR (CASE what WHEN 'choice' THEN ?4 ELSE ?5 END)
      WHERE thread = ?1 AND writer = ?2 AND through = ?3 - 1`).run(threadId, writer, seq, Number(picked), Number(Boolean(joined)));
  }

  function needsHeadLook(scope: SyncScope): boolean {
    return Boolean(sql(`SELECT 1 FROM sync_v2_progress p WHERE p.thread = ? AND
      (SELECT COUNT(*) FROM sync_v2_looked l WHERE l.thread = p.thread AND l.writer = p.writer
        AND l.through = p.seq AND (l.hit OR l.down = 0)) < 2 LIMIT 1`).get(scope.threadId));
  }

  // One writer extending its own end needs no comparison until the waiting rows are on screen.
  function mayFork(scope: SyncScope): boolean {
    const heads = kept(scope, "head", "").filter((item) => !item.version.legacy);
    if (new Set(heads.map((item) => item.version.value)).size > 1) return true;
    const first = sql("SELECT writer FROM sync_v2_packets WHERE thread = ? AND applied = 0 ORDER BY writer LIMIT 1").get(scope.threadId);
    if (!first) return false;
    return heads.some((item) => item.writerId !== first.writer)
      || Boolean(sql("SELECT 1 FROM sync_v2_packets WHERE thread = ? AND applied = 0 AND writer > ? LIMIT 1").get(scope.threadId, first.writer));
  }

  // A database last used by an older build has no record of the choices it already applied.
  function lookHeads(scope: SyncScope): void {
    for (const [writer, seq] of Object.entries(seen(scope.threadId))) {
      newestHead(scope, writer, "choice", 0, seq);
      newestHead(scope, writer, "join", 0, seq);
    }
  }

  // A head that restates its base head carries no choice, so the pick is made as if it were never written.
  function choiceHeads(scope: SyncScope, native: SyncVariant[]): SyncVariant[] {
    // Progress moves only after a version applies, so the head being applied is found in the frontier.
    const found = native.filter((item) => !automatic(scope, item));
    for (const progress of all(writerSeqSchema, "SELECT writer, seq FROM sync_v2_progress WHERE thread = ?", scope.threadId)) {
      if (found.some((item) => item.writerId === progress.writer)) continue;
      // a head another found head has seen drops out below, so older packets are not read
      const floor = Math.max(0, ...found.map((item) => item.version.seen[progress.writer] ?? 0));
      const item = newestHead(scope, progress.writer, "choice", floor, progress.seq);
      if (item) found.push(item);
    }
    const joins = new Map(found.length > 1 ? found.map((item) => [item, joinedOn(scope, item)]) : []);
    return found.filter((item) => {
      const on = joins.get(item);
      return !found.some((other) => other !== item && (saw(other.version, item.writerId, item.version.seq)
        || (on && !joins.get(other) && other.version.value !== on.version.rowId && saw(other.version, on.writerId, on.version.seq))));
    });
  }

  /** The end a PC put the rows of its last choice below by itself: who had seen that end and chose another has answered this choice too. */
  function joinedOn(scope: SyncScope, { writerId: writer, version }: SyncVariant): SyncVariant | undefined {
    // A packet that only waits can build on one that is not here; the one being applied is in the frontier already.
    const { n: newest } = get(countSchema, `SELECT MAX(COALESCE((SELECT seq FROM sync_v2_progress WHERE thread = ?1 AND writer = ?2), 0),
      COALESCE((SELECT MAX(seq) FROM sync_v2_frontier WHERE thread = ?1 AND kind = 'head' AND row_id = '' AND writer = ?2), 0)) AS n`, scope.threadId, writer);
    const head = newestHead(scope, writer, "join", version.seq - 1, newest);
    return head && kept(scope, "row", below(scope, writer, head.version.seq)!)[0];
  }

  function previewVersion(version: SyncVersion): SyncVersion {
    if (version.kind !== "row") return version;
    // SAFETY: validateVersion checks the message envelope before this projection.
    return { ...version, value: withoutOtherPc(redactToolMessage(version.value as Message)) };
  }

  function chatValue(scope: SyncScope, choices: SyncVariant[]): unknown {
    const first = choices[0].version;
    if (choices.length === 1 || first.kind !== "row" || first.legacy) return visibleVersion(first).value;
    return mergeChoices(choices, stamp => {
      const base = previewVersion(stamped(scope, stamp).version);
      return base.kind === "row" ? visibleRow(base.value as Message) : undefined;
    });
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
    const next = version.kind === "row" ? kept(scope, "row", version.rowId) : variants(scope, version.kind, version.rowId);
    const selected = chatValue(scope, next);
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
      const row = selected as Message;
      result.rowsTouched += applySyncedRows(scope.threadId, [row], undefined, database!);
    }
    if (version.kind === "head" && !options.staged) result.rowsTouched += applySyncedRows(scope.threadId, [], z.string().nullable().parse(selected), database!);
    if (options.staged && writer === writerId && !version.legacy) return;
    sql("INSERT INTO sync_v2_changes(thread, kind, row_id, json, conflict) VALUES (?, ?, ?, ?, ?)")
      .run(scope.threadId, version.kind, version.rowId, JSON.stringify(selected), Number(conflict));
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

  /** The version a stamp names. */
  function stamped(scope: SyncScope, baseStamp: string): SyncVariant {
    const [seq, writer] = baseStamp.split(":");
    const packet: SyncPacket = JSON.parse(get(jsonSchema, "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?", scope.threadId, writer, Number(seq)).json);
    return { writerId: writer, version: packet.kind === "fragment" ? assemble(scope.threadId, writer, packet) : packet };
  }

  // A join by an older PC moves the question but leaves its send position above the preceding answer.
  function movedSend(scope: SyncScope, message: Message): SyncMutation | undefined {
    const { parentId, sentAfterId } = message;
    if (!message.sendId || sentAfterId === undefined || sentAfterId === parentId || sentAfterId?.startsWith("stream:") || message.role !== "user") return;
    const versions = variants(scope, "row", message.id);
    const current = versions[0]?.version;
    if (!current?.baseStamp || !isDeepStrictEqual(current.value, message)) return;
    let prior = current;
    do {
      if (!prior.baseStamp) return;
      prior = stamped(scope, prior.baseStamp).version;
      if (prior.kind !== "row") return;
    } while (rowSchema.parse(prior.value).parentId === parentId);
    for (const { version } of versions) {
      // SAFETY: These are validated versions of the same row.
      const other = version.value as Message;
      if (!isDeepStrictEqual({ ...other, parentId, sentAfterId }, message)) return;
    }
    return { kind: "row", value: { ...message, sentAfterId: parentId }, origin: current.origin };
  }

  function advance(scope: SyncScope, writer: string, packet: SyncPacket, result: SyncApplyResult): void {
    if (packet.kind !== "fragment") applyVersion(scope, writer, packet, result);
    else if (packet.value.index === packet.value.count - 1) applyVersion(scope, writer, assemble(scope.threadId, writer, packet), result);
    notePacket(scope, writer, packet);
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

  /** The head behind the end on screen: another PC's newer one can be known here before it shows. */
  function headBehind(scope: SyncScope, shown: string | null): SyncVariant | undefined {
    const heads = variants(scope, "head");
    const passed = new Set<string>();
    // one step back on every line at a time: the shown end can belong to any of them
    for (let items = heads; items.length;) {
      const found = items.find((item) => item.version.value === shown);
      if (found) return found;
      items = items.flatMap(({ version: { baseStamp } }) => {
        const [seq, writer]: string[] = baseStamp?.split(":") ?? [];
        if (!writer || passed.has(baseStamp!)) return [];
        passed.add(baseStamp!);
        const base = get(jsonSchema.optional(), "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?", scope.threadId, writer, Number(seq));
        return base ? [{ writerId: writer, version: JSON.parse(base.json) }] : [];
      });
    }
    // A join can retire the end still on screen without naming it as its base.
    if (shown) for (const [writer, seq] of Object.entries(seen(scope.threadId))) {
      const choice = newestHead(scope, writer, "choice", 0, seq);
      if (choice?.version.value === shown) return choice;
    }
    return heads[0];
  }

  // A turn before the rest of the chat lands still answers the last line shown before restart.
  function resumeBeside(scope: SyncScope, shown: string | null): void {
    const head = headBehind(scope, shown);
    if (head && head.version.value === shown) {
      beside.set(scope.threadId, { seen: { ...head.version.seen, [head.writerId]: head.version.seq }, heads: [head] });
    }
  }

  /** `shown` is the end a line written here was put below. */
  function commit(scope: SyncScope, mutations: Array<SyncMutation | SyncRecovery>, crash?: string, localWrite?: (db: DatabaseSync) => void, recovery = false, shown?: string | null): SyncApplyResult {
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
        const choices = mutation.kind === "head" ? undefined : kept(scope, mutation.kind, rowId);
        const turn = beside.get(scope.threadId);
        const current = mutation.kind === "head" && shown !== undefined
          ? turn?.heads.find(item => item.version.value === shown) ?? headBehind(scope, shown)
          : (choices ?? variants(scope, mutation.kind, rowId))[0];
        let origin: string | undefined;
        if (mutation.kind === "row" && choices) {
          const { reactions: _reactions, parentId: _parentId, ...content } = mutation.value;
          // SAFETY: A row frontier only contains values checked by validateVersion.
          const prior = current && chatValue(scope, choices) as Message;
          const { reactions: _priorReactions, parentId: _priorParentId, ...priorContent } = prior ?? {} as Message;
          const same = content.card?.requestId && priorContent.card?.requestId
            ? isDeepStrictEqual(wordsOrWork(content), wordsOrWork(priorContent))
            : isDeepStrictEqual(content, priorContent);
          origin = mutation.origin ?? (current && same ? current.version.origin : options.deviceId);
          if (prior && !recovery) mutation.value = recordChoices(mutation.value, prior, choices);
        }
        const version: SyncVersion = {
          seq, seen: recovery ? {} : { ...context }, kind: mutation.kind, rowId,
          baseStamp: !recovery && current ? stamp(current.writerId, current.version.seq) : null, value: mutation.value,
        };
        // A change during a turn only saw the path this turn started on. A deletion covers every line saved here.
        if (turn && !recovery && mutation.kind !== "delete") {
          if (mutation.kind === "head") turn.heads.unshift({ writerId, version });
          version.seen = { ...turn.seen, [writerId]: seq - 1 };
          // What this replaces can be newer than the turn.
          for (const old of choices ?? (current ? [current] : [])) for (const [writer, through] of Object.entries({ ...old.version.seen, [old.writerId]: old.version.seq })) {
            version.seen[writer] = Math.max(version.seen[writer] ?? 0, through);
          }
        }
        if (recovery && "legacy" in mutation) version.legacy = mutation.legacy;
        if (origin) version.origin = origin;
        validateVersion(version);
        const packets = packetsFor(version);
        for (const packet of packets) {
          const json = JSON.stringify(packet);
          sql("INSERT INTO sync_v2_packets(thread, writer, seq, json, hash, applied) VALUES (?, ?, ?, ?, ?, 1)").run(scope.threadId, writerId, packet.seq, json, hash(json));
          advance(scope, writerId, packet, result);
        }
        // an older name can still wait here for the end of the turn
        if (mutation.kind === "metadata") sql("UPDATE sync_v2_changes SET json = ? WHERE thread = ? AND kind = 'metadata'").run(JSON.stringify(mutation.value), scope.threadId);
        seq += packets.length;
        context[writerId] = seq - 1;
        // the next line saved in the same go is below this one
        if (mutation.kind === "head") shown = undefined;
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

  function ownDir(scope: SyncScope): string {
    scopeDir(scope);
    const ownerPath = join(scope.botSyncId, scope.threadId, writerId);
    const root = syncRoots(options.folder, "threads-v2").find((path) => existsSync(join(path, ownerPath, "head.json")))
      ?? syncWriteRoot(options.folder, "threads-v2", ownerPath);
    const dir = join(root, ownerPath);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Hands on applied updates of writers that left before their own files held them. */
  function relay(scope: SyncScope, gaps: SyncGap[]): void {
    const dir = ownDir(scope);
    for (const gap of gaps) {
      const last = takenAlong(scope, gap);
      for (let next = gap.first; next <= last;) next = relayFile(scope, dir, gap.writer, next, last) + 1;
    }
  }

  /** How far messages in the folder take a gap along: one that stands on a row in it takes all it had seen, for it lands with no less.
   *  A name, a reaction or a pick lies on no path and goes with any message. */
  function takenAlong(scope: SyncScope, { writer, first, last }: SyncGap): number {
    const held = (one: string) => movedThrough.get(JSON.stringify([scope.threadId, one]))?.held ?? 0;
    // the newest first: what stands on those knows the most
    const rows = new Map(all(lineSchema, `SELECT json_extract(json, '$.rowId') AS id, seq FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq BETWEEN ? AND ?
      AND json_extract(json, '$.baseStamp') IS NULL AND (json_extract(json, '$.kind') = 'row' OR json_extract(json, '$.value.index') = json_extract(json, '$.value.count') - 1) ORDER BY seq DESC`,
    scope.threadId, writer, first, last).map(({ id, seq }): [string, number] => [id, seq]));
    if (!rows.size || last < held(writer) || deletion(scope).deleted) return last;
    // while the chat ends on a row nobody wrote below, what was written elsewhere after it waits too
    const end = rows.get(String(variants(scope, "head")[0]?.version.value)) ?? Infinity;
    let through = 0;
    const below = new Set(rows.keys());
    for (const id of below) {
      for (const { child } of all(childSchema, "SELECT id AS child FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ?", scope.threadId, id)) {
        if (rows.has(child)) continue;
        below.add(child);
        // what the row knew when it was written: a later move or reaction is no message
        let made: SyncVariant | undefined = kept(scope, "row", child)[0];
        while (made?.version.baseStamp) made = stamped(scope, made.version.baseStamp);
        const knew = made && made.version.seq <= held(made.writerId) ? made.version.seen[writer] ?? 0 : 0;
        if (knew < end) through = Math.max(through, knew);
        if (through >= last) return last;
      }
    }
    return through;
  }

  /** The updates the folder's messages build on, by writer. What a writer knows only grows, so its newest message there speaks for all:
   *  an end of the chat put on the new row (or its last piece) just before it. Any other end only picks among rows that were there. */
  function named(scope: SyncScope, held: NonNullable<SyncApplyResult["held"]>, published: boolean): SyncSeen {
    const result: SyncSeen = {};
    const name = (writer: string, seq: number) => {
      if (writer !== writerId) result[writer] = Math.max(result[writer] ?? 0, seq);
    };
    const read = (writer: string, through: string, ...last: number[]) => {
      const key = JSON.stringify([scope.threadId, writer]);
      const known = movedThrough.get(key);
      const row = get(newestSchema, `SELECT ${through} AS through, (SELECT seq FROM sync_v2_progress WHERE thread = ?1 AND writer = ?2) AS applied,
        (SELECT json_extract(json, '$.seen') FROM sync_v2_packets WHERE thread = ?1 AND writer = ?2 AND seq > ?3 AND seq <= ${through}
          AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.seen') != '{}'
          AND EXISTS (SELECT 1 FROM sync_v2_packets line WHERE line.thread = ?1 AND line.writer = ?2 AND line.seq = sync_v2_packets.seq - 1
            AND json_extract(line.json, '$.baseStamp') IS NULL AND json_extract(line.json, '$.rowId') = json_extract(sync_v2_packets.json, '$.value')) ORDER BY seq DESC LIMIT 1) AS seen`, scope.threadId, writer, known?.through ?? 0, ...last);
      const seen = row.seen ?? known?.seen ?? null;
      if (seen) for (const [named, seq] of Object.entries(seenSchema.parse(JSON.parse(seen)))) name(named, seq);
      movedThrough.set(key, { through: Math.min(row.through ?? 0, row.applied ?? 0), seen, held: row.through ?? 0 });
      return row.through ?? 0;
    };
    for (const [writer, ranges] of Object.entries(held)) {
      if (writer === writerId) continue;
      const last = Math.max(...ranges.map((range) => range[1]));
      name(writer, last);
      read(writer, "?4", last);
    }
    if (published) held[writerId] = [[1, read(writerId, "(SELECT json_extract(head, '$.lastSeq') FROM sync_v2_threads WHERE thread = ?1)")]];
    return result;
  }

  /** Fills one file from `first` and returns the last update in it. */
  function relayFile(scope: SyncScope, dir: string, writer: string, first: number, last: number): number {
    const versions: string[] = [];
    const hashes: string[] = [];
    let size = 0;
    fill: while (first + versions.length <= last) {
      const page = all(seqJsonSchema.extend({ hash: z.string() }),
        "SELECT seq, json, hash FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq >= ? AND seq <= ? AND applied = 1 ORDER BY seq LIMIT 128", scope.threadId, writer, first + versions.length, last);
      if (page[0]?.seq !== first + versions.length) break;
      for (const row of page) {
        if (row.seq !== first + versions.length) break fill;
        size += Buffer.byteLength(row.json) + row.hash.length + 4;
        if (versions.length && size > headBytes) break fill;
        versions.push(row.json);
        hashes.push(row.hash);
      }
    }
    if (!versions.length) return last;
    const through = first + versions.length - 1;
    const path = join(dir, `from-${writer}-${first}-${through}.json.gz`);
    if (!existsSync(path)) durableFile(path, gzipSync(`{"v":1,"threadId":${JSON.stringify(scope.threadId)},"writerId":${JSON.stringify(writer)},"versions":[${versions.join(",")}],"hashes":${JSON.stringify(hashes)}}`), true);
    return through;
  }

  function flush(scope: SyncScope, crash?: SealCrash, through?: number): SyncFlushResult {
    const dir = ownDir(scope);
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
      const own = JSON.stringify([scope.threadId, writerId]);
      movedThrough.set(own, { through: 0, seen: null, ...movedThrough.get(own), held: lastSeq });
      const segments = get(countSchema, "SELECT COUNT(*) AS n FROM sync_v2_seals WHERE thread = ?", scope.threadId).n;
      return { bytesWritten, headBytes: bytes.length, segments, sealedThrough: state.cut };
    }
  }

  function storeValidatedPackets(
    scope: SyncScope,
    writer: string,
    entries: ReadonlyArray<{ packet: SyncPacket; quarantineBytes: Buffer; handedOn?: string }>,
    result: SyncApplyResult,
    afterInsert?: () => void,
    older = false,
  ): { ok: true; staged: number; duplicates: number } | { ok: false } {
    const prepared: { seq: number; json: string; wireHash: string }[] = [];
    let conflicted = false;
    let staged = 0;
    let duplicates = 0;
    withMessageTransaction(() => {
      for (const { packet, quarantineBytes, handedOn } of entries) {
        const known = get(hashSchema, "SELECT hash FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?", scope.threadId, writer, packet.seq);
        const wireHash = handedOn ?? hash(JSON.stringify(packet));
        if (known?.hash === wireHash) {
          duplicates++;
          continue;
        }
        if (known && handedOn) continue;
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

  function ingestRelay(scope: SyncScope, owner: string, path: string, result: SyncApplyResult): boolean {
    const name = basename(path);
    const [, writer, first, last] = SYNC_RELAY_FILE.exec(name)!;
    let entries: { packet: SyncPacket; quarantineBytes: Buffer; handedOn: string }[];
    try {
      // One update fills a file on its own when it is near the limit, so the wrapper gets room.
      const bytes = gunzipSync(readFileSync(path), { maxOutputLength: headBytes * 2 });
      const file = relaySchema.parse(JSON.parse(bytes.toString("utf8")));
      if (file.threadId !== scope.threadId || file.writerId !== writer || file.versions.length !== Number(last) - Number(first) + 1
        || file.hashes.length !== file.versions.length) throw new Error("Invalid hand-on range");
      entries = file.versions.map((packet: SyncPacket, index) => {
        const handedOn = file.hashes[index];
        if (packet.seq !== Number(first) + index) throw new Error("Invalid version sequence");
        validatePacket(packet, writer);
        // Only a row can be stored scrubbed, with a fingerprint its bytes no longer give.
        if (packet.kind !== "row" && hash(JSON.stringify(packet)) !== handedOn) throw new Error("Hand-on hash mismatch");
        return { packet, quarantineBytes: bytes, handedOn };
      });
    } catch {
      result.rejected++;
      return false;
    }
    if (!storeValidatedPackets(scope, writer, entries, result).ok) return false;
    sql("INSERT OR IGNORE INTO sync_v2_files VALUES (?, ?, ?)").run(scope.threadId, owner, name);
    return true;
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
  function localPackets(threadId: string, afterSeq = 0, limit = 128, maxBytes = Infinity): RawSyncPacket[] {
    threadIdSchema.parse(threadId);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error("Invalid packet range");
    const packets: RawSyncPacket[] = [];
    let size = 0;
    for (const row of sql("SELECT seq, json, hash FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ? ORDER BY seq LIMIT ?").iterate(threadId, writerId, afterSeq, limit)) {
      const { seq, json, hash } = localPacketSchema.parse(row);
      const bytes = Buffer.from(json, "utf8");
      size += bytes.length;
      if (packets.length && size > maxBytes) break;
      packets.push({ seq, hash, bytes: bytes.toString("base64") });
    }
    return packets;
  }

  const received = new Map<string, { first: number; last: number }>();
  let checkedGap: { key: string; gap: { first: number; last: number } | null } | undefined;

  /** The first missing run, skipping only absent packets when checking for more than a page. */
  function missingPackets(threadId: string, writer: string, after: number, through: number, skip = 0): { first: number; last: number } | null {
    let from = Math.max(after, seen(threadId)[writer] ?? 0) + 1;
    let first = from + skip;
    if (first > through) return null;
    const saved = (start: number, offset = 0) => get(seqSchema.optional(),
      "SELECT seq FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT 1 OFFSET ?",
      threadId, writer, start, through, offset)?.seq;
    const next = saved(from);
    if (next === undefined || next > first) return { first, last: next === undefined ? through : next - 1 };
    const run = received.get(`${threadId}:${writer}`);
    if (run && run.first <= next && next <= run.last) {
      from = run.last + 1;
      first += from - next;
      if (first > through) return null;
    }
    // total_changes sees this handle's writes, data_version the other handles' commits.
    const key = !database.isTransaction && JSON.stringify([threadId, writer, from, through, skip, totalChanges(), sql("PRAGMA data_version").get()]);
    if (key && checkedGap?.key === key) return checkedGap.gap;
    // Each saved packet at or before the candidate moves the missing update one place further.
    let end = through;
    while (first <= end) {
      const mid = first + Math.floor((end - first) / 2);
      const seq = saved(from, mid - first);
      if (seq === undefined || seq > mid) end = mid - 1;
      else {
        from = seq + 1;
        first = mid + 1;
      }
    }
    const following = first <= through ? saved(first) : undefined;
    const gap = first <= through ? { first, last: following === undefined ? through : following - 1 } : null;
    if (key) checkedGap = { key, gap };
    return gap;
  }

  /** Whether more than one page of a chat is here and can go in now: updates applied after `cursor` and waiting ones. */
  function piled(scope: SyncScope, cursor: number): boolean {
    const count = (query: string, ...params: SQLInputValue[]) => get(countSchema, `SELECT COUNT(*) AS n FROM (${query} LIMIT 129)`, scope.threadId, ...params).n;
    const applied = count("SELECT 1 FROM sync_v2_changes WHERE thread = ? AND cursor > ?", cursor);
    if (applied > 128 || applied + count("SELECT 1 FROM sync_v2_packets WHERE thread = ? AND applied = 0") <= 128) return applied > 128;
    const ready = emptyResult();
    drain(scope, ready, 129 - applied, () => {});
    return applied + ready.applied > 128;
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
    // Packet keys are permanent. Only remember a contiguous range once its transaction committed.
    if (!database.isTransaction) {
      const key = `${scope.threadId}:${writer}`;
      const run = received.get(key);
      const last = firstSeq + packets.length - 1;
      if (run && run.last + 1 >= firstSeq && last + 1 >= run.first) {
        run.first = Math.min(run.first, firstSeq);
        run.last = Math.max(run.last, last);
      } else received.set(key, { first: firstSeq, last });
    }
    for (const { packet } of decoded) {
      if (packet.baseStamp || (packet.kind === "fragment" ? packet.value.index !== packet.value.count - 1 : packet.kind !== "row")) continue;
      try {
        (result.joined ??= []).push(packet.kind === "fragment" ? assemble(scope.threadId, writer, packet) : packet);
      } catch {
        // an earlier piece is still on its way
      }
    }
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

  function drain(scope: SyncScope, result: SyncApplyResult, limit = Infinity, preview?: (version: SyncVersion) => void, accept?: (version: SyncVersion) => boolean): SyncSeen | undefined {
    // Seek past each writer on the pending index. DISTINCT would scan the whole backlog on every page.
    const writers: string[] = [];
    for (;;) {
      const next = get(writerSchema, "SELECT writer FROM sync_v2_packets WHERE thread = ? AND applied = 0 AND writer > ? ORDER BY writer",
        scope.threadId, writers.at(-1) ?? "");
      if (!next) break;
      writers.push(next.writer);
    }
    const progress = preview && seen(scope.threadId);
    const needed: SyncSeen = {};
    for (;;) {
      let advanced = 0;
      for (const writer of writers) {
        const context = progress ?? seen(scope.threadId);
        const start = (context[writer] ?? 0) + 1;
        const page = all(jsonSchema, "SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq >= ? ORDER BY seq LIMIT 128", scope.threadId, writer, start);
        let expected = start;
        const visit = () => {
          for (const row of page) {
            const packet: SyncPacket = JSON.parse(row.json);
            if (packet.seq !== expected) break;
            let blocked = false;
            for (const [peer, seq] of Object.entries(packet.seen)) {
              if ((context[peer] ?? 0) >= seq) continue;
              needed[peer] = Math.max(needed[peer] ?? 0, seq);
              blocked = true;
            }
            if (blocked) break;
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
            if (version && accept && !accept(version)) break;
            if (preview) {
              if (version) preview(version);
              result.applied++;
            } else {
              advance(scope, writer, packet, result);
              sql("UPDATE sync_v2_packets SET applied = 1 WHERE thread = ? AND writer = ? AND seq = ?").run(scope.threadId, writer, packet.seq);
            }
            context[writer] = packet.seq;
            expected++;
            advanced++;
            if (result.applied >= limit) break;
          }
        };
        if (preview) visit();
        else withMessageTransaction(visit);
        if (result.applied >= limit) {
          if (!preview) reconcilePendingHead(scope);
          return;
        }
      }
      if (!advanced) break;
    }
    if (!preview) reconcilePendingHead(scope);
    if (!result.applied && writers.length) return needed;
  }

  /** Record new lines now. The chat takes the new head, edits and deletions only after the turn. */
  function readBeside(scope: SyncScope, save: (rows: Message[]) => void): boolean {
    const { threadId } = scope;
    const turn = beside.get(threadId) ?? { seen: seen(threadId), heads: variants(scope, "head") };
    const rows = new Map<string, Message>();
    const stored = (id: string) => rows.has(id) || Boolean(sql("SELECT 1 FROM messages WHERE thread_id = ? AND id = ?").get(threadId, id));
    // A question awaiting the join can already have a reply to show.
    const known = (id: string) => stored(id) || Boolean(sql(`SELECT 1 FROM sync_v2_frontier
      WHERE thread = ? AND kind = 'row' AND row_id = ? AND json_extract(json, '$.value.role') = 'user'`).get(threadId, id));
    const result = emptyResult();
    withMessageTransaction(() => {
      drain(scope, result, 128, undefined, version => {
        if (version.legacy) return false;
        if (version.kind === "metadata") return true;
        if (version.kind === "head") return typeof version.value === "string" && known(version.value);
        if (version.kind !== "row") return false;
        // Leave edits in the change log without holding up later answers from this writer.
        if (stored(version.rowId)) return true;
        if (version.baseStamp) return false;
        // SAFETY: drain only visits complete, validated versions.
        const row = visibleRow(previewVersion(version).value as Message);
        if (!row.parentId || !known(row.parentId)) return false;
        // Two questions below one answer look like versions until their paths join.
        if (row.role === "user" && row.kind === "text" && sql(`SELECT 1 FROM messages WHERE thread_id = ?
          AND json_extract(json, '$.parentId') = ? AND role = 'user' AND kind = 'text'`).get(threadId, row.parentId)) return true;
        rows.set(row.id, row);
        return true;
      });
      if (rows.size) save([...rows.values()]);
    });
    if (result.applied) beside.set(threadId, turn);
    return result.applied === 128;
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
    const files = pullFiles(scope);
    let step = files.next();
    while (!step.done) step = files.next();
    return step.value;
  }

  function* pullFiles(scope: SyncScope): Generator<void, SyncApplyResult> {
    scopeDir(scope);
    const result = emptyResult();
    let before = totalChanges();
    const heads: { writer: string; path: string; relativePath: string; head: SyncHead; bytes: Buffer; canonical: boolean }[] = [];
    const segments: { writer: string; path: string; name: string }[] = [];
    const relays: { owner: string; path: string; holds: () => void }[] = [];
    const held: NonNullable<SyncApplyResult["held"]> = {};
    const holds = (writer: string, first: number, last: number) => (held[writer] ??= []).push([first, last]);
    let published = false;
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
        if (!entry.isDirectory() || !idSchema.safeParse(entry.name).success) continue;
        const writer = entry.name;
        if (writers.has(writer)) writersWithCopies.add(writer);
        writers.add(writer);
        const writerDir = join(dir, writer);
        for (const name of readdirSync(writerDir)) {
          const relayed = SYNC_RELAY_FILE.exec(name);
          if (relayed) {
            const relay = { owner: writer, path: join(writerDir, name), holds: () => holds(relayed[1], Number(relayed[2]), Number(relayed[3])) };
            if (writer === writerId) relay.holds();
            else if (relayed[1] !== writerId) relays.push(relay);
            continue;
          }
          if (writer === writerId) {
            published ||= name === "head.json";
            continue;
          }
          const segment = /^seg-([1-9]\d*)-([1-9]\d*)\.json\.gz$/.exec(name);
          if (!segment && !/^head(?: \([1-9]\d*\))?\.json$/.test(name) && !DRIVE_HEAD_COPY.test(name)) continue;
          const path = join(writerDir, name);
          present.add(path);
          if (segment) {
            holds(writer, Number(segment[1]), Number(segment[2]));
            segments.push({ writer, path, name });
            continue;
          }
          if (name !== "head.json") writersWithCopies.add(writer);
          try {
            const bytes = readHead(path, headBytes);
            const head = decodeThreadHead(bytes, scope, writer, headBytes);
            holds(writer, head.firstSeq, head.lastSeq);
            heads.push({ writer, path, relativePath: `${basename(root)}/${scope.botSyncId}/${scope.threadId}/${writer}/${name}`, head, bytes, canonical: name === "head.json" });
          } catch {
            result.rejected++;
            differing.push({ writer, path });
          }
        }
      }
    }
    const stored = new Set(all(fileSchema, "SELECT writer || '/' || name AS file FROM sync_v2_files WHERE thread = ?", scope.threadId).map(({ file }) => file));
    function ingestSegment({ writer, path, name }: typeof segments[number]): void {
      if (stored.has(`${writer}/${name}`)) {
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
      if (ingest(scope, writer, head, bytes, true, result)) {
        sql("INSERT OR IGNORE INTO sync_v2_files VALUES (?, ?, ?)").run(scope.threadId, writer, name);
        stored.add(`${writer}/${name}`);
      } else differing.push({ writer, path });
    }
    function* readSegments(copies: boolean) {
      for (const segment of segments) {
        if (writersWithCopies.has(segment.writer) !== copies) continue;
        const reading = !stored.has(`${segment.writer}/${segment.name}`);
        ingestSegment(segment);
        if (reading && options.staged) {
          result.sqlRowsTouched += totalChanges() - before;
          yield;
          before = totalChanges();
        }
      }
    }
    yield* readSegments(false);
    // A writer with copies gets its newest valid head before any overlapping segments.
    heads.sort((a, b) => b.head.generation - a.head.generation || Number(b.canonical) - Number(a.canonical) || a.path.localeCompare(b.path));
    for (const copy of heads) {
      const { writer, relativePath, head, bytes } = copy;
      if (ingest(scope, writer, head, bytes, false, result)) notePulledHead(result, relativePath, head, bytes);
      else rejected.push(copy);
    }
    yield* readSegments(true);
    // Last: where a writer's own files hold an update too, theirs is the one this PC keeps.
    for (const { owner, path, holds } of relays) if (stored.has(`${owner}/${basename(path)}`) || ingestRelay(scope, owner, path, result)) holds();
    // An older copy clears only while every peer file of the thread, in every root, agrees with stored packets.
    const settled = rejected.length > 0 && agrees(scope, present, [...differing,
      ...rejected.filter(({ head }) => !olderCopy(scope, head)), ...recorded.filter(({ writer, path }) => !segmentStored(scope, writer, path))]);
    for (const { relativePath, head, bytes } of rejected) notePulledHead(result, relativePath, head, bytes, settled ? { older: true } : { refused: true });
    if (!options.staged) drain(scope, result);
    result.sqlRowsTouched += totalChanges() - before;
    result.held = held;
    result.named = named(scope, held, published);
    return result;
  }

  function deletion(scope: SyncScope): Pick<SyncState, "deleted" | "deleteConflicts"> {
    scopeDir(scope);
    const deletes = variants(scope, "delete");
    const unseen = (row: { writer: string; seq: number }) => !deletes.some((deletion) => saw(deletion.version, row.writer, row.seq));
    const missed = deletes.length ? all(writerSeqSchema, "SELECT writer, seq FROM sync_v2_frontier WHERE thread = ? AND kind != 'delete'", scope.threadId).filter(unseen) : [];
    // SAFETY: Only row versions, which validateVersion checked, are read.
    const rowOf = (version: SyncVersion) => previewVersion(version).value as Message;
    // what PCs do by themselves never keeps a chat: they pick its end, mark its rows and add lines nobody wrote
    const keeps = ({ version }: SyncVariant): boolean => {
      if (version.kind !== "row") return version.kind !== "head";
      if (!version.baseStamp) return !addedByWink(rowOf(version));
      const base = stamped(scope, version.baseStamp);
      return !isDeepStrictEqual(wordsOrWork(rowOf(version)), wordsOrWork(rowOf(base.version))) || (unseen({ writer: base.writerId, seq: base.version.seq }) && keeps(base));
    };
    return { deleted: deletes.some((item) => !item.version.legacy) && !missed.some((row) => keeps(stamped(scope, stamp(row.writer, row.seq)))), deleteConflicts: missed.length };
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
      .map((row): SyncChange => {
        const change: SyncChange = { cursor: row.cursor, kind: row.kind, rowId: row.row_id, value: row.kind === "row" ? redactToolMessage(JSON.parse(row.json)) : JSON.parse(row.json), conflict: Boolean(row.conflict) };
        if (change.conflict && change.kind === "row" && isAskUserCard(change.value as Message)) change.choicesMerged = true;
        return change;
      });
  }

  function pendingDeletion(scope: SyncScope): SyncVersion | undefined {
    // A later write from the deleting PC can bring the chat back. Read only each writer's last waiting packet.
    const waiting = all(jsonSchema, `SELECT p.json FROM (
        SELECT writer, MAX(seq) AS last FROM sync_v2_packets WHERE thread = ? AND applied = 0 GROUP BY writer
      ) w CROSS JOIN sync_v2_packets p ON p.thread = ? AND p.writer = w.writer AND p.seq = w.last
      WHERE json_extract(p.json, '$.kind') = 'delete'`, scope.threadId, scope.threadId);
    if (!waiting.length) return;
    const here = Object.entries(seen(scope.threadId));
    return waiting.map(({ json }) => versionSchema.parse(JSON.parse(json)))
      .find((version) => !version.legacy && here.every(([writer, seq]) => saw(version, writer, seq)));
  }

  function applyPending(scope: SyncScope) {
    scopeDir(scope);
    const result = emptyResult();
    const needed = drain(scope, result, 128);
    if (!result.applied) beside.delete(scope.threadId);
    return { ...result, blocked: Boolean(needed), needed };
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

  function recoveryRows(scope: SyncScope, after = "", limit = 128): SyncChange[] {
    const rows = all(z.object({ row_id: z.string() }),
      "SELECT DISTINCT row_id FROM sync_v2_frontier WHERE thread = ? AND kind = 'row' AND row_id > ? ORDER BY row_id LIMIT ?",
      scope.threadId, after, limit);
    return rows.map(({ row_id }) => ({
      cursor: 0, kind: "row", rowId: row_id, value: chatValue(scope, kept(scope, "row", row_id)), conflict: false,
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
  return { writerId, commit, recover, flush, relay, pull, pullFiles, localPackets, missingPackets, piled, ingestLivePackets, state, deletion, movedSend, pendingDeletion, seen, variants, rowOrigin, automatic, choiceHeads, needsHeadLook, mayFork, lookHeads, changes, settledQuestions, resumeBeside, readBeside, applyPending, threads, recoveryRows, rebind };
}
