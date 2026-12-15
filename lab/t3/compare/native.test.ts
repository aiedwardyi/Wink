import assert from "node:assert/strict";
import test from "node:test";
import { permits } from "./shared.ts";
import { checkThread } from "./native-history.ts";
import { shellScope } from "./shell-scope.ts";

const threadId = "test:b";
const first = "run:thread:test%3Ab:ordinal:1";
const other = "run:thread:test%3Aa:ordinal:1";

function allowed(tag: string, payload: object) {
  return permits(JSON.stringify({ _tag: "Request", id: "1", tag, payload }), threadId, () => {});
}

function dispatch(type: string, extra: object = {}) {
  return allowed("orchestration.dispatchCommand", { commandId: "one", type, threadId, ...extra });
}

test("thread family pages cannot include siblings", () => {
  const scope = shellScope(threadId);
  const packet = { _tag: "Request", id: "1", tag: "orchestration.getThreadFamily",
    payload: { threadId, compactIds: true, compactShell: true } };
  scope.request(packet);
  const shown = { id: threadId, title: "Here" };
  const value = { threads: [{ id: "test:a", title: "Other" }, shown], snapshotSequence: 1 };
  const frame = { _tag: "Exit", requestId: "1", exit: { _tag: "Success", value } };
  const reply = scope.response(Buffer.from(JSON.stringify(frame)));
  assert.deepEqual(JSON.parse(reply.toString()).exit.value.threads, [shown]);
  assert.equal(packet.payload.compactIds, false);
  assert.equal(packet.payload.compactShell, false);
});

test("native Retry and queued Cancel require the assigned run", () => {
  for (const type of ["prepared-run.retry", "queued-run.cancel"]) {
    assert.ok(dispatch(type, { runId: first }));
    assert.ok(!dispatch(type, { runId: other }));
    assert.ok(!dispatch(type));
    assert.ok(!dispatch(type, { runId: first, workspaceStrategy: { type: "worktree" } }));
  }
});

test("the scripted selection accepts only its advertised effort", () => {
  const select = (value: string) => dispatch("thread.model-selection.set", {
    modelSelection: { instanceId: "codex", model: "gpt-5.4", options: [{ id: "reasoningEffort", value }] },
  });
  assert.ok(select("medium"));
  assert.ok(!select("high"));
});

const second = "run:thread:test%3Ab:ordinal:2";
const message = {
  messageId: "message-1", createdBy: "user", creationSource: "web", attachments: [],
  text: "One more", dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto",
};

test("the native composer can send, steer, resume and manage its own queue", () => {
  const send = (extra: object) => dispatch("message.dispatch", { ...message, ...extra });
  assert.ok(send({}));
  assert.ok(send({ deliveryIntent: "steer" }));
  assert.ok(send({ context: { version: 1, records: [] } }));
  assert.ok(send({ context: { version: 1, records: [{ contextId: "c", kind: "terminal", text: "npm test" }] } }));
  assert.ok(send({ dispatchMode: { type: "steer_active", targetRunId: first } }));
  assert.ok(send({ dispatchMode: { type: "queue_after_active" }, explicitQueue: true }));
  assert.ok(send({ manualContinuationOfRunId: first }));
  for (const extra of [{ manualContinuationOfRunId: other }, { createdBy: "agent" },
    { dispatchMode: { type: "steer_active" } }, { dispatchMode: { type: "restart_active", targetRunId: other } },
    { dispatchMode: { type: "defer_start", workspaceStrategy: { type: "root" } } },
    { attachments: [{ id: "attachment" }] }, { context: { version: 1, records: [{ contextId: "c", kind: "image", attachmentId: "other" }] } },
    { context: { version: 1, records: [{ contextId: "c", kind: "thread", threadId: "test:a" }] } }, { text: null }, { senderThreadId: "test:a" }]) {
    assert.ok(!send(extra));
  }
  assert.ok(dispatch("queued-message.promote-to-steer", { queuedRunId: second, targetRunId: first }));
  assert.ok(dispatch("queued-run.reorder", { runId: second, beforeRunId: null }));
  assert.ok(dispatch("queued-run.edit", { runId: second, text: "Edited", attachments: [] }));
  assert.ok(dispatch("run.interrupt", { runId: first, holdQueue: true }));
  assert.ok(dispatch("thread.stop"));
  assert.ok(dispatch("queue.resume"));
  assert.ok(dispatch("queued-run.start", { runId: second }));
  assert.ok(!dispatch("queued-run.reorder", { runId: second, beforeRunId: other }));
  assert.ok(!dispatch("queued-message.promote-to-steer", { queuedRunId: second, targetRunId: other }));
  assert.ok(!dispatch("queued-run.edit", { runId: second, text: "Edited", attachments: [{}] }));
  assert.ok(!dispatch("queue.resume", { threadId: "test:a" }));
  assert.ok(!dispatch("thread.stop", { stopDelegatedTasks: true }));
  assert.ok(!dispatch("run.interrupt", { runId: first + ":extra" }));
  assert.ok(!dispatch("runtime-request.respond"));
  assert.ok(!dispatch("thread.runtime-mode.set", { runtimeMode: "full-access" }));
  assert.ok(!allowed("server.updateSettings", {}));
});

