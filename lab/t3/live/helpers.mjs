import { isDeepStrictEqual } from "node:util";

const id = value => typeof value === "string" && value.trim().length > 0;
const text = value => typeof value === "string" ? value : null;
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
const states = {
  pending: "working", running: "working", waiting: "waiting", idle: "ended",
  completed: "done", failed: "failed", cancelled: "ended", interrupted: "ended",
};
const deliveries = new Set(["pending", "claimed", "acknowledged", "delivered", "disposed"]);

function owner({ botId, threadId, runId, parentNodeId }) {
  if (![botId, threadId, runId, parentNodeId].every(id)) throw new TypeError("Missing T3 helper scope");
  return { botId, threadId, runId, parentNodeId };
}

function helper(scope, task) {
  if (task?.threadId !== scope.threadId || task.runId !== scope.runId || task.parentNodeId !== scope.parentNodeId ||
      !id(task.id) || !id(task.driver) || !id(task.providerInstanceId) || !id(task.status) ||
      !Object.hasOwn(states, task.status) || !["app_owned", "provider_native"].includes(task.origin) ||
      task.remoteChild != null || task.resultOmitted ||
      (task.childThreadId !== null && (!id(task.childThreadId) || task.childThreadId === scope.threadId)) ||
      (task.origin === "app_owned" && !task.childThreadId)) return;
  const native = task.nativeTaskRef;
  if (native && (native.driver !== task.driver || (native.nativeId !== null && !id(native.nativeId)))) return;
  const startedAt = task.startedAt === null ? null : Date.parse(task.startedAt);
  if (startedAt !== null && !Number.isFinite(startedAt)) return;
  const delivery = task.completionDelivery?.state ?? null;
  if (delivery !== null && !deliveries.has(delivery)) return;
  return {
    ...scope, kind: "helper", taskId: task.id, origin: task.origin, driver: task.driver,
    providerInstanceId: task.providerInstanceId, providerThreadId: text(task.providerThreadId),
    childThreadId: task.childThreadId, nativeTaskId: native?.nativeId ?? null, startedAt,
    title: text(task.title), progress: text(task.progress), status: task.status, delivery,
    result: terminal.has(task.status) ? text(task.result) : null,
  };
}

function sameChild(a, b) {
  // A turn item can identify the child thread before T3 supplies its native reference.
  return a.origin === b.origin && a.driver === b.driver && a.providerInstanceId === b.providerInstanceId &&
    a.childThreadId === b.childThreadId && (a.nativeTaskId === b.nativeTaskId ||
      (a.nativeTaskId === null && a.childThreadId !== null));
}

function noticeKey(task) {
  return task.origin === "app_owned" ? "task:" + task.taskId : "child:" + task.childThreadId;
}

function jobRow({ task, report, notice }) {
  const delegated = task.origin === "app_owned";
  const settled = terminal.has(task.status);
  const status = settled ? task.status : report?.status ?? task.status;
  const complete = terminal.has(status);
  const result = task.result ?? (report?.workState === "result_available" ? report.summary : null);
  const workState = complete ? "result_available" : report?.workState ?? (status === "idle" ? "idle" : "working");
  const state = workState === "waiting_for_children" ? "waiting" : states[status];
  return {
    ...task, status, state, workState, result, reviewed: false,
    error: status === "failed" ? result || "Helper failed" : null,
    notification: notice?.summary ?? null,
    waitingForChildren: delegated && !complete && status !== "idle",
    pendingDelivery: delegated && (task.delivery === "pending" || task.delivery === "claimed"),
  };
}

