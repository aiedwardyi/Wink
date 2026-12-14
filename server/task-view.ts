import type { TaskResumePacket } from "./task-state.ts";

const unreadable = new Set<string>();

/** A thread's task record for a view or a prompt: one that will not read is left out this time, logged once until it
 * reads again, and read afresh next time. Never for a write: there null means no record, and a new one would replace it. */
export function viewTaskState(threadId: string, read: (threadId: string) => TaskResumePacket | null): TaskResumePacket | undefined {
  try {
    const packet = read(threadId) ?? undefined;
    unreadable.delete(threadId);
    return packet;
  } catch (error) {
    if (!unreadable.has(threadId)) console.error(`task state: ${threadId} could not be read; left out until it reads`, error);
    unreadable.add(threadId);
    return undefined;
  }
}

/** A deleted chat's entry goes with it. */
export function forgetTaskView(threadId: string): void {
  unreadable.delete(threadId);
}
