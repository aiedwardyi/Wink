import { createHash } from "node:crypto";
import { createHelperTracker } from "../../lab/t3/live/helpers.mjs";
import { answerText } from "../../lab/t3/runtime/projection.mjs";
import { redactRoomMemory } from "../../shared/redact.ts";

const key = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const clean = value => value ? redactRoomMemory(value).trim() || null : null;
const notification = item => item.type === "notification" && item.status === "completed" &&
  (["delegated_task", "subagent"].includes(item.source?.kind) ||
   (item.source?.kind === "background_task" && item.source.work === "subagent"));

export function createWorkers(botId, threadId, publish, onItems, providers = () => []) {
  let attached;
  const children = new Set();
  const unfinished = new Set();
  function attach(projection, scope) {
    if (attached === projection || scope.threadId !== threadId) return;
    attached = projection;
    children.clear();
    unfinished.clear();
    const native = scope.t3ThreadId;
    const tasks = new Map();
    const items = new Map();
    const wakes = new Set();
    const finishing = new Map();
    const replyActive = id => !["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(projection.run(id)?.status);
    const tracker = createHelperTracker({
      publish(row) {
        const task = tasks.get(row.taskId);
        if (row.childThreadId) children.add(row.childThreadId);
        const prompt = clean(task.prompt);
        const provider = providers().find(p => p.instanceId === row.providerInstanceId);
        const model = clean(task.executedModel ?? task.model);
        const option = provider?.models.options.find(o => o.id === model);
        const title = clean(row.title) || prompt?.split("\n", 1)[0] || "Helper";
        const finished = row.state === "done" || row.state === "ended";
        const message = {
          id: key(native, row.runId, row.taskId), role: "bot", kind: "launch", at: row.startedAt ?? Date.now(),
          helper: {
            ...(finished && { replyActive: replyActive(row.runId) }),
            ...(row.state === "failed" && { failedAt: Date.parse(task.completedAt ?? task.updatedAt) || row.startedAt }),
            childThreadId: row.childThreadId, title: title.slice(0, 120), providerInstanceId: row.providerInstanceId,
            driver: provider?.driverKind ?? row.driver, model, modelLabel: clean(option?.label),
            state: row.status === "pending" ? "starting" : row.state,
            prompt, progress: clean(row.progress), result: clean(row.result ?? row.error),
          },
        };
        if (row.state === "working" || row.state === "waiting") unfinished.add(message.id);
        else unfinished.delete(message.id);
        if (message.helper.replyActive) finishing.set(message.id, { runId: row.runId, message });
        else finishing.delete(message.id);
        publish(message);
      },
      // T3 owns completion delivery. Sending a second prompt here would duplicate the wake.
      onResult() {},
    });

    function observe(task, sequence) {
      const run = projection.run(task.runId);
      if (!run?.rootNodeId || run.threadId !== native || task.threadId !== native ||
          task.parentNodeId !== run.rootNodeId || !task.id) return;
      tasks.set(task.id, task);
      const item = items.get(task.id);
      // T3 may send the result body only on the corresponding turn item.
      const full = task.resultOmitted && item?.status === task.status && !item.resultOmitted &&
        item.runId === task.runId && item.childThreadId === task.childThreadId &&
        item.origin === task.origin && item.driver === task.driver && item.providerInstanceId === task.providerInstanceId;
      const payload = full ? { ...task, result: item.result, resultOmitted: false } : task;
      tracker.observe({ kind: "event", sequence, event: { type: "subagent.updated", threadId: native, payload } },
        { botId, threadId: native, runId: run.id, parentNodeId: run.rootNodeId });
    }

    function itemUpdate(item, sequence) {
      if (item.threadId !== native) return;
      if (notification(item)) wakes.add(item.runId);
      if (item.type !== "subagent" || !item.subagentId || item.subagentId !== item.nodeId) return;
      const root = projection.run(item.runId)?.rootNodeId;
      if (!root || (item.parentNodeId && item.parentNodeId !== root)) return;
      items.set(item.subagentId, item);
      const task = tasks.get(item.subagentId);
      if (task && task.runId !== item.runId) return;
      observe(task && !task.subagentId ? task : { ...item, id: item.subagentId, parentNodeId: root }, sequence);
    }

    // A completion can start a new run with no Wink send receipt. Surface its
    // answer, never the internal notification or a duplicate of a user turn.
    function answer(runId) {
      if (projection.run(runId)?.status !== "completed") return;
      const snapshot = projection.read(runId);
      if (snapshot.run.threadId !== native) return;
      const { run, items } = snapshot;
      const root = items.filter(item => item.rootNodeId === run.rootNodeId);
      if (!root.some(notification) || root.some(item => item.type === "user_message")) return;
      const text = answerText(root.filter(item => item.type === "assistant_message" && item.status === "completed" &&
        item.phase !== "commentary"));
      if (text.trim()) publish({ id: key(native, "wake", runId), role: "bot", kind: "text",
        at: Date.parse(run.completedAt) || Date.now(), text }, runId);
    }

    projection.watchWorkers(frames => {
      if (attached !== projection) return;
      onItems?.(frames, projection);
      const changed = new Set();
      for (const frame of frames) {
        if (frame.kind === "snapshot") {
          const { subagents = [], turnItems } = frame.projection;
          for (const task of subagents) if (task.threadId === native) tasks.set(task.id, task);
          for (const item of turnItems) itemUpdate(item, frame.snapshotSequence);
          for (const task of subagents) observe(task, frame.snapshotSequence);
          for (const runId of wakes) changed.add(runId);
          continue;
        }
        const { type, payload } = frame.event;
        if (type === "subagent.updated") observe(payload, frame.sequence);
        if (type === "turn-item.updated") itemUpdate(payload, frame.sequence);
        const runId = type === "run.updated" ? payload.id : payload.runId;
        if (wakes.has(runId)) changed.add(runId);
      }
      for (const [id, { runId, message }] of finishing) {
        if (replyActive(runId)) continue;
        finishing.delete(id);
        publish({ ...message, helper: { ...message.helper, replyActive: false } });
      }
      for (const runId of changed) answer(runId);
    });
  }
  return { attach, children, busy: () => unfinished.size > 0 };
}
