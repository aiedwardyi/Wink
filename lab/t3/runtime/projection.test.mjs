import assert from "node:assert/strict";
import test from "node:test";

import { observe, threadProjection } from "./projection.mjs";

test("an approval can precede the pointer on the attempt, but only a unique active turn can fill it", () => {
  const base = snapshot(1,"new","A");
  const turn = { id:"turn", nodeId:base.run.rootNodeId, runAttemptId:base.attempt.id,
    providerThreadId:"provider", status:"running" };
  function read(providerTurns, pointer = null) {
    const projection = threadProjection("thread");
    projection.update([{kind:"snapshot",snapshotSequence:1, projection:{
      thread:{ id:"thread" }, runs:[{ ...base.run, providerThreadId:"provider",providerInstanceId:"model" }],
      attempts:[{ ...base.attempt,providerThreadId:"provider",providerInstanceId:"model",providerTurnId:pointer }],
      providerTurns, nodes:[], turnItems:[],
    }}]);
    return projection.read("reused").attempt.providerTurnId;
  }
  assert.equal(read([turn]), "turn");
  assert.equal(read([turn, { ...turn, id:"second" }]), null);
  assert.equal(read([{ ...turn, runAttemptId:"other" }]), null);
  assert.equal(read([{ ...turn, nodeId:"other" }]), null);
  assert.equal(read([turn],"conflict"), "conflict");
});

function snapshot(number, messageId, text, status = "running") {
  const rootNodeId = "node-" + number;
  const activeAttemptId = "try-" + number;
  return {
    run: { threadId: "thread", id: "reused", status, userMessageId: messageId, rootNodeId, activeAttemptId },
    attempt: { runId: "reused", id: activeAttemptId, attemptOrdinal: number, rootNodeId, status },
    items: [
      { type: "user_message", messageId, rootNodeId, ordinal: 1 },
      { type: "assistant_message", id: "answer-" + number, text, rootNodeId, ordinal: 2 },
    ],
  };
}

test("a steering restart keeps the run ID but suppresses the previous attempt and its late terminal", () => {
  const state = { threadId: "thread", runId: "reused", messageId: "new", delivery: "restarted" };
  const stale = snapshot(1, "old", "wrong", "completed");
  const current = snapshot(2, "new", "A");
  current.items.push(...stale.items);
  assert.deepEqual(observe(state, stale), []);
  assert.deepEqual(observe(state, current), [{ type: "delta", text: "A" }]);
  assert.deepEqual(observe(state, current), []);
  assert.deepEqual(observe(state, stale), []);
  assert.deepEqual(observe(state, snapshot(1, "new", "wrong", "completed")), []);
  assert.deepEqual(observe(state, snapshot(2, "old", "wrong", "completed")), []);
  const done = snapshot(2, "new", "AB", "completed");
  assert.deepEqual(observe(state, done), [{ type: "delta", text: "B" }, { type: "done", text: "AB" }]);
  assert.deepEqual(observe(state, done), []);
});

test("the final reply keeps all synchronous answer items from this attempt in order", () => {
  const state = { threadId: "thread", runId: "reused", messageId: "a", delivery: "started" };
  const current = snapshot(1, "a", "First part. ");
  assert.deepEqual(observe(state, current), [{ type: "delta", text: "First part. " }]);
  const next = { type: "assistant_message", rootNodeId: "node-1", text: "ignored" };
  current.items.push(
    { ...next, id: "background", delivery: "async", ordinal: 3 },
    { ...next, id: "aside", phase: "commentary", ordinal: 4 },
    { ...next, id: "second", text: "Second part.", ordinal: 5 },
  );
  current.attempt.status = current.run.status = "completed";
  assert.deepEqual(observe(state, current), [
    { type: "delta", text: "Second part." }, { type: "done", text: "First part. Second part." },
  ]);
});

test("answer parts around a tool call stay apart in the saved reply", () => {
  const state = { threadId: "thread", runId: "reused", messageId: "a", delivery: "started" };
  const current = snapshot(1, "a", "I'll ask Claude.");
  const part = { type: "assistant_message", rootNodeId: "node-1" };
  assert.deepEqual(observe(state, current), [{ type: "delta", text: "I'll ask Claude." }]);
  // A new part starts empty and then fills in.
  current.items.push({ ...part, id: "second", text: "", ordinal: 3 });
  assert.deepEqual(observe(state, current), []);
  current.items[2] = { ...part, id: "second", text: "14", ordinal: 3 };
  assert.deepEqual(observe(state, current), [{ type: "delta", text: "\n\n14" }]);
  current.items[2] = { ...part, id: "second", text: "144", ordinal: 3 };
  current.attempt.status = current.run.status = "completed";
  assert.deepEqual(observe(state, current), [
    { type: "delta", text: "4" }, { type: "done", text: "I'll ask Claude.\n\n144" },
  ]);
});

