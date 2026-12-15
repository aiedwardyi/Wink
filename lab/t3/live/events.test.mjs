import assert from "node:assert/strict";
import test from "node:test";

import { observe as textEvents, threadProjection } from "../runtime/projection.mjs";
import { createEvents } from "./events.mjs";

const scope = {
  threadId: "chat", botId: "bot", t3ThreadId: "native", runId: "run", requesterId: "page",
  attemptId: "try-1", attemptOrdinal: 1, provider: "codex", turnId: "send",
};
const run = {
  threadId: scope.t3ThreadId, id: scope.runId, userMessageId: "input", status: "running",
  rootNodeId: "root", activeAttemptId: scope.attemptId, providerInstanceId: "local",
};
const attempt = {
  id: scope.attemptId, runId: run.id, attemptOrdinal: 1, rootNodeId: run.rootNodeId,
  providerTurnId: "turn", providerInstanceId: run.providerInstanceId, status: "running",
};
const start = "2025-01-01T00:00:00.000Z";
const end = "2025-01-01T00:00:01.000Z";
function item(type, fields = {}) {
  return {
    type, id: type, ordinal: 1, runId: run.id, threadId: run.threadId, nodeId: "tool-node",
    providerTurnId: "turn", startedAt: start, updatedAt: start, status: "running", ...fields,
  };
}

function setup() {
  const events = [], helpers = [], requests = [];
  const observer = createEvents({
    publish: (event, owner) => events.push({ event, owner }),
    onHelper: (event, owner) => helpers.push({ event, owner }),
    onConsent: (snapshot, owner) => requests.push({ snapshot, owner }),
  });
  return { ...observer, events, helpers, requests };
}

test("subscription replay keeps one tool lifecycle and leaves the continuous answer to the text projection", () => {
  const { observe, events } = setup();
  const projection = threadProjection(run.threadId);
  const command = item("command_execution", { input: "example", output: "private output" });
  const reply = item("assistant_message", { ordinal: 2, text: "one" });
  const state = { threadId: run.threadId, runId: run.id, messageId: run.userMessageId };
  const read = () => {
    const snapshot = projection.read(run.id);
    observe(snapshot, scope);
    observe(structuredClone(snapshot), scope);
    return textEvents(state, snapshot);
  };
  projection.update([{ kind: "snapshot", snapshotSequence: 1, projection: {
    thread: { id: run.threadId }, runs: [run], attempts: [attempt], nodes: [],
    providerTurns: [{ id: "turn", nodeId: run.rootNodeId }], turnItems: [command, reply],
  } }]);
  assert.deepEqual(read(), [{ type: "delta", text: "one" }]);
  const frame = (sequence, payload) => ({
    kind: "event", sequence, event: { type: "turn-item.updated", threadId: run.threadId, payload },
  });
  projection.update([
    frame(2, { ...command, status: "completed", completedAt: end, updatedAt: end, exitCode: 0 }),
    frame(3, { ...reply, text: "one two" }), frame(2, command),
  ]);
  assert.deepEqual(read(), [{ type: "delta", text: " two" }]);
  assert.deepEqual(events.map(({ event }) => event.type), ["item.started", "item.completed"]);
  const [opened, closed] = events.map(({ event }) => event);
  assert.equal(opened.itemType, "tool");
  assert.equal(opened.threadId, scope.threadId);
  assert.equal(opened.providerInstanceId, "local");
  assert.equal(opened.turnId, scope.turnId);
  assert.equal(opened.itemId, closed.itemId);
  assert.notEqual(opened.eventId, closed.eventId);
  assert.equal(closed.ok, true);
  assert.equal(closed.durationMs, 1000);
  assert.deepEqual(events[0].owner, scope);
  assert.doesNotMatch(JSON.stringify(events), /private output|one two/);
});

function snapshot(items, changes = {}) {
  return {
    run, attempt,
    items: items.map(row => ({ rootNodeId: run.rootNodeId, ...row })),
    ...changes,
  };
}

const helper = item("subagent", {
  subagentId: "tool-node", origin: "provider_native", driver: "codex", providerInstanceId: "local",
  childThreadId: "child", prompt: "private task", progress: "reading", result: null,
});
const request = item("approval_request", {
  status: "waiting", requestId: "permission", requestKind: "command", prompt: "private question",
});

