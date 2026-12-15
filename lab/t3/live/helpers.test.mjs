import assert from "node:assert/strict";
import test from "node:test";

import { createHelperTracker } from "./helpers.mjs";

const scope = { botId: "bot", threadId: "thread", runId: "run", parentNodeId: "root" };
const task = {
  id: "node", threadId: "thread", runId: "run", parentNodeId: "root",
  origin: "provider_native", driver: "codex", providerInstanceId: "instance",
  providerThreadId: "provider", childThreadId: "child",
  nativeTaskRef: { driver: "codex", nativeId: "spawn", strength: "strong" },
  status: "running", startedAt: new Date(1000).toISOString(), result: null,
};

function frame(sequence, payload, type = "subagent.updated") {
  return { kind: "event", sequence, event: { type, threadId: "thread", payload } };
}

function harness() {
  const updates = [];
  const results = [];
  const tracker = createHelperTracker({
    publish: row => updates.push(row),
    onResult: row => results.push(row),
  });
  return { ...tracker, updates, results };
}

test("a Codex child returns once even if late activity and replay follow its result", () => {
  const { observe, snapshot, results, updates } = harness();
  const done = { ...task, status: "completed", result: "ready" };
  observe(frame(2, done), scope);
  observe(frame(1, task), scope);
  observe(frame(3, task), scope);
  observe(frame(4, done), scope);
  assert.equal(results.length, 1);
  assert.equal(updates.length, 1);
  assert.equal(results[0].childThreadId, "child");
  assert.equal(results[0].nativeTaskId, "spawn");
  assert.equal(results[0].reviewed, false);
  assert.equal(snapshot(scope).jobs[0].state, "done");
});

function projection(sequence, subagents, turnItems = []) {
  return { kind: "snapshot", snapshotSequence: sequence, projection: { thread: { id: "thread" }, subagents, turnItems } };
}

const claude = {
  ...task, driver: "claudeAgent", providerThreadId: null,
  nativeTaskRef: { driver: "claudeAgent", nativeId: "task-1", strength: "strong" },
};
const delegated = { ...task, origin: "app_owned", nativeTaskRef: null, providerThreadId: null };
const notice = {
  threadId: "thread", id: "wake", runId: "continuation", type: "notification", status: "completed",
  sourceRunId: "run", source: { kind: "subagent", childThreadId: "child" },
  outcome: "completed", summary: "Background task finished",
};

test("Claude's wake can precede its child projection and cannot review or complete it", () => {
  const { observe, snapshot, results } = harness();
  observe(frame(7, notice, "turn-item.updated"), scope);
  observe(frame(5, { ...claude, progress: "checking", prompt: "private" }), scope);
  const [row] = snapshot(scope).jobs;
  assert.equal(row.nativeTaskId, "task-1");
  assert.equal(row.progress, "checking");
  assert.equal(row.notification, notice.summary);
  assert.equal("prompt" in row, false);
  assert.equal(results.length, 0);
  const done = { ...claude, status: "completed", result: "report" };
  observe(frame(6, done), scope);
  observe(projection(8, [done], [notice]), scope);
  assert.equal(results.length, 1);
  assert.equal(results[0].result, "report");
  assert.equal(results[0].reviewed, false);
  assert.throws(() => { results[0].reviewed = true; }, TypeError);
});

test("a resumed native task gets a fresh result and rejects the previous completion", () => {
  const { observe, results, snapshot } = harness();
  const done = { ...claude, status: "completed", result: "first" };
  observe(frame(1, done), scope);
  observe(frame(2, notice, "turn-item.updated"), scope);
  const resumed = { ...claude, startedAt: new Date(2000).toISOString(), result: "first" };
  observe(frame(3, resumed), scope);
  observe(frame(4, done), scope);
  assert.equal(snapshot(scope).jobs[0].state, "working");
  assert.equal(snapshot(scope).jobs[0].result, null);
  assert.equal(snapshot(scope).jobs[0].notification, null);
  observe(frame(5, { ...resumed, status: "completed", result: "second" }), scope);
  assert.deepEqual(results.map(row => row.result), ["first", "second"]);
});