test("native stream, tool detail and model changes stay on the requested projection", () => {
  const scope = shellScope(threadId);
  const request = (id: string, tag: string) => ({ _tag: "Request", id, tag: "orchestration." + tag,
    payload: { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true } });
  const packet = request("1", "subscribeThread");
  scope.request(packet);
  assert.equal(packet.payload.acceptBoundedSnapshot, false);
  assert.equal(packet.payload.acceptTextDeltas, true);
  const item = { type: "dynamic_tool", threadId, runId: first, toolName: "test", input: {}, outputOmitted: true };
  const update = (type: string, payload: object) => ({ kind: "event", event: { type, threadId, payload } });
  const stream = (...values: object[]) => JSON.stringify({ _tag: "Chunk", requestId: "1", values });
  const frame = stream(update("turn-item.updated", item), update("thread.model-selection-updated", {
    id: threadId, modelSelection: { instanceId: "test", model: "one" },
  }), { kind: "text-delta", sequence: 7, target: "message", id: "m", offset: 3, chunk: " next" });
  assert.equal(scope.response(frame), frame);
  assert.throws(() => scope.response(stream({ kind: "snapshot", projection: { thread: { id: "test:a" } } })));
  const printed = stream(update("turn-item.updated", { ...item, threadId: "test:a" }));
  assert.equal(scope.response(printed), printed);
  assert.throws(() => scope.response(stream({ kind: "event", event: { threadId: "test:a" } })));
  const result = (id: string, value: object) => JSON.stringify({
    _tag: "Exit", requestId: id, exit: { _tag: "Success", value },
  });
  scope.request(request("2", "getThreadProjection"));
  assert.throws(() => scope.response(result("2", { thread: { id: "test:a" } })));
  scope.request(request("3", "getTurnItem"));
  const tool = result("3", { item: { ...item, outputOmitted: false, output: "Done" } });
  assert.equal(scope.response(tool), tool);
  scope.request(request("4", "getTurnItem"));
  assert.throws(() => scope.response(result("4", { item: { ...item, threadId: "test:a" } })));
  for (const tag of ["getThreadProjection", "getThreadFamily", "getTurnItem", "subscribeThread"]) {
    assert.ok(allowed("orchestration." + tag, { threadId, itemId: "tool" }));
    assert.ok(!allowed("orchestration." + tag, { threadId: "test:a", itemId: "tool" }));
  }
});

test("only a helper link is cleared in snapshots, events, projections and item details", () => {
  const scope = shellScope(threadId);
  const detail = { threadId: "printed", targetThreadId: "target", childThreadId: "helper", text: '{"threadId":"printed"}' };
  const row = { threadId, output: [detail, { childThreadId: threadId }] };
  const shown = { ...row, output: [{ ...detail, childThreadId: null }, { childThreadId: threadId }] };
  const projection = (item: object) => ({ thread: { id: threadId }, turnItems: [item] });
  const values = (item: object) => [
    { kind: "snapshot", projection: projection(item) },
    { kind: "event", event: { threadId, type: "turn-item.updated", payload: item } },
  ];
  const exit = (value: object) => ({ _tag: "Exit", requestId: "id", exit: { _tag: "Success", value } });
  const packet = (tag: string, item: object) => tag === "subscribeThread"
    ? { _tag: "Chunk", requestId: "id", values: values(item) }
    : exit(tag === "getThreadProjection" ? projection(item) : { item });
  for (const tag of ["getThreadProjection", "getTurnItem", "subscribeThread"]) {
    scope.request({ _tag: "Request", id: "id", tag: "orchestration." + tag, payload: { threadId } });
    const json = JSON.stringify(packet(tag, row));
    const binary = tag !== "getTurnItem";
    const result = scope.response(binary ? Buffer.from(json) : json);
    assert.equal(Buffer.isBuffer(result), binary);
    const delivered = JSON.parse(result.toString());
    checkThread(delivered, threadId);
    assert.deepEqual(delivered, packet(tag, shown));
  }
  assert.throws(() => checkThread({ threadId, context: { records: [detail] } }, threadId), /Foreign/);
  assert.throws(() => checkThread({ threadId, data: packet("subscribeThread", row) }, threadId), /Foreign/);
  assert.throws(() => checkThread({ threadId, ...packet("subscribeThread", row) }, threadId), /Foreign/);
});

test("expanded commands receive T3 output only on their own thread", () => {
  const tag = "orchestration.subscribeCommandOutput";
  const payload = { threadId, itemId: "turn-item:provider:test:native-item:1" };
  assert.ok(allowed(tag, payload));
  assert.ok(!allowed(tag, { ...payload, threadId: "test:a" }));
  assert.ok(!allowed(tag, { ...payload, sourceThreadId: "test:a" }));
  assert.ok(!allowed(tag, { threadId }));
  const scope = shellScope(threadId);
  scope.request({ _tag: "Request", id: "5", tag, payload });
  const output = JSON.stringify({ _tag: "Chunk", requestId: "5", values: [
    { kind: "replace", text: "Checking", running: true, truncated: false },
    { kind: "append", text: " complete", running: false, truncated: false },
  ] });
  assert.equal(scope.response(output), output);
});
