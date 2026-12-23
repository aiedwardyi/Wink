import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { readContextCompaction } from "../shared/context-compaction.ts";
import { isVoiceLine } from "../shared/live-call.ts";
import { answersQuestion, askStates, isAskUserCard } from "../shared/open-question.ts";
import { readMessage, rowToMessage } from "./message-db.ts";
import type { Message } from "./store.ts";
import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2, isConflictNotice } from "./thread-sync.ts";
import { noticesOnPath, pathHolds } from "./thread-sync-path.ts";
import type { createSyncEngine } from "./thread-sync-v2-engine.ts";
import type { SyncMerge, SyncMergeRow, SyncScope, SyncSplit, SyncUnseen, SyncVariant, SyncVersion } from "./thread-sync-v2.ts";

const JOIN_TURNS = 3;

const packetSchema = z.object({ seq: z.number(), value: z.unknown(), baseStamp: z.string().nullable().optional() });

interface PlacedRow { parent: string | null; notice: boolean; user: boolean }

const placed = `json_type(json, '$.parentId') IS NULL AS flat, json_extract(json, '$.parentId') AS parent, role = 'user' AS user,
  kind = 'activity' AND json_extract(json, '$.tool.name') IN (?, ?) AS notice`;
const noticeNames = [`error: ${CONFLICT_NOTICE}`, `error: ${CONFLICT_NOTICE_V2}`];

function placedRows(db: DatabaseSync, threadId: string): Map<string, PlacedRow> {
  const byId = new Map<string, PlacedRow>();
  let previous: string | null = null;
  // SAFETY: The projection selects a message's id and parentId TEXT and three 0/1 flags.
  for (const row of db.prepare(`SELECT id, ${placed} FROM messages WHERE thread_id = ? ORDER BY rowid`)
    .iterate(...noticeNames, threadId) as Iterable<{ id: string; parent: string | null; flat: number; notice: number; user: number }>) {
    byId.set(row.id, { parent: row.flat ? previous : row.parent, notice: row.notice === 1, user: row.user === 1 });
    previous = row.id;
  }
  return byId;
}

/** Which of `ends`, taken off the screen by the PCs, still hide a line a person wrote on this PC, and whether one has no notice on the path to `leaf`. A line left behind by a choice on another PC needs none, unless its notice was given. It climbs only to where the two lines meet. */
export function findUnseen(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, device: { writer: string; deviceId: string }, task: SyncScope, leaf: string | null, ends: Array<{ end: string; fresh: boolean }>): SyncUnseen {
  const { threadId } = task;
  const above = db.prepare(`SELECT ${placed}, (SELECT id FROM messages WHERE thread_id = m.thread_id AND rowid < m.rowid ORDER BY rowid DESC LIMIT 1) AS previous FROM messages m WHERE thread_id = ? AND id = ?`);
  let near = 20_000;
  let all: Map<string, PlacedRow> | undefined;
  const rowOf = (id: string): PlacedRow | undefined => {
    if (near-- <= 0) return (all ??= placedRows(db, threadId)).get(id);
    // SAFETY: The projection selects two nullable ids and three 0/1 flags.
    const row = above.get(...noticeNames, threadId, id) as { parent: string | null; previous: string | null; flat: number; notice: number; user: number } | undefined;
    return row && { parent: row.flat ? row.previous : row.parent, notice: row.notice === 1, user: row.user === 1 };
  };
  /** The rows of each line below the one they share, newest first. */
  const apart = (a: string | null, b: string | null) => {
    const sides = [a, b].map((id) => ({ at: id, seen: new Set<string>() }));
    let fork: string | null = null;
    while (!fork && sides.some((side) => side.at)) {
      for (const [index, side] of sides.entries()) {
        if (!side.at || fork) continue;
        if (sides[1 - index]!.seen.has(side.at)) fork = side.at;
        const known = side.seen.has(side.at);
        side.seen.add(side.at);
        side.at = known ? null : rowOf(side.at)?.parent ?? null;
      }
    }
    const [left, right] = sides.map(({ seen }) => {
      const ids = [...seen];
      return fork ? ids.slice(0, ids.indexOf(fork)) : ids;
    });
    return { fork, left: left!, right: right! };
  };
  const kept: string[] = [];
  let bare = false;
  for (const { end, fresh } of ends) {
    const { fork, left: branch, right: path } = apart(end, leaf);
    let lines = branch.filter((id) => {
      const row = rowOf(id)?.user ? readMessage(threadId, id) : undefined;
      return row && !isBotInitiated(row) && engine.variants(task, "row", id)[0]?.version.origin === device.deviceId;
    });
    if (!lines.length) continue;
    const shown = new Set(fork ? [...path, fork] : path);
    const noticed = [...shown].some((id) => rowOf(id)?.notice);
    const from = fresh && !noticed ? leftFor(db, engine, device, task, shown) : undefined;
    if (from) {
      const at = branch.indexOf(apart(from, end).fork ?? "");
      const after = new Set(branch.slice(0, at));
      if (at >= 0) lines = lines.filter((id) => after.has(id));
      if (!lines.length) continue;
    }
    kept.push(end);
    bare ||= !noticed;
  }
  return { ends: kept, bare };
}

