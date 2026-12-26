import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";

import { lastCursor, onMessageChange, rowsVersion } from "./message-db.ts";
import type { Message } from "./store.ts";
import { newestRequests, workerPermissions, workerPermissionsJob } from "./worker-permissions.ts";

/** How long one turn of the walk may hold the server thread. */
const SLICE_MS = 4;

/** `open` names the page's requests that nothing has settled. */
export type LateWorkerStatus = { workerPermissions: Message[]; open: string[] };

/** Worker status for the chats the chat list answered without it, read a few ms per turn
 * and true for the moment it returns. */
export async function lateWorkerStatus(
  threadIds: readonly string[],
  leafOf: (threadId: string) => string | null,
  pageSize: number,
  sliceMs = SLICE_MS,
  project: (threadId: string) => (row: Message) => Message = () => (row) => row,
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
    for (const threadId of threadIds) {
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
    // Rows may have moved under the chats walked first. Their history is still at hand, so this reads only what is new.
    return new Map(threadIds.map((threadId) => {
      const { key, status } = walked.get(threadId)!;
      const leaf = leafOf(threadId);
      if (!edited.has(threadId) && key === keyOf(threadId, leaf)) return [threadId, status];
      const settled = new Set<string>();
      return [threadId, answer(threadId, workerPermissions(threadId, leaf, settled), settled)];
    }));
  } finally {
    stop();
  }
}