export function createHelperTracker({ publish, onResult }) {
  if (typeof publish !== "function" || typeof onResult !== "function") throw new TypeError("Missing helper callback");
  const parents = new Map();

  function snapshot(scope) {
    const parent = parents.get(JSON.stringify(owner(scope)));
    const jobs = parent ? Array.from(parent.jobs.values(), job => job.row) : [];
    return {
      jobs, handoffs: parent ? [...parent.handoffs.values()] : [],
      waitingForChildren: jobs.some(job => job.waitingForChildren),
      pendingDelivery: jobs.some(job => job.pendingDelivery),
      errors: parent ? [...parent.errors] : [],
    };
  }

  function observe(frame, scope) {
    const binding = owner(scope);
    const key = JSON.stringify(binding);
    if (!parents.has(key)) parents.set(key, { jobs: new Map(), handoffs: new Map(), notices: new Map(), errors: [] });
    const parent = parents.get(key);
    const { jobs, handoffs, notices } = parent;

    function send(callback, row, stage) {
      const failed = () => {
        parent.errors.push(Object.freeze({ stage, id: row.taskId ?? row.contextHandoffId }));
      };
      try {
        const pending = callback(row);
        if (typeof pending?.then === "function") Promise.resolve(pending).catch(failed);
      } catch {
        failed();
      }
    }

    function show(job) {
      const notice = notices.get(noticeKey(job.task));
      if (notice && notice.sequence > (job.after ?? -1) &&
          (!notice.childThreadId || notice.childThreadId === job.task.childThreadId) &&
          (notice.at === null || notice.at >= job.task.startedAt)) job.notice = notice;
      const row = Object.freeze(jobRow(job));
      if (isDeepStrictEqual(job.row, row)) return;
      const firstResult = !job.sent && terminal.has(row.status);
      job.row = row;
      if (firstResult) job.sent = true;
      send(publish, row, "publish");
      if (firstResult) send(onResult, row, "onResult");
    }

    function update(payload, sequence) {
      const task = helper(binding, payload);
      if (!task) return;
      let job = jobs.get(task.taskId);
      if (job) {
        const prior = job.task;
        if (sequence <= job.sequence || !sameChild(prior, task)) return;
        // Native completions can repeat the launch time at whole-second precision.
        if (task.origin === "provider_native" && terminal.has(task.status) && prior.startedAt !== null &&
            task.startedAt === Math.floor(prior.startedAt / 1000) * 1000 && task.startedAt > (job.previousStart ?? -Infinity)) {
          task.startedAt = prior.startedAt;
        }
        if (prior.startedAt !== null && (task.startedAt === null || task.startedAt < prior.startedAt)) return;
        // A provider can explicitly resume a task under the same native ID.
        if (prior.startedAt !== null && task.startedAt > prior.startedAt && task.origin === "provider_native") {
          job = { after: sequence - 1, previousStart: prior.startedAt };
        } else if (job.sent) {
          if (job.row.status !== task.status) return;
          task.result ??= job.row.result;
        }
      }
      job ??= {};
      job.task = task;
      job.sequence = sequence;
      jobs.set(task.taskId, job);
      show(job);
    }

    function taskStatus(result) {
      const job = jobs.get(result?.taskId);
      if (!job || job.task.origin !== "app_owned" || job.sent ||
          frame.botId !== binding.botId || frame.threadId !== binding.threadId ||
          frame.runId !== binding.runId || frame.parentNodeId !== binding.parentNodeId ||
          !Number.isSafeInteger(frame.revision) || frame.revision <= (job.revision ?? -1) ||
          result.childThreadId !== job.task.childThreadId || result.childNodeId !== job.task.taskId ||
          result.providerInstanceId !== job.task.providerInstanceId) return;
      const { status, workState } = result;
      if (!["working", "waiting_for_children", "result_available"].includes(workState) ||
          terminal.has(status) !== (workState === "result_available") ||
          (!terminal.has(status) && !["queued", "starting", "running", "waiting"].includes(status))) return;
      job.revision = frame.revision;
      job.report = {
        status: status === "queued" || status === "starting" ? "pending" : status,
        workState, summary: text(result.summary),
      };
      show(job);
    }

    function turnItem(item, sequence) {
      if (item?.threadId !== binding.threadId || item.status !== "completed" || !id(item.id)) return;
      if (item.type === "handoff" && item.runId === binding.runId && item.nodeId === binding.parentNodeId &&
          id(item.contextHandoffId) && id(item.toProviderThreadId) && id(item.toProviderInstanceId) &&
          !handoffs.has(item.contextHandoffId)) {
        const row = Object.freeze({
          ...binding, kind: "handoff", contextHandoffId: item.contextHandoffId,
          toProviderThreadId: item.toProviderThreadId, toProviderInstanceId: item.toProviderInstanceId,
          result: text(item.summary), reviewed: false,
        });
        handoffs.set(item.contextHandoffId, row);
        send(publish, row, "publish");
        send(onResult, row, "onResult");
        return;
      }
      if (item.type !== "notification" || !id(item.summary) ||
          (item.sourceRunId != null && item.sourceRunId !== binding.runId)) return;
      const source = item.source;
      const native = source?.kind === "subagent" || (source?.kind === "background_task" && source.work === "subagent");
      const delegated = source?.kind === "delegated_task" && Array.isArray(source.taskIds);
      if (!delegated && !(native && id(source.childThreadId))) return;
      if (source.childThreadId !== undefined && !id(source.childThreadId)) return;
      // A wake can precede the child row. Its aggregate outcome cannot settle individual jobs.
      const targets = delegated
        ? source.taskIds.filter(id).map(taskId => "task:" + taskId)
        : ["child:" + source.childThreadId];
      for (const target of targets) {
        const prior = notices.get(target);
        if (prior && (sequence < prior.sequence || prior.id === item.id)) continue;
        notices.set(target, {
          sequence, id: item.id, summary: item.summary, childThreadId: source.childThreadId,
          at: item.startedAt == null ? null : Date.parse(item.startedAt),
        });
      }
      return targets;
    }

    if (frame?.kind === "task_status") return taskStatus(frame.result);
    const sequence = frame?.kind === "snapshot" ? frame.snapshotSequence : frame?.sequence;
    if (!Number.isSafeInteger(sequence) || sequence < 0) return;
    if (frame.kind === "snapshot") {
      const projection = frame.projection;
      if (projection?.thread?.id !== binding.threadId) return;
      // Fold the whole notification history before publishing a snapshot.
      for (const item of projection.turnItems ?? []) turnItem(item, sequence);
      for (const task of projection.subagents ?? []) update(task, sequence);
      for (const job of jobs.values()) if (job.sequence < sequence) show(job);
    } else if (frame.kind === "event") {
      const event = frame.event;
      if (event?.threadId !== binding.threadId || !event.payload) return;
      if (event.runId !== undefined && event.runId !== event.payload.runId) return;
      const nodeId = event.type === "subagent.updated" ? event.payload.id : event.payload.nodeId;
      if (event.nodeId !== undefined && event.nodeId !== nodeId) return;
      if (event.type === "subagent.updated") update(event.payload, sequence);
      if (event.type === "turn-item.updated") {
        const targets = turnItem(event.payload, sequence);
        if (!targets) return;
        for (const job of jobs.values()) if (targets.includes(noticeKey(job.task))) show(job);
      }
    }
  }

  return { observe, snapshot };
}
