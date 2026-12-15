import { randomUUID } from "node:crypto";
import { redactRoomMemory } from "../../../shared/redact.ts";
import { createConsent } from "./consent.mjs";
import { createEvents } from "./events.mjs";
import { createHelperTracker } from "./helpers.mjs";

function helperEvents(scope, root, publish, callbacks) {
  const parent = { botId: scope.botId, threadId: scope.t3ThreadId, runId: scope.runId, parentNodeId: root };
  const jobs = new Map();
  let sequence = 0;

  function send(itemId, fields) {
    publish({ kind: "runtime", event: {
      eventId: randomUUID(), createdAt: new Date().toISOString(), threadId: scope.threadId,
      turnId: scope.turnId, provider: scope.provider, providerInstanceId: scope.providerInstanceId,
      itemId, itemType: "tool", ...fields,
    } });
  }
  function show(row) {
    const key = JSON.stringify([row.kind, row.taskId ?? row.contextHandoffId, row.startedAt]);
    if (jobs.get(key) === null) return;
    const itemId = jobs.get(key) ?? randomUUID();
    if (!jobs.has(key)) {
      jobs.set(key, itemId);
      send(itemId, { type: "item.started", title: row.kind === "handoff" ? "Handoff" : "Helper" });
    }
    if (row.kind === "handoff" || ["done", "failed", "ended"].includes(row.state)) {
      jobs.set(key, null);
      send(itemId, { type: "item.completed", ok: row.kind === "handoff" || row.state === "done",
        ...(row.result && { summary: redactRoomMemory(row.result).slice(0, 512) }) });
    } else {
      send(itemId, { type: "item.updated", raw: { source: "t3.helper", payload: { state: row.state } } });
    }
  }

  const tracker = createHelperTracker({
    publish(row) {
      show(row);
      return callbacks?.publish?.(row, scope);
    },
    onResult: row => callbacks?.onResult?.(row, scope),
  });
  function observe(item) {
    const task = item.type === "subagent";
    // The run projection carries turn items, not the separate subagents table.
    if (task && item.parentNodeId != null && item.parentNodeId !== root) return;
    const payload = task ? { ...item, id: item.subagentId, parentNodeId: root } : item;
    tracker.observe({ kind: "event", sequence: ++sequence, event: {
      type: task ? "subagent.updated" : "turn-item.updated", threadId: item.threadId, payload,
    } }, parent);
  }
  function close() {
    for (const itemId of jobs.values()) {
      if (itemId) send(itemId, { type: "item.completed", ok: false });
    }
    jobs.clear();
  }
  return { observe, close };
}

export function connectActivities({ command, helpers }) {
  let active;
  const requests = new Map();
  const consent = createConsent({
    command(payload) {
      const ask = requests.get(payload.requestId);
      if (!ask || ask.owner !== active?.owner) throw new Error("Expired request");
      return command(payload, active.scope);
    },
    publish(event, owner) {
      if (!active || owner.threadId !== active.owner.threadId || owner.runId !== active.owner.runId ||
          owner.attemptId !== active.owner.attemptId || owner.requesterId !== active.owner.requesterId) return;
      const { scope, publish } = active;
      const frame = { kind: "runtime", event: { ...event, threadId: scope.threadId, turnId: scope.turnId,
        provider: scope.provider, providerInstanceId: scope.providerInstanceId } };
      if (event.type === "request.opened") requests.set(event.requestId, { owner: active.owner, frame });
      else requests.delete(event.requestId);
      publish(frame, owner.requesterId);
    },
  });

  function finish(runId) {
    if (!active || active.scope.runId !== runId) return;
    active.events.finish(active.scope);
    consent.finish(active.owner);
    active.tracker.close();
    active = undefined;
  }

  function observe(snapshot, scope, publish) {
    const { run, attempt, items } = snapshot;
    if (!active) {
      const owner = Object.freeze({ threadId: scope.t3ThreadId, runId: scope.runId,
        attemptId: scope.attemptId, requesterId: scope.requesterId });
      const tracker = helperEvents(scope, run.rootNodeId, publish, helpers);
      const events = createEvents({
        publish: event => publish({ kind: "runtime", event }),
        onHelper: tracker.observe,
        onConsent(state) {
          if (!state) consent.finish(owner);
        },
      });
      active = { scope, owner, tracker, events, publish, root: run.rootNodeId };
    }
    if (active.scope.runId !== scope.runId || active.root !== run.rootNodeId ||
        active.scope.attemptId !== scope.attemptId || active.scope.requesterId !== scope.requesterId) return;
    active.scope = scope;
    // Consent needs all rows, including duplicate IDs and edits at the same timestamp.
    consent.observe(snapshot, active.owner);
    active.events.observe(snapshot, active.scope);
    if (!["running", "waiting", "completed"].includes(run.status) ||
        !["running", "completed"].includes(attempt.status)) return;
    for (const item of items) {
      if (item.type === "handoff" && item.threadId === scope.t3ThreadId && item.runId === scope.runId &&
          item.nodeId === active.root && (!item.providerTurnId || item.providerTurnId === attempt.providerTurnId)) {
        active.tracker.observe(item);
      }
    }
  }

  async function respond(page, decision) {
    const ask = requests.get(decision.requestId);
    if (!ask || ask.owner.requesterId !== page) return "unavailable";
    const { requestId, behavior, message } = decision;
    return consent.respond(ask.owner, message === undefined ? { requestId, behavior } : { requestId, behavior, message });
  }

  function replay(write, page) {
    for (const { frame, owner } of requests.values()) {
      if (owner.requesterId === page && frame.event.requestType !== "question") write(frame);
    }
  }

  return { observe, respond, replay, finish, close: () => finish(active?.scope.runId) };
}