/** The end a person left on another PC for the one `shown` here. */
function leftFor(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, device: { writer: string }, task: SyncScope, shown: ReadonlySet<string>): string | undefined {
  let head = engine.variants(task, "head")[0];
  while (head?.version.baseStamp) {
    const ref = parseStamp(head.version.baseStamp);
    const base = ref && readStoredVersion(db, task.threadId, ref.writer, ref.seq);
    const value = z.string().nullish().parse(base?.value);
    if (!base || !value) return undefined;
    if (shown.has(value)) {
      head = { writerId: ref.writer, version: base };
      continue;
    }
    const { writerId, version } = head;
    if (writerId === device.writer || movedRow(db, task.threadId, writerId, version.seq - 1)) return undefined;
    const row = readStoredVersion(db, task.threadId, writerId, version.seq - 1);
    // a late PC's first head of its own is its automatic choice
    return (row?.kind === "row" && row.rowId === version.value) || db.prepare(`SELECT 1 FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq < ?
      AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 1`).get(task.threadId, writerId, version.seq) ? value : undefined;
  }
  return undefined;
}

/** The row a PC put elsewhere by itself in this update. */
function movedRow(db: DatabaseSync, threadId: string, writer: string, seq: number): string | undefined {
  const row = readStoredVersion(db, threadId, writer, seq);
  const ref = row?.kind === "row" && row.baseStamp ? parseStamp(row.baseStamp) : undefined;
  const base = ref && readStoredVersion(db, threadId, ref.writer, ref.seq);
  // SAFETY: Stored row packet values are validated Message envelopes.
  return base && ((row!.value as Message).parentId ?? null) !== ((base.value as Message).parentId ?? null) ? row!.rowId : undefined;
}

