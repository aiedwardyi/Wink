import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { isVoiceLine } from "../shared/live-call.ts";
import { readMessage } from "./message-db.ts";
import type { Message } from "./store.ts";
import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2 } from "./thread-sync.ts";
import { noticesOnPath } from "./thread-sync-path.ts";
import type { createSyncEngine } from "./thread-sync-v2-engine.ts";
import type { SyncScope, SyncSplit } from "./thread-sync-v2.ts";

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
