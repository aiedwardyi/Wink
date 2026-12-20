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
import type { SyncMerge, SyncMergeRow, SyncScope, SyncSplit, SyncVariant, SyncVersion } from "./thread-sync-v2.ts";

const JOIN_TURNS = 3;

const packetSchema = z.object({ seq: z.number(), value: z.unknown(), baseStamp: z.string().nullable().optional() });

/** The branch this PC last picked, once `main` hid it, with the reason it stays split if it can't join. It reads the whole chat, so only the sync worker calls it. */
export function findSplit(db: DatabaseSync, engine: ReturnType<typeof createSyncEngine>, device: { writer: string; deviceId: string }, task: SyncScope, main: string, own: string, leaf: string | null): SyncSplit | undefined {
  const { writer, deviceId } = device;
  const picks = db.prepare(`SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ?
    AND json_extract(json, '$.kind') = 'head' AND json_extract(json, '$.legacy') IS NULL ORDER BY seq DESC LIMIT 8`).all(task.threadId, writer);
  const pick = picks.map((row) => ({ writerId: writer, version: JSON.parse(String(row.json)) })).find((item) => !engine.automatic(task, item));
  const tip = pick ? z.string().nullable().parse(pick.version.value) : null;
  if (!pick || tip !== own || tip === main) return;
  const byId = new Map<string, { parent: string | null; notice: boolean }>();
  let previous: string | null = null;
  // SAFETY: The projection selects a message's id and parentId TEXT and two 0/1 flags.
  for (const row of db.prepare(`SELECT id, json_extract(json, '$.parentId') AS parent, json_type(json, '$.parentId') IS NULL AS flat,
    kind = 'activity' AND json_extract(json, '$.tool.name') IN (?, ?) AS notice FROM messages WHERE thread_id = ? ORDER BY rowid`)
    .iterate(`error: ${CONFLICT_NOTICE}`, `error: ${CONFLICT_NOTICE_V2}`, task.threadId) as Iterable<{ id: string; parent: string | null; flat: number; notice: number }>) {
    byId.set(row.id, { parent: row.flat ? previous : row.parent, notice: row.notice === 1 });
    previous = row.id;
  }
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
  const at = branch.findIndex((id, i) => id !== trunk[i]);
  if (trunk[at] === undefined) return;
  const read = (ids: string[]): Message[] => ids.map((id) => readMessage(task.threadId, id)!);
  const rows = read(branch.slice(at));
  const hidden = read(trunk.slice(at));
  const kids = new Map<string | null | undefined, string[]>();
  for (const [id, { notice }] of byId) {
    if (notice) continue;
    const parent = parentOf(id);
    const siblings = kids.get(parent);
    if (siblings) siblings.push(id);
    else kids.set(parent, [id]);
  }
  const mine = (id: string) => {
    const variants = engine.variants(task, "row", id);
    return variants.length === 1 && variants[0].writerId === writer && variants[0].version.origin === deviceId;
  };
  const packet = (stamp: string) => {
    const [seq, writerId] = stamp.split(":");
    const row = db.prepare("SELECT json FROM sync_v2_packets WHERE thread = ? AND writer = ? AND seq = ?").get(task.threadId, writerId, Number(seq));
    return row ? packetSchema.parse(JSON.parse(String(row.json))) : undefined;
  };
  const based = (stamp: string | null | undefined) => stamp ? packet(stamp)?.value : null;
  // An append bases its head on the new row's parent; an edit or a branch switch bases it on the old leaf.
  const appended = (id: string, parent: string | null) => {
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
    : edited || !appended(rows[0].id, branch[at - 1] ?? null) ? "edit or regenerate"
    : based(pick.version.baseStamp) !== parentOf(tip) || (kids.get(parentOf(rows[0].id)) ?? []).some((id) => id !== rows[0].id && mine(id)) ? "branch switch"
    : turns > JOIN_TURNS ? `${turns} user turns` : undefined;
  const lateReason = rows.some((row) => row.kind === "compaction") ? "compaction"
    : duplicate ? "duplicate user text"
    : pending.some((row) => row.role === "bot") && !final ? "unfinished bot turn" : undefined;
  return { first: { ...rows[0], parentId: main }, tip, missed: hidden.filter((row) => row.kind === "text").length, reason, lateReason, noticed: noticesOnPath(db, task.threadId, leaf).length > 0 };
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
        if (!isDeepStrictEqual(withoutParent(msg), withoutParent(priorMsg))) break;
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
    if (!parentOnly.length || !others.length) continue;
    // Content edits must agree on one content and keep the pre-reparent parentId from the common base.
    // SAFETY: Frontier row values are validated Message envelopes.
    const contentRef = others[0]!.version.value as Message;
    // SAFETY: Frontier row values are validated Message envelopes.
    const sameContent = others.every((item) => isDeepStrictEqual(withoutParent(item.version.value as Message), withoutParent(contentRef)));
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
      origin: others[0]!.version.origin,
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
        // SAFETY: Both statements select the messages.json TEXT column.
        const rawSiblings = (currentParent === null
          ? rootChildrenStmt.all(task.threadId)
          : childrenStmt.all(task.threadId, currentParent)) as Array<{ json: string }>;
        for (const sibRow of rawSiblings) {
          const sib = rowToMessage(sibRow);
          if (sib.id === row.id || positions.has(sib.id) || sib.role !== row.role || isConflictNotice(sib)) continue;
          const sibParent = parentOf(sib.id);
          if (sibParent !== currentParent) continue;
          const createdSib = creationOf(sib.id);
          if (!createdSib || concurrentCreations(createdRow, createdSib)) continue;
          move(sib, expected, sib.answersCard, compactionAt(sib, k));
          positions.set(sib.id, k);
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
        move(row, parent, row.answersCard, compactionAt(row, index));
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