test("only projected tools open activities, including calls already completed in a batch", () => {
  const { observe, events } = setup();
  const rows = [
    item("dynamic_tool", { toolName: "inspect", input: { field: "private" }, status: "completed" }),
    item("file_change", { status: "cancelled", fileName: "private" }),
    item("file_search", { status: "failed" }),
    item("web_search", { status: "completed" }),
    item("command_execution", { status: "completed", exitCode: 2 }),
    item("command_execution", { id: "declined", status: "completed", toolNonExecutionKind: "declined" }),
    item("command_execution", { id: "failed", status: "completed", outputIndicatesFailure: true }),
    item("command_execution", { id: "pending", status: "pending" }),
    item("system_notice"), item("user_message"), item("unknown"), item("checkpoint"),
  ];
  observe(snapshot(rows), scope);
  observe(snapshot(rows), scope);
  observe(snapshot(rows.map(row => ({ ...row, status: "running" })).slice(0, 7)), scope);
  const starts = events.filter(({ event }) => event.type === "item.started").map(({ event }) => event);
  assert.deepEqual(starts.map(event => event.title), ["inspect", "edit", "file_search", "web_search", "shell", "shell", "shell"]);
  assert.deepEqual(events.filter(({ event }) => event.type === "item.completed").map(({ event }) => event.ok),
    [true, false, false, true, false, false, false]);
  assert.equal(new Set(starts.map(event => event.itemId)).size, 7);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("progress extends reasoning, updates one plan and keeps commentary apart from answers", () => {
  const { observe, events } = setup();
  const reasoning = item("reasoning", { text: "First " });
  const plan = item("todo_list", { steps: [{ status: "pending" }, { status: "running" }] });
  const aside = item("assistant_message", { phase: "commentary", text: "Checking." });
  observe(snapshot([reasoning, plan, aside]), scope);
  const more = { ...reasoning, text: "First second", updatedAt: end };
  const next = { ...plan, steps: [{ status: "completed" }, { status: "running" }], updatedAt: end };
  observe(snapshot([more, next]), scope);
  observe(snapshot([more, next]), scope);
  observe(snapshot([reasoning, plan]), scope);
  const final = snapshot([
    { ...more, status: "completed" }, { ...next, status: "completed" },
    { ...aside, status: "completed" }, { ...aside, id: "background", status: "completed", delivery: "async" },
    item("assistant_message", { id: "answer", status: "completed", phase: "final_answer", text: "Answer" }),
  ]);
  observe(final, scope);
  observe(final, scope);
  const output = events.map(row => row.event);
  const deltas = output.filter(event => event.type === "content.delta");
  assert.ok(deltas.every(event => event.streamKind === "reasoning_text"));
  assert.equal(deltas.map(event => event.delta).join(""), "First second");
  const updates = output.filter(event => event.itemType === "tool");
  assert.deepEqual(updates.map(event => event.type), ["item.started", "item.updated", "item.completed"]);
  assert.equal(new Set(updates.map(event => event.itemId)).size, 1);
  assert.equal(updates[1].raw.payload.summary, "1 of 2 steps complete");
  const comments = output.filter(event => event.itemType === "assistant_text");
  assert.deepEqual(comments.map(event => [event.phase, event.text]), [["commentary", "Checking."]]);
});

test("helper updates and permission settlement stay on their respective callbacks under replay", () => {
  const { observe, helpers, requests, events, finish } = setup();
  const notice = item("notification", {
    source: { kind: "delegated_task", taskIds: ["tool-node"] }, status: "completed", outcome: "updated",
  });
  const question = item("user_input_request", { status: "waiting", requestId: "question", questions: [] });
  const first = snapshot([helper, request, question, notice, item("notification", { id: "system", source: { kind: "system" } })]);
  observe(first, scope);
  observe(structuredClone(first), scope);
  assert.deepEqual(requests[0].snapshot.items.map(row => row.requestId), ["permission", "question"]);
  assert.deepEqual(requests[0].owner, scope);
  const progress = { ...helper, progress: "checking", updatedAt: end };
  observe(snapshot([progress, request, question]), scope);
  const completed = snapshot([
    { ...progress, status: "completed", result: "private result" },
    { ...request, status: "completed", updatedAt: end }, { ...question, status: "cancelled", updatedAt: end },
  ]);
  observe(completed, scope);
  observe(first, scope);
  observe(completed, scope);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].snapshot.items.map(row => row.status), ["completed", "cancelled"]);
  assert.deepEqual(helpers.map(({ event }) => event.type), ["subagent", "notification", "subagent", "subagent"]);
  assert.equal(helpers.at(-1).event.result, "private result");
  assert.deepEqual(helpers.at(-1).owner, scope);
  finish(scope);
  finish(scope);
  assert.equal(requests.length, 3);
  assert.equal(requests.at(-1).snapshot, null);
  assert.deepEqual(events, []);
});