test("only a completed matching steer within the original attempt confirms it once", () => {
  const state = { threadId: "thread", runId: "reused", messageId: "steer", delivery: "steered" };
  const p = threadProjection("thread");
  const before = snapshot(1, "original", "earlier");
  const row = { type: "user_message", threadId: "thread", runId: "reused", nodeId: "node-1",
    id: "row", inputIntent: "steer", messageId: "steer", ordinal: 3 };
  let sequence = 0;
  const record = (type, payload) => ({ kind: "event", sequence: ++sequence,
    event: { threadId: "thread", type, payload } });
  const change = (status, extra) => record("turn-item.updated", { ...row, status, ...extra });
  const read = () => observe(state, p.read("reused"));
  p.update([record("run.updated", before.run), record("run-attempt.updated", before.attempt),
    change("completed"), change("pending", { id: "foreign", messageId: "other" })]);
  assert.deepEqual(read(), []);
  p.update([change("pending"), change("completed", { id: "foreign", messageId: "other" })]);
  assert.deepEqual(read(), []);
  const prior = p.read("reused");
  const completed = { ...row, rootNodeId: "node-1", status: "completed" };
  const rejoin = (item, attempt = prior.attempt) => observe({ ...state }, {
    run: { ...prior.run, activeAttemptId: attempt.id }, attempt, items: [item],
  });
  assert.deepEqual(rejoin({ ...completed, id: "other" }), []);
  assert.deepEqual(rejoin({ ...completed, nodeId: "other" }), []);
  assert.deepEqual(rejoin(completed, { ...prior.attempt, id: "next", attemptOrdinal: 2 }), []);
  assert.deepEqual(rejoin(completed), [{ type: "steer-confirmed" }]);
  p.update([change("completed"), change("completed")]);
  assert.deepEqual(read(), [{ type: "steer-confirmed" }]);
  assert.deepEqual(read(), []);
  const restarted = snapshot(2, "steer", "new");
  Object.assign(restarted.items[0], { inputIntent: "steer", status: "completed" });
  assert.deepEqual(observe({ ...state, owner: undefined, confirmed: false }, restarted),
    [{ type: "delta", text: "new" }]);
});

test("steering in place excludes text that preceded this message", () => {
  const state = { threadId: "thread", runId: "reused", messageId: "steer", delivery: "steered" };
  const before = snapshot(1, "original", "earlier");
  assert.deepEqual(observe(state, before), []);
  before.items.push({ type: "user_message", rootNodeId: "node-1", inputIntent: "steer", messageId: "steer", ordinal: 3 });
  assert.deepEqual(observe(state, before), []);
  before.items.push({ type: "assistant_message", rootNodeId: "node-1", id: "after", text: "later", ordinal: 4 });
  assert.deepEqual(observe(state, before), [{ type: "delta", text: "later" }]);
});


test("live deltas use the provider turn root before a child node exists and ignore replay", () => {
  const projection = threadProjection("thread");
  const apply = (sequence, type, payload) => projection.update([{
    kind: "event", sequence, event: { type, threadId: "thread", payload },
  }]);
  const state = { threadId: "thread", runId: "reused", messageId: "new", delivery: "restarted" };
  const { run, attempt } = snapshot(2, "new", "ok");
  apply(6, "run.updated", run);
  apply(7, "run-attempt.created", attempt);
  apply(8, "provider-turn.updated", { id: "turn", nodeId: run.rootNodeId });
  const item = { id: "answer", threadId: "thread", type: "assistant_message", nodeId: "child",
    providerTurnId: "turn", runId: run.id, text: "ok", ordinal: 2 };
  apply(9, "turn-item.updated", item);
  assert.deepEqual(observe(state, projection.read(run.id)), [{ type: "delta", text: "ok" }]);
  apply(9, "turn-item.updated", { ...item, text: "ok duplicate" });
  apply(5, "run.updated", { ...run, status: "completed" });
  apply(10, "provider-turn.updated", { id: "late", nodeId: "node-1" });
  apply(11, "turn-item.updated", { ...item, id: "stale", providerTurnId: "late", text: "old", ordinal: 3 });
  assert.deepEqual(observe(state, projection.read(run.id)), []);
});


test("a delayed terminal cannot finalize a still-running replacement attempt", () => {
  const state = { threadId: "thread", runId: "reused", messageId: "new", delivery: "steered" };
  const current = snapshot(2, "new", "latest");
  assert.deepEqual(observe(state, current), [{ type: "delta", text: "latest" }]);
  current.run.status = "completed";
  assert.deepEqual(observe(state, current), []);
  current.attempt.status = "completed";
  assert.deepEqual(observe(state, current), [{ type: "done", text: "latest" }]);
});