/** The branch this PC last picked, once `main` hid it, with the reason it stays split if it can't join. It reads the whole chat, so only the sync worker calls it. */
export function findSplit(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, device: { writer: string; deviceId: string }, task: SyncScope, main: string, own: string, leaf: string | null): SyncSplit | undefined {
  const { writer, deviceId } = device;
  const picks = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ?
    AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 8`).all(task.threadId, writer);
  const pick = picks.map((row) => ({ writerId: writer, version: JSON.parse(String(row.json)) })).find((item) => !engine.automatic(task, item));
  const late = !picks.length;
  const tip = pick ? z.string().nullable().parse(pick.version.value) : late ? own : null;
  if (tip !== own || tip === main) return;
  const byId = placedRows(db, task.threadId);
  // Local conflict notices never sync, so a row under one belongs to the notice's parent.
  const parentOf = (id: string): string | null | undefined => {
    let parent = byId.get(id)?.parent ?? null;
    for (let hops = 0; parent !== null && hops <= byId.size; hops++) {
      const row = byId.get(parent);
      if (!row) return undefined;
      if (!row.notice) return parent;
      parent = row.parent;
    }
    return parent === null ? null : undefined;
  };
  const chain = (leaf: string): string[] | undefined => {
    const ids = [leaf];
    for (let parent = parentOf(leaf); parent !== null; parent = parentOf(parent)) {
      if (parent === undefined || ids.length > byId.size) return undefined;
      ids.push(parent);
    }
    return byId.has(leaf) ? ids.reverse() : undefined;
  };
  const trunk = chain(main);
  const branch = chain(tip);
  if (!trunk || !branch || trunk.includes(tip)) return;
  const fork = branch.findIndex((id, i) => id !== trunk[i]);
  if (trunk[fork] === undefined && !late) return;
  // rows this PC joined to the end before by itself go along to the new one
  const joined = picks.map((row) => packetSchema.parse(JSON.parse(String(row.json)))).filter((head) => head.value === tip)
    .map((head) => movedRow(db, task.threadId, writer, head.seq - 1)).find(Boolean);
  const at = Math.max(fork, joined ? branch.indexOf(joined) : 0);
  const read = (ids: string[]): Message[] => ids.map((id) => readMessage(task.threadId, id)!);
  const rows = read(branch.slice(at));
  const hidden = read(trunk.slice(fork));
  const kids = new Map<string | null | undefined, string[]>();
  for (const [id, { notice }] of byId) {
    if (notice) continue;
    const parent = parentOf(id);
    const siblings = kids.get(parent);
    if (siblings) siblings.push(id);
    else kids.set(parent, [id]);
  }
  // A PC with a head of its own never shows old-format lines that come in later, so only what the first such head had seen counts as seen.
  const known = late ? new Set(db.prepare(`WITH heads AS (SELECT writer, seq, json FROM sync_v2_packets
      WHERE thread = ?1 AND writer != ?2 AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL),
    seen AS (SELECT p.writer, (SELECT MIN(CASE writer WHEN p.writer THEN seq ELSE COALESCE(json_extract(json, '$.seen."' || p.writer || '"'), 0) END) FROM heads) AS through
      FROM sync_v2_progress p WHERE thread = ?1)
    SELECT DISTINCT json_extract(json, '$.rowId') AS id FROM sync_v2_packets JOIN seen USING (writer) WHERE thread = ?1
      AND (seq <= through OR (writer != ?2 AND (through IS NULL OR json_extract(json, '$.legacy') IS NULL)))`)
    .all(task.threadId, writer).map((row) => row.id)) : undefined;
  const mine = (id: string) => {
    if (known) return !known.has(id);
    const variants = engine.variants(task, "row", id);
    return variants.length === 1 && variants[0].writerId === writer && variants[0].version.origin === deviceId;
  };
  if (late && !rows.some((row) => mine(row.id))) return;
  const packet = (stamp: string) => {
    const [seq, writerId] = stamp.split(":");
    const row = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?").get(task.threadId, writerId, Number(seq));
    return row ? packetSchema.parse(JSON.parse(String(row.json))) : undefined;
  };
  const based = (stamp: string | null | undefined) => stamp ? packet(stamp)?.value : null;
  // An append bases its head on the new row's parent; an edit or a branch switch bases it on the old leaf.
  const appended = (id: string, parent: string | null) => {
    if (late) return !hidden.length || !db.prepare("SELECT 1 FROM sync_v2_snapshot WHERE thread = ? AND row_id = ?").get(task.threadId, hidden[0].id);
    let version = packet(`${engine.variants(task, "row", id)[0].version.seq}:${writer}`);
    while (version?.baseStamp) version = packet(version.baseStamp);
    const head = version && db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ?
      AND json_extract(json, '$.kind') = 'head' ORDER BY seq LIMIT 1`).get(task.threadId, writer, version.seq);
    const created = head ? packetSchema.parse(JSON.parse(String(head.json))) : undefined;
    return created?.value === id && based(created.baseStamp) === parent;
  };
  const edited = rows.some((row, i) => (kids.get(row.id)?.length ?? 0) !== (i < rows.length - 1 ? 1 : 0));
  const turns = rows.filter((row) => row.role === "user" && row.kind === "text" && !isVoiceLine(row) && !row.quick).length;
  const prompts = new Set(hidden.filter((row) => row.role === "user" && row.kind === "text").map((row) => row.text?.trim()).filter(Boolean));
  const duplicate = rows.some((row) => row.role === "user" && row.kind === "text" && row.text?.trim() && prompts.has(row.text.trim()));
  const pending = rows.slice(rows.findLastIndex((row) => row.role === "user" && row.kind === "text" && !isVoiceLine(row)) + 1);
  const final = pending.slice(pending.findLastIndex((row) => row.kind === "activity") + 1)
    .some((row) => row.role === "bot" && row.kind === "text" && row.text?.trim() && !row.summarized && !isVoiceLine(row));
  const reason = !rows.every((row) => mine(row.id)) ? "another writer"
    : edited || (!joined && !appended(rows[0].id, branch[at - 1] ?? null)) ? "edit or regenerate"
    : (pick && !joined && based(pick.version.baseStamp) !== parentOf(tip)) || (kids.get(parentOf(rows[0].id)) ?? []).some((id) => id !== rows[0].id && mine(id)) ? "branch switch"
    : turns > JOIN_TURNS ? `${turns} user turns` : undefined;
  const lateReason = rows.some((row) => row.kind === "compaction") ? "compaction"
    : duplicate ? "duplicate user text"
    : pending.some((row) => row.role === "bot") && !final ? "unfinished bot turn" : undefined;
  const longer = branch.length > trunk.length || (branch.length === trunk.length && rows.at(-1)!.at > hidden.at(-1)!.at);
  return {
    first: { ...rows[0], parentId: main }, tip, missed: hidden.filter((row) => row.kind === "text").length, reason, lateReason,
    noticed: noticesOnPath(db, task.threadId, leaf).length > 0, end: late ? longer ? tip : main : undefined,
  };
}

const fragmentPartSchema = z.object({
  kind: z.literal("fragment"),
  value: z.object({ firstSeq: z.number(), index: z.number(), count: z.number(), data: z.string() }),
});

function parseStamp(stamp: string): { seq: number; writer: string } | undefined {
  const at = stamp.indexOf(":");
  if (at <= 0) return undefined;
  const seq = Number(stamp.slice(0, at));
  return Number.isSafeInteger(seq) ? { seq, writer: stamp.slice(at + 1) } : undefined;
}

