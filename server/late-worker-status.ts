import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";

import { lastCursor, messageDatabase, onMessageChange, rowsVersion, workerReportFilter, workerTurnEndFilter } from "./message-db.ts";
import type { Message } from "./store.ts";
import { newestRequests, workerPermissions, workerPermissionsJob } from "./worker-permissions.ts";

/** How long one turn of the walk may hold the server thread. */
const SLICE_MS = 4;

/** `open` names the page's requests that nothing has settled. */
export type LateWorkerStatus = { workerPermissions: Message[]; open: string[] };

/** A chat with none of these rows has no worker status on any branch. */
function workerChats(ids: readonly string[]) {
  const db = messageDatabase();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'messages_turn_end'").get()) return new Set(ids);
  const rows = db.prepare(`SELECT value FROM json_each(?) chat WHERE
    NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = chat.value) OR
    EXISTS (SELECT 1 FROM open_launches WHERE thread_id = chat.value) OR
    EXISTS (SELECT 1 FROM messages INDEXED BY messages_wait WHERE thread_id = chat.value AND kind = 'note' AND json_extract(json, '$.workerPermission') = 'open') OR
    EXISTS (SELECT 1 FROM messages INDEXED BY messages_worker_reports WHERE thread_id = chat.value AND ${workerReportFilter}) OR
    EXISTS (SELECT 1 FROM messages INDEXED BY messages_turn_end WHERE thread_id = chat.value AND ${workerTurnEndFilter})`).all(JSON.stringify(ids));
  return new Set(rows.map(row => String(row.value)));
}

/** Worker status for the chats the chat list answered without it, read a few ms per turn
 * and true for the moment it returns, or with `sinceAsked` for a moment since it was asked. */
export async function lateWorkerStatus(
  threadIds: readonly string[],
  leafOf: (threadId: string) => string | null,
  pageSize: number,
  sliceMs = SLICE_MS,
  project: (threadId: string) => (row: Message) => Message = () => (row) => row,
  sinceAsked = false,
): Promise<Map<string, LateWorkerStatus>> {
  const edited = new Set<string>();
  const stop = onMessageChange((threadId) => { edited.add(threadId); });
  // Edits are told above; a new row or branch moves one of these.
  const keyOf = (threadId: string, leaf: string | null) => `${leaf}:${lastCursor(threadId)}:${rowsVersion()}`;
  const answer = (threadId: string, snapshot: Message[], settled: ReadonlySet<string>): LateWorkerStatus =>
    ({ workerPermissions: snapshot.map(project(threadId)), open: [...newestRequests(threadId, pageSize)].flat().filter((id) => !settled.has(id)) });
  const walked = new Map<string, { key: string; status: LateWorkerStatus }>();
  try {
    let deadline = performance.now() + sliceMs;
    const pause = async () => {
      if (performance.now() < deadline) return;
      await setImmediate();
      deadline = performance.now() + sliceMs;
    };
    const candidates = threadIds.length > 1 ? workerChats(threadIds) : new Set(threadIds);
    for (const threadId of candidates) {
      let job: { key: string; step: ReturnType<typeof workerPermissionsJob> } | undefined;
      while (!walked.has(threadId)) {
        if (edited.delete(threadId) || !job) {
          const leaf = leafOf(threadId);
          job = { key: keyOf(threadId, leaf), step: workerPermissionsJob(threadId, leaf) };
        }
        const found = job.step(deadline);
        if (found) {
          const status: LateWorkerStatus = { workerPermissions: [], open: [] };
          walked.set(threadId, { key: job.key, status });
          for (const ids of newestRequests(threadId, pageSize)) {
            status.open.push(...ids.filter((id) => !found.settled.has(id)));
            await pause();
          }
          const projected = project(threadId);
          for (const row of found.snapshot) {
            await pause();
            status.workerPermissions.push(projected(row));
          }
        }
        await pause();
      }
    }
    // A first request can arrive while another chat's history yields.
    const current = candidates.size && candidates.size < threadIds.length ? workerChats(threadIds) : candidates;
    return new Map(threadIds.map((threadId) => {
      if (!current.has(threadId)) return [threadId, { workerPermissions: [], open: [] }];
      const prior = walked.get(threadId);
      if (prior && sinceAsked) return [threadId, prior.status];
      const leaf = leafOf(threadId);
      if (prior && !edited.has(threadId) && prior.key === keyOf(threadId, leaf)) return [threadId, prior.status];
      const settled = new Set<string>();
      return [threadId, answer(threadId, workerPermissions(threadId, leaf, settled), settled)];
    }));
  } finally {
    stop();
  }
}
