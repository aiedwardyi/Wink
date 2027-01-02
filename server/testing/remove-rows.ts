import type { Message, Store } from "../store.ts";

/** Takes rows out of a stored chat and hangs the rows below them on the ones above. */
export function removeRows(store: Store, threadId: string, ids: string[]): void {
  store.commitSyncImport((db) => {
    for (const id of ids) {
      const row = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND id = ?").get(threadId, id);
      if (!row) continue;
      // SAFETY: json is the stored Message.
      const parent = (JSON.parse(String(row.json)) as Message).parentId ?? null;
      db.prepare("UPDATE messages SET json = json_set(json, '$.parentId', ?) WHERE thread_id = ? AND json_extract(json, '$.parentId') = ?").run(parent, threadId, id);
      db.prepare("UPDATE thread_state SET active_leaf_id = ? WHERE thread_id = ? AND active_leaf_id = ?").run(parent, threadId, id);
      db.prepare("DELETE FROM messages WHERE thread_id = ? AND id = ?").run(threadId, id);
    }
    return () => {
      store["threads"].delete(threadId);
      store["foundOnDisk"].delete(threadId);
    };
  });
}