test("a missing request closes the prompt and a later replay cannot open it again", () => {
  const { observe, requests } = setup();
  observe(snapshot([request]), scope);
  observe(snapshot([]), scope);
  observe(snapshot([request]), scope);
  assert.deepEqual(requests.map(row => row.snapshot.items.length), [1, 0]);
});

test("foreign items and changes to an established route cannot publish, close or redirect work", () => {
  const { observe, finish, events, helpers, requests } = setup();
  const call = item("web_search");
  const active = snapshot([call, helper, request]);
  observe(snapshot([]), scope);
  for (const change of [
    { threadId: "other" }, { botId: "other" }, { groupId: "room" }, { groupId: "" },
    { runId: "other" }, { t3ThreadId: "other" }, { attemptId: "other" }, { attemptOrdinal: 2 },
    { requesterId: "other" }, { turnId: "other" }, { provider: "other" },
  ]) {
    observe(active, { ...scope, ...change });
    finish({ ...scope, ...change });
  }
  for (const change of [
    { threadId: "other" }, { rootNodeId: "other" }, { runId: "other" }, { providerTurnId: "other" },
  ]) observe(snapshot(active.items.map(row => ({ ...row, ...change }))), scope);
  for (const change of [{ status: "queued" }, { status: "preparing" }, { activeAttemptId: "old" }]) {
    observe({ ...active, run: { ...run, ...change } }, scope);
  }
  for (const change of [{ runId: "other" }, { status: "superseded" }, { providerInstanceId: "other" }]) {
    observe({ ...active, attempt: { ...attempt, ...change } }, scope);
  }
  assert.deepEqual([events.length, helpers.length, requests.length], [0, 0, 0]);
  observe(active, scope);
  assert.deepEqual([events.length, helpers.length, requests.length], [1, 1, 1]);
  const room = { ...scope, groupId: "room", threadId: "group-chat", t3ThreadId: "native-room" };
  const copy = threadId => ({
    ...active, run: { ...run, threadId }, items: active.items.map(row => ({ ...row, threadId })),
  });
  observe(copy(room.t3ThreadId), room);
  observe(copy("foreign"), { ...scope, t3ThreadId: "foreign", groupId: "room" });
  assert.deepEqual([events.length, helpers.length, requests.length], [2, 2, 2]);
  assert.notEqual(events[0].event.itemId, events[1].event.itemId);
  assert.equal(events[1].event.threadId, room.threadId);
  assert.deepEqual(helpers[1].owner, room);
  assert.deepEqual(requests[1].owner, room);
});

test("a steering restart retires pending work before replacement output and ignores late cleanup", () => {
  const { observe, finish, events, requests, helpers } = setup();
  const before = snapshot([item("command_execution"), request, helper]);
  observe(before, scope);
  const next = { ...scope, attemptId: "try-2", attemptOrdinal: 2, turnId: "try-2" };
  const rootNodeId = "next-root";
  const after = {
    run: { ...run, rootNodeId, activeAttemptId: next.attemptId },
    attempt: { ...attempt, rootNodeId, id: next.attemptId, attemptOrdinal: 2 },
    items: [...before.items, ...before.items.map(row => ({ ...row, rootNodeId }))],
  };
  observe({ ...after, attempt: { ...after.attempt, status: "pending" } }, next);
  observe(snapshot([item("web_search")]), scope);
  assert.deepEqual(events.map(({ event }) => event.type), ["item.started", "item.completed"]);
  assert.equal(events[1].event.ok, false);
  assert.equal(requests.at(-1).snapshot, null);
  observe(after, next);
  observe(before, scope);
  finish(scope);
  observe({ ...after, run: { ...after.run, status: "completed" } }, next);
  assert.equal(events.length, 3);
  assert.equal(helpers.length, 2);
  assert.equal(requests.length, 3);
  assert.equal(events[2].owner.attemptId, next.attemptId);
  assert.notEqual(events[0].event.itemId, events[2].event.itemId);
  const done = {
    run: { ...after.run, status: "completed" }, attempt: { ...after.attempt, status: "completed" },
    items: after.items.map(row => ({ ...row, status: "completed", completedAt: end, updatedAt: end })),
  };
  observe(done, next);
  observe(done, next);
  observe(after, next);
  finish(next);
  assert.equal(helpers.length, 3);
  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1).snapshot, null);
  assert.equal(events.length, 4);
  assert.equal(events.at(-1).event.ok, true);
});

