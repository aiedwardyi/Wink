import { randomUUID } from "node:crypto";

import { refusedCommand } from "./refusal.mjs";

// Only the local bridge can issue Stop and conditional cancellation commands.
export async function withCommands(socket, use) {
  const ready = Promise.withResolvers();
  const replies = new Map();
  const abort = AbortSignal.timeout(15000);
  function fail() {
    const error = new Error("Trial control session interrupted");
    ready.reject(Object.assign(new Error(error.message), { refused: true }));
    for (const pending of replies.values()) pending.reject(error);
    replies.clear();
  }
  abort.addEventListener("abort", fail);
  socket.onopen = () => ready.resolve();
  socket.onerror = socket.onclose = fail;
  socket.binaryType = "arraybuffer";
  socket.onmessage = ({ data }) => {
    try {
      const frame = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString());
      const pending = replies.get(frame.requestId);
      if (!pending) return;
      replies.delete(frame.requestId);
      if (frame._tag === "Exit" && frame.exit?._tag === "Success" && Number.isSafeInteger(frame.exit.value?.sequence)) {
        pending.resolve(frame.exit.value.sequence);
      } else {
        pending.reject(refusedCommand(pending.type, frame.exit));
      }
    } catch {
      fail();
    }
  };
  async function dispatch(payload) {
    if (abort.aborted || socket.readyState !== WebSocket.OPEN) {
      throw Object.assign(new Error("Trial control unavailable"), { refused: true });
    }
    const id = payload.commandId;
    const result = Promise.withResolvers();
    socket.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", payload, headers: [] }));
    replies.set(id, { type: payload.type, ...result });
    return result.promise;
  }
  async function command(threadId, runId, type) {
    if (type !== "queued-run.cancel" && type !== "run.interrupt") throw new Error("Invalid Stop command");
    return dispatch({ type, commandId: randomUUID(), threadId, runId, ...(type === "run.interrupt" && { holdQueue: true }) });
  }
  // Adapted from T3 Code v0.1.16, operations/commands.ts (../T3-LICENSE).
  function branch(sourceThreadId, targetThreadId, runId, merge) {
    return dispatch({
      type: merge ? "thread.merge_back" : "thread.fork",
      commandId: randomUUID(), createdBy: "user", creationSource: "web",
      sourceThreadId, targetThreadId, sourcePoint: { type: "run", runId },
    });
  }
  try {
    await ready.promise;
    return await use(command, dispatch, branch);
  } finally {
    abort.removeEventListener("abort", fail);
    socket.close();
  }
}

export async function stopForChat(thread, target, pending, command) {
  const owned = thread.runs.get(target.runId);
  if (target.threadId !== thread.winkId || !owned || owned.winkId !== target.messageId) {
    throw new Error("Stale Stop");
  }
  const cancelOnly = target.cancelOnly === true;
  const candidates = new Map();
  for (const { runId, messageId } of pending) {
    if (cancelOnly && runId !== target.runId) continue;
    const entry = thread.runs.get(runId);
    if (entry?.delivery === "queued" && entry.winkId === messageId) candidates.set(runId, entry);
  }
  if (cancelOnly && !candidates.has(target.runId)) throw new Error("Already picked up");
  if (!cancelOnly) {
    const seq = await command(thread.id, target.runId, "run.interrupt");
    // A command acknowledgement can overtake the last streamed text even without a queue.
    await thread.projection.through(seq);
  }
  const restored = [];
  for (const [id, entry] of candidates) {
    const matches = run => run?.id === id && run.threadId === thread.id && run.userMessageId === entry.messageId;
    const before = thread.projection.read(id)?.run;
    if (!matches(before) || before.status !== "queued" || (!cancelOnly && before.queueHeld !== true)) continue;
    try {
      const sequence = await command(thread.id, id, "queued-run.cancel");
      await thread.projection.through(sequence);
      const after = thread.projection.read(id)?.run;
      if (matches(after) && after.status === "cancelled") restored.push(entry.winkId);
    } catch (error) {
      if (cancelOnly) throw error;
      // The run may already have been promoted. Never infer a draft from cancellation alone.
    }
  }
  if (cancelOnly && !restored.includes(target.messageId)) throw new Error("Already picked up");
  return restored;
}