test("Antigravity idle is reversible and legacy ACP notices bind only by child", () => {
  const { observe, results, snapshot } = harness();
  const swarm = {
    ...task, driver: "antigravity", model: "gemini", providerThreadId: null,
    nativeTaskRef: { driver: "antigravity", nativeId: "call_swarm_helper", strength: "strong" },
  };
  observe(frame(1, { ...swarm, status: "idle" }), scope);
  assert.equal(snapshot(scope).jobs[0].state, "ended");
  assert.equal(results.length, 0);
  observe(frame(2, { ...swarm, providerThreadId: "swarm" }), scope);
  assert.equal(snapshot(scope).jobs[0].state, "working");
  const source = { kind: "background_task", work: "subagent", childThreadId: "child" };
  observe(frame(3, { ...notice, source }, "turn-item.updated"), scope);
  for (const source of [{ kind: "command" }, { kind: "subagent" }, { kind: "subagent", childThreadId: "other" }]) {
    observe(frame(4, { ...notice, source, summary: "unrelated" }, "turn-item.updated"), scope);
  }
  assert.equal(snapshot(scope).jobs[0].notification, notice.summary);
  observe(frame(5, { ...swarm, status: "failed", result: "launch failed" }), scope);
  assert.equal(results[0].error, "launch failed");
});

function report(revision, fields) {
  return {
    kind: "task_status", revision, ...scope,
    result: {
      taskId: "node", childNodeId: "node", childThreadId: "child", providerInstanceId: "instance",
      status: "running", workState: "working", ...fields,
    },
  };
}

test("MCP waiting for descendants holds the parent through a prior result and a timed out wait", () => {
  const { observe, snapshot, results } = harness();
  observe(frame(1, delegated), scope);
  observe(report(3, {
    workState: "waiting_for_children", waitTimedOut: true, latestTerminalStatus: "completed",
    latestTerminalSummary: "old", summary: "old", hasPendingChildRuns: true,
  }), scope);
  observe(report(2, {}), scope);
  const ready = { status: "completed", workState: "result_available", summary: "fresh" };
  observe(report(4, { ...ready, childThreadId: "other" }), scope);
  observe({ ...report(4, ready), parentNodeId: "other" }, scope);
  assert.equal(snapshot(scope).waitingForChildren, true);
  assert.equal(snapshot(scope).jobs[0].state, "waiting");
  assert.equal(snapshot(scope).jobs[0].result, null);
  assert.equal(results.length, 0);
  observe(report(5, ready), scope);
  const settled = { ...delegated, status: "completed", result: "fresh" };
  for (const [sequence, state] of [[6, "pending"], [7, "claimed"], [8, "delivered"], [9, "acknowledged"]]) {
    observe(frame(sequence, { ...settled, completionDelivery: { state, observedByRunId: null } }), scope);
    assert.equal(snapshot(scope).pendingDelivery, sequence < 8);
    assert.equal(snapshot(scope).jobs[0].reviewed, false);
  }
  assert.equal(snapshot(scope).waitingForChildren, false);
  assert.deepEqual(results.map(row => row.result), ["fresh"]);
});

test("a batched wake and a sibling failure do not finish unrelated work", () => {
  const { observe, results, snapshot } = harness();
  const sibling = { ...delegated, id: "sibling", childThreadId: "other" };
  const source = { kind: "delegated_task", taskIds: ["node", "sibling"] };
  observe(projection(6, [delegated, sibling], [{ ...notice, source, outcome: "failed" }]), scope);
  observe(frame(8, { ...sibling, status: "failed", result: "broken" }), scope);
  observe(frame(7, { ...delegated, status: "waiting" }), scope);
  const parent = snapshot(scope);
  assert.equal(parent.waitingForChildren, true);
  assert.deepEqual(parent.jobs.map(row => row.state), ["waiting", "failed"]);
  assert.deepEqual(parent.jobs.map(row => row.error), [null, "broken"]);
  assert.deepEqual(results.map(row => row.taskId), ["sibling"]);
  observe(frame(9, { ...delegated, status: "cancelled" }), scope);
  assert.equal(snapshot(scope).waitingForChildren, false);
  assert.equal(results[1].state, "ended");
});

test("snapshots, envelopes and identifiers stay scoped even with reused node IDs", () => {
  const { observe, snapshot, results } = harness();
  const done = { ...task, status: "completed", result: "foreign" };
  const other = { ...scope, botId: "other" };
  observe(frame(1, task), scope);
  observe(frame(2, done), other);
  for (const field of ["threadId", "runId", "parentNodeId", "childThreadId", "providerInstanceId"]) {
    observe(frame(3, { ...done, [field]: "other" }), scope);
  }
  const foreign = projection(4, [done]);
  foreign.projection.thread.id = "other";
  observe(foreign, scope);
  for (const field of ["threadId", "runId"]) {
    const event = frame(5, done);
    event.event[field] = "other";
    observe(event, scope);
  }
  assert.equal(snapshot(other).jobs[0].state, "done");
  assert.equal(snapshot(scope).jobs[0].state, "working");
  assert.equal(snapshot({ ...scope, parentNodeId: "nested" }).jobs.length, 0);
  assert.throws(() => snapshot({ ...scope, botId: "" }), TypeError);
  assert.deepEqual(results.map(row => row.botId), ["other"]);
});