function readStoredVersion(db: DatabaseSync, threadId: string, writer: string, seq: number): SyncVersion | undefined {
  // SAFETY: sync_v2_packets.json is a NOT NULL TEXT column.
  const row = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?").get(threadId, writer, seq) as { json: string } | undefined;
  if (!row) return undefined;
  // SAFETY: Stored packets are validated before insert into sync_v2_packets.
  const parsed = JSON.parse(row.json) as SyncVersion | { kind: "fragment"; value: { firstSeq: number; index: number; count: number; data: string } };
  if (parsed.kind !== "fragment") return parsed;
  const part = fragmentPartSchema.parse(parsed).value;
  // SAFETY: Selects the NOT NULL json TEXT column for each fragment in sequence order.
  const rows = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq BETWEEN ? AND ? ORDER BY seq")
    .all(threadId, writer, part.firstSeq, part.firstSeq + part.count - 1) as Array<{ json: string }>;
  if (rows.length !== part.count) return undefined;
  const bytes = Buffer.concat(rows.map((entry) => Buffer.from(fragmentPartSchema.parse(JSON.parse(entry.json)).value.data, "base64")));
  // SAFETY: Fragment payloads encode a validated SyncVersion JSON object.
  return JSON.parse(bytes.toString("utf8")) as SyncVersion;
}

function mergedCompaction(row: Message, merged: Message[], positions: ReadonlyMap<string, number>, branch: ReadonlySet<string>) {
  const parsed = readContextCompaction({ value: row.compaction });
  if (parsed.status !== "valid") return row.compaction;
  const summary = parsed.value;
  const cut = positions.get(summary.coveredThroughId);
  if (!cut) return row.compaction;
  const inserted = merged.slice(0, cut).filter(item => !branch.has(item.id)).map(item => item.id);
  if (!inserted.length) return row.compaction;
  return { ...summary, uncoveredIds: [...new Set([...(summary.uncoveredIds ?? []), ...inserted])] };
}

function isBotInitiated(row: Message): boolean {
  return row.role === "bot" || Boolean(row.from) || Boolean(row.comm) || Boolean(row.origin);
}

function withoutParent(message: Message): Omit<Message, "parentId"> {
  const { parentId: _parentId, ...rest } = message;
  return rest;
}

function versionSaw(version: SyncVersion, writer: string, otherWriter: string, otherSeq: number): boolean {
  return (writer === otherWriter && version.seq >= otherSeq) || (version.seen[otherWriter] ?? 0) >= otherSeq;
}

/** What a run changes on its card. A row that differs in nothing else is the same card. */
function besideRun({ text: _text, routineRun, ...message }: Message) {
  return { ...withoutParent(message), runId: routineRun?.runId };
}

/** The card of a routine run that has ended, among versions of it that have not: a run never starts again. */
function endedRun(native: readonly SyncVariant[]): SyncVariant | undefined {
  // SAFETY: Frontier row values are validated Message envelopes.
  const cards = native.map((item) => ({ item, message: item.version.value as Message }));
  const ended = cards.filter(({ message }) => message.routineRun && !["queued", "running", "waiting"].includes(message.routineRun.status));
  const end = ended[0];
  if (!end || ended.length === cards.length || !cards.every(({ message }) => message.kind === "routine.run" && isDeepStrictEqual(besideRun(message), besideRun(end.message)))) return undefined;
  return ended.every(({ message }) => isDeepStrictEqual(withoutParent(message), withoutParent(end.message))) ? end.item : undefined;
}

