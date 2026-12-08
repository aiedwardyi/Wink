// A member's run thread id, kept apart from every module so storage and the wire can hide it without loading the run registry.
export const RUN_THREAD_PREFIX = "run-";

/** Whether a thread is a member's hidden run thread: room and chat thread ids are UUIDs, so none starts with the prefix. */
export function isRunThread(threadId: unknown): boolean {
  return typeof threadId === "string" && threadId.startsWith(RUN_THREAD_PREFIX);
}