test("a completed context handoff is distinct from a request and dedupes by handoff ID", () => {
  const { observe, snapshot, results } = harness();
  const handoff = {
    id: "item", threadId: "thread", nodeId: "root", runId: "run", type: "handoff",
    status: "completed", contextHandoffId: "transfer", toProviderThreadId: "next",
    toProviderInstanceId: "target", strategy: "full_thread_summary", summary: "context",
  };
  observe(projection(1, [], [{ ...handoff, nodeId: "other" }, { ...handoff, type: "handoff_request" }]), scope);
  assert.equal(results.length, 0);
  observe(frame(2, handoff, "turn-item.updated"), scope);
  observe(projection(3, [], [{ ...handoff, id: "copy" }]), scope);
  assert.deepEqual(results.map(row => row.kind), ["handoff"]);
  assert.equal(snapshot(scope).handoffs[0].toProviderThreadId, "next");
  assert.equal(snapshot(scope).jobs.length, 0);
});

test("one rejected publication cannot suppress sibling callbacks or cause a replay", () => {
  const results = [];
  const { observe, snapshot } = createHelperTracker({
    publish(row) { if (row.taskId === "node") throw new Error("private"); },
    onResult(row) { results.push(row.taskId); },
  });
  const ended = { ...task, status: "interrupted" };
  const batch = projection(2, [ended, { ...ended, id: "sibling", childThreadId: "other" }]);
  observe(batch, scope);
  observe(batch, scope);
  assert.deepEqual(results, ["node", "sibling"]);
  assert.deepEqual(snapshot(scope).errors, [{ stage: "publish", id: "node" }]);
});

test("newer snapshots of the same notification history do not republish stale progress", () => {
  const { observe, updates, snapshot } = harness();
  const notices = [
    { ...notice, id: "early", ordinal: 1, outcome: "updated", summary: "still working" },
    { ...notice, id: "late", ordinal: 2 },
  ];
  observe(projection(3, [claude], notices), scope);
  const count = updates.length;
  observe(projection(4, [claude], notices), scope);
  assert.equal(updates.length, count);
  assert.equal(snapshot(scope).jobs[0].notification, notice.summary);
});

test("a late delivery update cannot erase the result or reopen a settled task", () => {
  const { observe, results, snapshot } = harness();
  const done = { ...delegated, status: "completed", result: "available" };
  observe(frame(3, done), scope);
  observe(frame(4, { ...done, result: null, completionDelivery: { state: "delivered" } }), scope);
  observe(frame(5, delegated), scope);
  assert.equal(snapshot(scope).jobs[0].result, "available");
  assert.equal(snapshot(scope).jobs[0].delivery, "delivered");
  assert.equal(results.length, 1);
});

test("invalid, remote and unbound records do not create local results", () => {
  const { observe, results, snapshot } = harness();
  const ready = { status: "completed", workState: "result_available", summary: "unbound" };
  observe(report(1, ready), scope);
  const done = { ...task, status: "completed" };
  observe(projection(2, [
    { ...done, resultOmitted: true },
    { ...done, nativeTaskRef: { driver: "other", nativeId: "spawn" } },
    { ...done, childThreadId: scope.threadId },
    { ...done, status: "constructor" },
    { ...delegated, childThreadId: null, remoteChild: { environmentId: "remote", threadId: "other" } },
  ]), scope);
  assert.equal(snapshot(scope).jobs.length, 0);
  observe(frame(3, delegated), scope);
  observe({ ...report(4, ready), botId: "other" }, scope);
  observe({ ...frame(5, { ...delegated, status: "completed" }), sequence: -1 }, scope);
  assert.equal(results.length, 0);
  assert.equal(snapshot(scope).waitingForChildren, true);
});

test("a rejected result callback stays attached to that job", async () => {
  const { observe, snapshot } = createHelperTracker({
    publish() {},
    async onResult(row) {
      if (row.taskId === "node") throw new Error("private");
    },
  });
  const done = { ...task, status: "completed" };
  observe(projection(1, [done, { ...done, id: "sibling", childThreadId: "other" }]), scope);
  await Promise.resolve();
  assert.deepEqual(snapshot(scope).errors, [{ stage: "onResult", id: "node" }]);
});