/** Auto-merges row frontier conflicts where one writer changed only `parentId` and the other patched only content. */
export function findReparentConflictResolutions(
  db: DatabaseSync,
  engine: ReturnType<typeof createSyncEngine>,
  task: SyncScope,
  rowIds: readonly string[],
): Array<{ message: Message; origin?: string }> {
  if (!rowIds.length) return [];
  const resolved: Array<{ message: Message; origin?: string }> = [];
  for (const id of rowIds) {
    const native = engine.variants(task, "row", id).filter((item) => !item.version.legacy);
    if (native.length < 2) continue;
    const end = endedRun(native);
    const bare = end ? besideRun : withoutParent;
    const parentOnly: Array<{ item: SyncVariant; baseWriter: string; baseSeq: number; baseParent: string | null; targetParent: string | null }> = [];
    const others: SyncVariant[] = [];
    for (const item of native) {
      // SAFETY: Frontier row values are validated Message envelopes.
      const msg = item.version.value as Message;
      const targetParent = msg.parentId ?? null;
      let cur = item.version;
      let baseWriter: string | undefined;
      let baseSeq: number | undefined;
      let baseParent: string | null | undefined;
      const seen = new Set<string>();
      while (cur.baseStamp && !seen.has(cur.baseStamp)) {
        seen.add(cur.baseStamp);
        const ref = parseStamp(cur.baseStamp);
        if (!ref) break;
        const prior = readStoredVersion(db, task.threadId, ref.writer, ref.seq);
        if (!prior || prior.kind !== "row") break;
        // SAFETY: Stored row packet values are validated Message envelopes.
        const priorMsg = prior.value as Message;
        if (!isDeepStrictEqual(bare(msg), bare(priorMsg))) break;
        cur = prior;
        baseWriter = ref.writer;
        baseSeq = ref.seq;
        baseParent = priorMsg.parentId ?? null;
      }
      if (baseWriter !== undefined && baseSeq !== undefined && targetParent !== baseParent) {
        parentOnly.push({ item, baseWriter, baseSeq, baseParent: baseParent ?? null, targetParent });
      } else {
        others.push(item);
      }
    }
    if (!parentOnly.length || (!others.length && !end)) continue;
    // Content edits must agree on one content and keep the pre-reparent parentId from the common base.
    // SAFETY: Frontier row values are validated Message envelopes.
    const contentRef = (end ?? others[0]!).version.value as Message;
    // SAFETY: Frontier row values are validated Message envelopes.
    const sameContent = others.every((item) => isDeepStrictEqual(bare(item.version.value as Message), bare(contentRef)));
    if (!sameContent) continue;
    const compatible = parentOnly.every((entry) =>
      others.every((content) => {
        // SAFETY: Frontier row values are validated Message envelopes.
        const contentMsg = content.version.value as Message;
        return versionSaw(content.version, content.writerId, entry.baseWriter, entry.baseSeq)
          && (contentMsg.parentId ?? null) === entry.baseParent;
      }),
    );
    if (!compatible) continue;
    const picked = [...parentOnly].sort((a, b) => (a.item.writerId < b.item.writerId ? 1 : a.item.writerId > b.item.writerId ? -1 : b.item.version.seq - a.item.version.seq))[0]!;
    resolved.push({
      message: { ...contentRef, parentId: picked.targetParent },
      origin: (end ?? others[0]!).version.origin,
    });
  }
  return resolved;
}

