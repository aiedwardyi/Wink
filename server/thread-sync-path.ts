import type { DatabaseSync } from "node:sqlite";

import { activePathIdsOn, storedPathOn } from "./message-db.ts";
import type { Message } from "./store.ts";
import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2 } from "./thread-sync.ts";
import type { SyncChange } from "./thread-sync-v2.ts";
import { redactToolMessage } from "./tool-detail.ts";

/** Rows the server thread reads to place a synced page's rows on the active path; past it the sync worker tells. */
export const PATH_ROWS = 256;

/** Whether a page changes the active path, or the ids of changed rows that PATH_ROWS rows could not place. */
export function syncPathChanged(db: DatabaseSync, threadId: string, changes: SyncChange[]): boolean | string[] {
  if (!changes.some((change) => change.kind === "row" || change.kind === "head")) return false;
  const leaf = storedLeaf(db, threadId);
  const head = changes.findLast((change) => change.kind === "head");
  if (head && head.value !== leaf) return true;
  const affected = new Set<string>();
  const prior = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND id = ?");
  const child = db.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ? LIMIT 1");
  for (const change of changes) {
    if (change.kind !== "row") continue;
    // SAFETY: The sync engine validates each row before adding a change page.
    const message = change.value as Message;
    const stored = prior.get(threadId, message.id);
    if (stored) {
      if (stored.json !== JSON.stringify(redactToolMessage(message))) affected.add(message.id);
    } else if (message.id === leaf || child.get(threadId, message.id)) {
      // A new row can repair a missing ancestor without moving the head.
      affected.add(message.id);
    }
  }
  return affected.size ? pathHolds(db, threadId, leaf, affected) ?? [...affected] : false;
}

export function storedLeaf(db: DatabaseSync, threadId: string): string | null {
  // SAFETY: thread_state.active_leaf_id is a nullable TEXT column.
  return (db.prepare("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id = ?").get(threadId) as { id: string | null } | undefined)?.id ?? null;
}

/** Whether the path up from `leaf` holds one of `ids`, or undefined past PATH_ROWS. It reads up from the leaf and down from `ids` in turn, so an edit near the leaf and one on a short side branch both end soon. */
export function pathHolds(db: DatabaseSync, threadId: string, leaf: string | null, ids: ReadonlySet<string>, rows = PATH_ROWS): boolean | undefined {
  const parent = db.prepare("SELECT json_extract(json, '$.parentId') AS id FROM messages WHERE thread_id = ? AND id = ?");
  const children = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ? LIMIT ?");
  const up = new Set<string>();
  const down = new Set(ids);
  const open = [...ids];
  let at = leaf;
  for (let left = rows; left > 0; left--) {
    if (at === null || up.has(at)) return false;
    if (down.has(at)) return true;
    up.add(at);
    // SAFETY: parentId is a string or null in every stored Message.
    at = (parent.get(threadId, at) as { id: string | null } | undefined)?.id ?? null;
    const from = open.pop();
    if (from === undefined) return false;
    // SAFETY: This projection selects the message id.
    for (const { id } of children.all(threadId, from, left) as Array<{ id: string }>) {
      left--;
      if (up.has(id)) return true;
      if (down.has(id)) continue;
      down.add(id);
      open.push(id);
    }
  }
  return undefined;
}

/** The rows written below `from` since `at`, but for those the path up from `to` holds. Only few lie below such a row, while the way up can be the whole chat. */
export function wroteBelow(db: DatabaseSync, threadId: string, from: string, at: number, to: string): string[] {
  return db.prepare("SELECT id FROM messages WHERE thread_id = ? AND json_extract(json, '$.parentId') = ? AND at >= ?").all(threadId, from, at)
    .map((row) => String(row.id)).filter((id) => !pathHolds(db, threadId, to, new Set([id]), Number.MAX_SAFE_INTEGER));
}

/** Which of `ids` the path up from `leaf` does not hold; reads every row's index entry, so only a worker calls it. */
export function offPath(db: DatabaseSync, threadId: string, leaf: string | null, ids: readonly string[]): string[] {
  const path = activePathIdsOn(db, threadId, leaf);
  return ids.filter((id) => !path.has(id));
}

/** Whether the active path holds one of `ids`; reads every row's index entry, so only a worker calls it. */
export function onActivePath(db: DatabaseSync, threadId: string, ids: readonly string[]): boolean {
  const path = storedPathOn(db, threadId, storedLeaf(db, threadId));
  return ids.some((id) => path.has(id));
}

/** The conflict notices on the path up from `leaf`; reads every row of the chat, so only a worker calls it. */
export function noticesOnPath(db: DatabaseSync, threadId: string, leaf = storedLeaf(db, threadId)): string[] {
  // SAFETY: This projection selects the message id.
  const notices = db.prepare("SELECT id FROM messages WHERE thread_id = ? AND kind = 'activity' AND json_extract(json, '$.tool.name') IN (?, ?)")
    .all(threadId, `error: ${CONFLICT_NOTICE}`, `error: ${CONFLICT_NOTICE_V2}`) as Array<{ id: string }>;
  if (!notices.length) return [];
  const path = storedPathOn(db, threadId, leaf);
  return notices.flatMap(({ id }) => path.has(id) ? [id] : []);
}