test("interruption, cancellation, failure and rollback close active tools once without new work", () => {
  for (const status of ["interrupted", "failed", "cancelled", "rolled_back"]) {
    const { observe, finish, events, helpers, requests } = setup();
    const active = snapshot([item("dynamic_tool"), request]);
    observe(active, scope);
    const ending = snapshot([item("web_search"), helper, request], {
      run: { ...run, status }, attempt: { ...attempt, status: status === "rolled_back" ? "completed" : status },
    });
    observe(ending, scope);
    observe(ending, scope);
    finish(scope);
    observe(active, scope);
    assert.deepEqual(events.map(({ event }) => event.type), ["item.started", "item.completed"]);
    assert.equal(events[1].event.ok, false);
    assert.equal(events[0].event.itemId, events[1].event.itemId);
    assert.equal(helpers.length, 0);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].snapshot, null);
  }
});

test("finish covers subscription loss and Stop before the first observation", () => {
  for (const started of [true, false]) {
    const { observe, finish, events, requests } = setup();
    const active = snapshot([item("file_change"), request]);
    if (started) observe(active, scope);
    finish(scope);
    observe(active, scope);
    finish(scope);
    assert.equal(events.length, started ? 2 : 0);
    assert.equal(requests.length, started ? 2 : 0);
  }
});

test("no default sinks or synthetic success for invalid projections", () => {
  assert.throws(() => createEvents({ publish() {} }), TypeError);
  const { observe, events, helpers, requests } = setup();
  const active = snapshot([helper, request, item("file_search")]);
  observe(active);
  observe(active, { ...scope, requesterId: "" });
  observe({ ...active, attempt: undefined }, scope);
  observe({ ...active, run: undefined }, scope);
  observe({ ...active, items: undefined }, scope);
  observe(snapshot([null, {}, item("web_search", { updatedAt: "unknown" })]), scope);
  assert.deepEqual([events, helpers, requests], [[], [], []]);
});

test("distinct helper progress within one clock tick survives replay and remains private", () => {
  const { observe, events, helpers } = setup();
  const second = { ...helper, progress: "checking" };
  observe(snapshot([helper]), scope);
  observe(snapshot([second]), scope);
  observe(snapshot([second]), scope);
  observe(snapshot([helper]), scope);
  const delegated = { ...second, id: "delegated", nodeId: "task", subagentId: "task",
    providerTurnId: null, driver: "claude", origin: "app_owned", childThreadId: "other-child" };
  const wake = item("notification", { status: "completed", outcome: "completed",
    source: { kind: "background_task", work: "subagent", childThreadId: "child" } });
  observe(snapshot([delegated, wake]), scope);
  assert.deepEqual(helpers.map(row => row.event.progress), ["reading", "checking", "checking", undefined]);
  assert.equal(helpers[2].event.childThreadId, "other-child");
  assert.deepEqual(events, []);
});

test("stream masking spans reasoning chunks and activity excludes raw inputs and outputs", () => {
  const { observe, events } = setup();
  const marker = "syntheticvalue0123456789";
  const text = "Bearer " + marker;
  observe(snapshot([item("reasoning", { text: text.slice(0, 12) })]), scope);
  observe(snapshot([
    item("reasoning", { text, status: "completed", updatedAt: end }),
    item("assistant_message", { text, phase: "commentary", status: "completed" }),
    item("command_execution", { input: marker, output: marker, status: "completed" }),
    item("dynamic_tool", { toolName: "inspect", input: { value: marker }, output: marker }),
  ]), scope);
  assert.ok(events.length > 3);
  assert.ok(!JSON.stringify(events).includes(marker));
  assert.ok(!events.map(row => row.event.delta).join("").includes(marker));
});