/** Deterministically merges concurrent multi-PC bot/routine branches in `(at, id)` time order, keeping intentional edit and branch-switch forks intact. */
export function findConcurrentMerge(
  db: DatabaseSync,
  engine: ReturnType<typeof createSyncEngine>,
  device: { writer: string },
  task: SyncScope,
  main: string,
  others: readonly string[],
  own: string | null,
): SyncMerge | undefined {
  const candidates = [...new Set(others)].filter((id) => id && id !== main).sort();
  if (!candidates.length) return undefined;

  type RowEntry = { position: number; message: Message; flat: boolean; notice: boolean };
  const rowCache = new Map<string, RowEntry | null>();
  const rowStmt = db.prepare("SELECT rowid AS position, json, json_type(json, '$.parentId') IS NULL AS flat FROM messages WHERE thread_id = ? AND id = ?");
  const prevStmt = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1");
  const headQuery = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ?
    AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 8`);
  // What this PC brought from the old format is never merged by time, and another merge would hide it for good: it joins first.
  if (own && others.includes(own) && !headQuery.get(task.threadId, device.writer)) return undefined;
  const creationHeadStmt = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq > ?
    AND json_extract(json, '$.kind') = 'head' ORDER BY seq LIMIT 1`);
  const prevPacketStmt = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?");
  const childrenStmt = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ?");
  const childIds = db.prepare("SELECT id, kind FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ?");
  const rootChildrenStmt = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND json_type(json, '$.parentId') = 'null'");

  const readEntry = (id: string): RowEntry | null => {
    let cached = rowCache.get(id);
    if (cached !== undefined) return cached;
    // SAFETY: Selects rowid, stored Message JSON, and a 0/1 flag.
    const row = rowStmt.get(task.threadId, id) as { position: number; json: string; flat: number } | undefined;
    if (!row) {
      rowCache.set(id, null);
      return null;
    }
    const message = rowToMessage(row);
    cached = { position: row.position, message, flat: row.flat === 1, notice: isConflictNotice(message) };
    rowCache.set(id, cached);
    return cached;
  };

  const virtualParent = new Map<string, string | null>();
  const originalParent = new Map<string, string | null>();
  const touched = new Map<string, { message: Message; origin?: string }>();

  const rawParentOf = (id: string): string | null | undefined => {
    if (virtualParent.has(id)) return virtualParent.get(id)!;
    const entry = readEntry(id);
    if (!entry) return undefined;
    if (!entry.flat) return entry.message.parentId ?? null;
    // SAFETY: Selects id TEXT or undefined.
    const prior = prevStmt.get(task.threadId, entry.position) as { id: string } | undefined;
    return prior?.id ?? null;
  };

  const lift = (id: string | null): string | null | undefined => {
    const visited = new Set<string>();
    let cur = id;
    while (cur !== null) {
      if (visited.has(cur)) return undefined;
      visited.add(cur);
      const entry = readEntry(cur);
      if (!entry) return undefined;
      if (!entry.notice) return cur;
      const up = rawParentOf(cur);
      if (up === undefined) return undefined;
      cur = up;
    }
    return null;
  };

  const parentOf = (id: string): string | null | undefined => {
    const up = rawParentOf(id);
    return up === undefined ? undefined : lift(up);
  };

  const based = (stamp: string | null | undefined): string | null | undefined => {
    if (!stamp) return null;
    const ref = parseStamp(stamp);
    if (!ref) return undefined;
    const prior = readStoredVersion(db, task.threadId, ref.writer, ref.seq);
    if (!prior) return undefined;
    return z.string().nullable().parse(prior.value);
  };

  type Creation = { writer: string; version: SyncVersion };
  const creationCache = new Map<string, Creation | null>();
  const creationOf = (id: string): Creation | null => {
    if (creationCache.has(id)) return creationCache.get(id)!;
    const native = engine.variants(task, "row", id).filter((item) => !item.version.legacy);
    if (!native.length) {
      creationCache.set(id, null);
      return null;
    }
    let curWriter = native[0]!.writerId;
    let cur = native[0]!.version;
    const seen = new Set<string>();
    while (cur.baseStamp) {
      if (seen.has(cur.baseStamp)) {
        creationCache.set(id, null);
        return null;
      }
      seen.add(cur.baseStamp);
      const ref = parseStamp(cur.baseStamp);
      if (!ref) {
        creationCache.set(id, null);
        return null;
      }
      const prior = readStoredVersion(db, task.threadId, ref.writer, ref.seq);
      if (!prior) {
        creationCache.set(id, null);
        return null;
      }
      curWriter = ref.writer;
      cur = prior;
    }
    const found = cur.legacy ? null : { writer: curWriter, version: cur };
    creationCache.set(id, found);
    return found;
  };

  // SAFETY: creationOf follows the base stamps of validated row versions.
  const initialRow = (created: Creation) => created.version.value as Message;

  // An edit replaces the prompt on its creation head's old path, even if that prompt has since moved.
  const originalAppend = (row: Message): Creation | undefined => {
    const visited = new Set<string>();
    let created = creationOf(row.id);
    while (created && !visited.has(created.version.rowId)) {
      visited.add(created.version.rowId);
      const headRow = creationHeadStmt.get(task.threadId, created.writer, created.version.seq);
      if (!headRow) return;
      const head = packetSchema.parse(JSON.parse(String(headRow.json)));
      if (head.value !== created.version.rowId) return;
      const parent = initialRow(created).parentId ?? null;
      let id = based(head.baseStamp);
      if (id === parent) return created;
      if (row.role !== "user" || row.kind !== "text") return;
      let replaced: Creation | null = null;
      while (id && !visited.has(id)) {
        const previous = creationOf(id);
        if (!previous || !versionSaw(created.version, created.writer, previous.writer, previous.version.seq)) return;
        const message = initialRow(previous);
        if ((message.parentId ?? null) === parent) {
          if (message.role !== "user" || message.kind !== "text") return;
          replaced = previous;
          break;
        }
        visited.add(id);
        id = message.parentId;
      }
      created = replaced;
    }
  };

  const concurrentCreations = (a: { writer: string; version: SyncVersion }, b: { writer: string; version: SyncVersion }): boolean =>
    a.writer !== b.writer
    && !versionSaw(a.version, a.writer, b.writer, b.version.seq)
    && !versionSaw(b.version, b.writer, a.writer, a.version.seq);

  const frontierHeads = engine.variants(task, "head").filter((item) => !item.version.legacy);
  const writerForHead = (headId: string): string | undefined => {
    const match = frontierHeads.find((item) => item.version.value === headId);
    if (match) return match.writerId;
    if (headId === own) return device.writer;
    return creationOf(headId)?.writer;
  };

  const isAncestor = (ancestor: string, descendant: string): boolean => {
    const fast = pathHolds(db, task.threadId, descendant, new Set([ancestor]));
    if (fast !== undefined) return fast;
    const visited = new Set<string>();
    for (let cur: string | null | undefined = descendant; cur && !visited.has(cur); cur = parentOf(cur)) {
      if (cur === ancestor) return true;
      visited.add(cur);
    }
    return false;
  };

  const isManualSwitch = (headId: string, chainSet: ReadonlySet<string>): boolean => {
    const headWriter = writerForHead(headId);
    if (!headWriter) return true;
    // SAFETY: Selects sync_v2_packets.json TEXT rows for head packets.
    const picks = headQuery.all(task.threadId, headWriter) as Array<{ json: string }>;
    // SAFETY: Stored head packets are validated SyncVersion JSON objects.
    const pick = picks.map((row) => ({ writerId: headWriter, version: JSON.parse(row.json) as SyncVersion })).find((item) => !engine.automatic(task, item));
    if (!pick || pick.version.value !== headId) return false;
    const baseHead = based(pick.version.baseStamp);
    if (baseHead === null || baseHead === undefined) return false;
    if (chainSet.has(baseHead) || isAncestor(baseHead, headId)) return false;
    // A head-only commit jumping off-chain is setActiveLeaf; a row-paired commit below a concurrent fork is an edit inside that branch.
    // SAFETY: Selects sync_v2_packets.json TEXT or undefined.
    const priorRow = prevPacketStmt.get(task.threadId, headWriter, pick.version.seq - 1) as { json: string } | undefined;
    // SAFETY: Stored packets are validated JSON objects with kind and rowId fields.
    const pairedRow = priorRow ? JSON.parse(priorRow.json) as { kind?: string; rowId?: string } : undefined;
    return !(pairedRow?.kind === "row" && pairedRow.rowId === headId);
  };

  const originOf = (id: string): string | undefined => engine.variants(task, "row", id)[0]?.version.origin;

  const move = (row: Message, parent: string | null, answersCard = row.answersCard, compaction = row.compaction) => {
    const old = parentOf(row.id);
    if (old === undefined || (old === parent && answersCard === row.answersCard && compaction === row.compaction)) return;
    if (!originalParent.has(row.id)) originalParent.set(row.id, old);
    virtualParent.set(row.id, parent);
    const message = { ...row, parentId: parent };
    if (answersCard !== undefined) message.answersCard = answersCard;
    if (compaction !== undefined) message.compaction = compaction;
    touched.set(row.id, { message, origin: originOf(row.id) });
  };

  const findFork = (headA: string, headB: string) => {
    const chainA: string[] = [];
    const chainB: string[] = [];
    const indexA = new Map<string, number>();
    const indexB = new Map<string, number>();
    let curA: string | null = headA;
    let curB: string | null = headB;
    let fork: string | null = null;
    while (curA !== null || curB !== null) {
      if (curA !== null) {
        if (indexB.has(curA)) { fork = curA; break; }
        if (indexA.has(curA)) return undefined;
        indexA.set(curA, chainA.length);
        chainA.push(curA);
        const up = parentOf(curA);
        if (up === undefined) return undefined;
        curA = up;
      }
      if (curB !== null) {
        if (indexA.has(curB)) { fork = curB; break; }
        if (indexB.has(curB)) return undefined;
        indexB.set(curB, chainB.length);
        chainB.push(curB);
        const up = parentOf(curB);
        if (up === undefined) return undefined;
        curB = up;
      }
    }
    const idsA = (fork === null ? chainA : chainA.slice(0, indexA.get(fork))).reverse();
    const idsB = (fork === null ? chainB : chainB.slice(0, indexB.get(fork))).reverse();
    const setA = new Set(idsA);
    const setB = new Set(idsB);
    if (fork !== null) {
      setA.add(fork);
      setB.add(fork);
    }
    return {
      fork,
      branchA: idsA.map((id) => touched.get(id)?.message ?? readEntry(id)!.message),
      branchB: idsB.map((id) => touched.get(id)?.message ?? readEntry(id)!.message),
      setA,
      setB,
    };
  };

  let currentTip = lift(main);
  if (!currentTip) return undefined;
  let mergedAny = false;

  for (const rawOther of candidates) {
    const other = lift(rawOther);
    if (!other || other === currentTip) continue;
    const split = findFork(currentTip, other);
    if (!split || !split.branchA.length || !split.branchB.length) continue;
    const firstA = split.branchA[0]!;
    const firstB = split.branchB[0]!;
    const separateAnswers = firstA.answersCard && firstB.answersCard && firstA.answersCard !== firstB.answersCard;
    if (!isBotInitiated(firstA) && !isBotInitiated(firstB) && !separateAnswers) continue;
    const createdA = originalAppend(firstA);
    const createdB = originalAppend(firstB);
    if (!createdA || !createdB) continue;
    if ((!mergedAny && isManualSwitch(currentTip, split.setA)) || isManualSwitch(other, split.setB)) continue;
    const lateEdit = split.setB.has(createdA.version.rowId) ? firstA : split.setA.has(createdB.version.rowId) ? firstB : undefined;
    if (lateEdit) {
      const source = lateEdit === firstA ? createdA : createdB;
      const parent = parentOf(source.version.rowId);
      if (parent && parent !== split.fork && !isAncestor(lateEdit.id, parent)) {
        move(lateEdit, parent);
        currentTip = lateEdit === firstA ? currentTip : other;
        mergedAny = true;
      }
      continue;
    }
    if (!concurrentCreations(createdA, createdB)) continue;

    const answers = new Map<string, string>();
    if (split.branchA.some(isAskUserCard) || split.branchB.some(isAskUserCard)) {
      let prefix: Message[] | undefined;
      for (const branch of [split.branchA, split.branchB]) {
        const replies = branch.filter((row) => answersQuestion(row) && row.answersCard === undefined);
        if (!replies.length) continue;
        for (const reply of replies) answers.set(reply.id, "");
        if (!prefix) {
          prefix = [];
          const visited = new Set<string>();
          for (let id = split.fork; id && !visited.has(id); id = parentOf(id) ?? null) {
            visited.add(id);
            prefix.push(touched.get(id)?.message ?? readEntry(id)!.message);
          }
          prefix.reverse();
        }
        const saw = (reply: Message, card: Message) => {
          const sent = creationOf(reply.id);
          const asked = creationOf(card.id);
          return !sent || !asked || versionSaw(sent.version, sent.writer, asked.writer, asked.version.seq);
        };
        for (const [card, state] of askStates([...prefix, ...branch], undefined, undefined, false, saw)) {
          if (state.state === "answered" && state.by) answers.set(state.by.id, card.id);
        }
      }
    }

    const merged: Message[] = [];
    let i = 0;
    let j = 0;
    while (i < split.branchA.length && j < split.branchB.length) {
      const a = split.branchA[i]!;
      const b = split.branchB[j]!;
      if (a.at < b.at || (a.at === b.at && a.id < b.id)) {
        merged.push(a);
        i++;
      } else {
        merged.push(b);
        j++;
      }
    }
    while (i < split.branchA.length) merged.push(split.branchA[i++]!);
    while (j < split.branchB.length) merged.push(split.branchB[j++]!);

    const positions = new Map(merged.map((row, index) => [row.id, index]));
    const compactionAt = (row: Message, index: number) => row.kind === "compaction"
      ? mergedCompaction(row, merged, positions, split.setA.has(merged[index]!.id) ? split.setA : split.setB)
      : row.compaction;
    for (let k = 0; k < merged.length; k++) {
      const row = merged[k]!;
      const expected = k === 0 ? split.fork : merged[k - 1]!.id;
      const currentParent = parentOf(row.id);
      move(row, expected, answers.get(row.id), compactionAt(row, k));
      if (currentParent === undefined || currentParent === expected) continue;

      // Keep intentional edit/retry siblings sharing the same parentId so version switching stays intact.
      const createdRow = creationOf(row.id);
      if (createdRow) {
        // A version written on this PC can hang under a notice of its own below that parent.
        const parents = new Set([currentParent]);
        for (const parent of parents) {
          // SAFETY: Both statements select the messages.json TEXT column.
          const rawSiblings = (parent === null
            ? rootChildrenStmt.all(task.threadId)
            : childrenStmt.all(task.threadId, parent)) as Array<{ json: string }>;
          for (const sibRow of rawSiblings) {
            const sib = rowToMessage(sibRow);
            if (isConflictNotice(sib)) {
              parents.add(sib.id);
              continue;
            }
            if (sib.id === row.id || positions.has(sib.id) || sib.role !== row.role) continue;
            const sibParent = parentOf(sib.id);
            if (sibParent !== currentParent) continue;
            const createdSib = creationOf(sib.id);
            if (!createdSib || concurrentCreations(createdRow, createdSib)) continue;
            move(sib, expected, sib.answersCard, compactionAt(sib, k));
            positions.set(sib.id, k);
          }
        }
      }
    }
    // An inactive edit inherits the merged prefix up to the point where it branches off.
    for (const [parent, index] of positions) {
      for (const child of childIds.iterate(task.threadId, parent)) {
        const id = String(child.id);
        if (positions.has(id)) continue;
        positions.set(id, index);
        if (child.kind !== "compaction") continue;
        const row = touched.get(id)?.message ?? readEntry(id)!.message;
        // the other PCs know its parent without this PC's notices
        move(row, lift(parent) ?? null, row.answersCard, compactionAt(row, index));
      }
    }
    currentTip = merged.at(-1)!.id;
    mergedAny = true;
  }

  if (!mergedAny) return undefined;
  const rows: SyncMergeRow[] = [];
  for (const [id, entry] of touched) {
    const oldParent = originalParent.get(id) ?? null;
    const original = readEntry(id)!.message;
    if ((entry.message.parentId ?? null) === oldParent && entry.message.answersCard === original.answersCard && entry.message.compaction === original.compaction) continue;
    rows.push({ message: entry.message, oldParent, origin: entry.origin });
  }
  if (!rows.length && currentTip === main) return undefined;
  return { rows, tip: currentTip };
}
