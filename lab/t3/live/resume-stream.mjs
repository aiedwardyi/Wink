import { threadProjection } from "../runtime/projection.mjs";

function check(ok) {
  if (!ok) throw new Error("Invalid or stale T3 thread history");
}

function key(value) {
  return typeof value === "string" && value.length > 0 && value.trim() === value &&
    value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
}

function checkThread(thread, { threadId, projectId, createdAt, runtimeMode }) {
  check(thread.id === threadId && thread.projectId === projectId &&
    (runtimeMode === undefined || thread.runtimeMode === runtimeMode) &&
    thread.deletedAt === null && thread.archivedAt === null &&
    thread.createdAt === createdAt);
}

function checkRow(table, row, threadId) {
  check(key(row.id));
  if (table === "runs" || table === "nodes" || table === "turnItems") check(row.threadId === threadId);
  if (table === "runs") {
    check(key(row.status) && key(row.userMessageId) &&
      (row.activeAttemptId === null || key(row.activeAttemptId)));
  }
  if (table === "attempts") {
    check(key(row.runId) && key(row.rootNodeId) && key(row.status) &&
      Number.isSafeInteger(row.attemptOrdinal) && row.attemptOrdinal > 0);
  }
  if (table === "nodes") check(key(row.rootNodeId));
  if (table === "providerTurns") check(key(row.nodeId));
  if (table === "turnItems") {
    check(key(row.type) && Number.isSafeInteger(row.ordinal) && row.ordinal >= 0 && !row.deferredWork);
    if (row.type === "assistant_message" || row.type === "user_message") {
      check(typeof row.text === "string" && !row.textOmitted && key(row.messageId));
    }
  }
}

function checkSnapshot(data, threadId) {
  for (const table of ["runs", "attempts", "nodes", "providerTurns", "turnItems"]) {
    const ids = new Set();
    check(Array.isArray(data[table]));
    for (const row of data[table]) {
      checkRow(table, row, threadId);
      check(!ids.has(row.id));
      ids.add(row.id);
    }
  }
  const attempts = new Map(data.attempts.map(row => [row.id, row]));
  for (const run of data.runs) {
    if (run.activeAttemptId === null) continue;
    const attempt = attempts.get(run.activeAttemptId);
    check(attempt?.runId === run.id && attempt.rootNodeId === run.rootNodeId);
  }
}

const tables = new Map([
  ["run.created", "runs"], ["run.updated", "runs"],
  ["run-attempt.created", "attempts"], ["run-attempt.updated", "attempts"],
  ["node.updated", "nodes"], ["provider-turn.updated", "providerTurns"], ["turn-item.updated", "turnItems"],
]);

export function recoverProjection(target, sequence, previous, checkpoint) {
  const { threadId: t3ThreadId, latestRunId } = target;
  check(Number.isSafeInteger(sequence) && sequence >= -1);
  // A durable cursor alone cannot reconstitute the tables it describes.
  const cached = previous?.sequence === sequence && previous.projection;
  const projection = cached || threadProjection(t3ThreadId);
  const afterSequence = cached ? sequence : undefined;
  let hydrated = !!cached;
  let foundRun = latestRunId === null || !!projection.read(latestRunId);
  let synchronized = false;
  let pending = [];

  function update(frames) {
    check(Array.isArray(frames) && frames.length);
    const initial = !synchronized;
    for (const frame of frames) {
      if (frame.kind === "synchronized") {
        check(!synchronized && hydrated && foundRun);
        synchronized = true;
        continue;
      }
      if (frame.kind === "snapshot") {
        check(!synchronized && !pending.length && !frame.hasMoreHistory && !frame.historyCursor &&
          !frame.turnItemsOmitLocalVisible && Number.isSafeInteger(frame.snapshotSequence) &&
          frame.snapshotSequence >= 0 && frame.snapshotSequence >= sequence);
        const data = frame.projection;
        checkThread(data.thread, target);
        checkSnapshot(data, t3ThreadId);
        foundRun = latestRunId === null || data.runs.some(run => run.id === latestRunId);
        sequence = frame.snapshotSequence;
        hydrated = true;
      } else {
        check(hydrated && frame.kind === "event" && Number.isSafeInteger(frame.sequence) && frame.sequence >= 0);
        const { threadId, type, payload } = frame.event;
        check(threadId === t3ThreadId && key(type) && payload && typeof payload === "object");
        if (payload.threadId !== undefined) check(payload.threadId === t3ThreadId);
        if (frame.sequence <= sequence) continue;
        check(type !== "thread.deleted" && type !== "thread.archived" && type !== "thread.created");
        if (type === "thread.runtime-mode-updated" && target.modeChange) {
          // A timed-out change may still arrive. Keep the feed and check the observed mode at the command's sequence.
          check(["approval-required", "auto-accept-edits", "auto", "full-access"].includes(payload.runtimeMode));
          target.runtimeMode = target.modeChange.current = payload.runtimeMode;
        }
        if (type.startsWith("thread.") && type !== "thread.visit-recorded" &&
            type !== "thread.pull-request-link-updated") checkThread(payload, target);
        const table = tables.get(type);
        if (table) checkRow(table, payload, t3ThreadId);
        if (table === "runs" && payload.id === latestRunId) foundRun = true;
        sequence = frame.sequence;
      }
      pending.push(frame);
    }
    // A disconnect before the marker must leave the previous projection and cursor together.
    if (!synchronized || (!initial && !pending.length)) return false;
    checkpoint(sequence);
    projection.update(pending);
    pending = [];
    return true;
  }

  return { projection, afterSequence, update };
}
