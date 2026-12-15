import test from "node:test";
import assert from "node:assert/strict";
import { threadProjection } from "../runtime/projection.mjs";
import { openChat, instance } from "./chat.ts";
import { createPager } from "./paging.ts";

const scope = { threadId: "chat", t3ThreadId: "native" };
const root = { id: "run", threadId: "native", rootNodeId: "root", status: "completed" };
const child = { id: "child", threadId: "native", runId: "run", parentNodeId: "root", origin: "provider_native",
  driver: "codex", providerInstanceId: "local", childThreadId: "thread", title: "Designer", model: "small",
  startedAt: null, status: "pending", result: null };
const delegated = { ...child, id: "task", title: "Tester", origin: "app_owned", childThreadId: "delegated" };

async function setup(history = [], tasks = [child], parent = root) {
  const frames = [];
  const chat = await openChat(async () => ({ close() {} }), "", frame => frames.push(structuredClone(frame)), {
    identity: { threadId: "chat", botId: "bot" },
    live: { history, instances: [instance], selection: { instanceId: "codex", model: "gpt-5.4" } },
  });
  const projection = threadProjection("native");
  let sequence = 1;
  projection.update([{ kind: "snapshot", snapshotSequence: sequence, projection: {
    thread: { id: "native" }, runs: [parent], subagents: tasks, attempts: [], providerTurns: [], nodes: [], turnItems: [],
  } }]);
  const { createWorkers } = await import("../../../server/t3/workers.mjs");
  const workers = createWorkers("bot", "chat", chat.worker);
  workers.attach(projection, scope);
  const event = (payload, type = "subagent.updated") => projection.update([{ kind: "event", sequence: ++sequence,
    event: { threadId: "native", type, payload } }]);
  return { chat, workers, frames, event, rows: chat.snapshot().bots[0].messages };
}

test("a native helper keeps one row from pending through a late result and restart", async () => {
  const { frames, rows, event } = await setup();
  const running = { ...child, startedAt: new Date(1000).toISOString(), status: "running" };
  event(running);
  event({ ...running, status: "waiting" });
  const done = { ...running, status: "completed", result: "Ready." };
  event(done);
  event(running);
  assert.deepEqual(frames.map(frame => frame.message.helper.state), ["starting", "working", "waiting", "done"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].helper.result, "Ready.");
  const restored = await setup(rows, [done]);
  assert.deepEqual(restored.rows, rows);
  assert.equal(restored.rows[0].helper.childThreadId, child.childThreadId);
  assert.deepEqual([...restored.workers.children], [child.childThreadId]);
  assert.equal(restored.frames.length, 0);
});

test("a native completion rounded to seconds clears the worker when the reply ends", async () => {
  const running = { ...child, status: "running", startedAt: new Date(1206).toISOString() };
  const { rows, event } = await setup([], [running], { ...root, status: "running" });
  event({ ...running, startedAt: new Date(1000).toISOString(), status: "completed", result: "Ready." });
  assert.equal(rows[0].helper.state, "done");
  assert.equal(rows[0].helper.replyActive, true);
  event(root, "run.updated");
  assert.equal(rows[0].helper.replyActive, false);
});

test("a rounded completion cannot settle a second launch in the same second", async () => {
  const done = { ...child, startedAt: new Date(1000).toISOString(), status: "completed", result: "First." };
  const { rows, event } = await setup([], [done]);
  const resumed = { ...child, startedAt: new Date(1206).toISOString(), status: "running" };
  event(resumed);
  event(done);
  assert.equal(rows[0].helper.state, "working");
  event({ ...resumed, status: "completed", result: "Second." });
  assert.equal(rows[0].helper.result, "Second.");
});

test("a helper finishing before its parent leaves the list when that reply ends", async () => {
  const { rows, event } = await setup([], [delegated], { ...root, status: "running" });
  event({ ...delegated, status: "completed", result: "Ready" });
  assert.equal(rows[0].helper.replyActive, true);
  event(root, "run.updated");
  assert.equal(rows[0].helper.replyActive, false);
  assert.equal(rows[0].helper.childThreadId, "delegated");
});

test("only the current parent projection grants access to a helper page", async () => {
  const { workers, event } = await setup([], [delegated, { ...child, parentNodeId: "other" }]);
  assert.deepEqual([...workers.children], [delegated.childThreadId]);
  workers.attach(threadProjection("native"), scope);
  event({ ...child, status: "running" });
  assert.deepEqual([...workers.children], []);
});

test("T3 task and turn item share a row, with no cross-thread or cross-root updates", async () => {
  const { rows, event } = await setup([], [delegated]);
  event({ ...delegated, type: "subagent", id: "item", subagentId: "task", nodeId: "task" }, "turn-item.updated");
  event({ ...child, threadId: "elsewhere" });
  event({ ...child, parentNodeId: "another" });
  event({ ...delegated, status: "failed", result: "Build failed." });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].helper.state, "failed");
  assert.equal(rows[0].helper.result, "Build failed.");
});

test("a turn item can arrive before the native task reference and supply an omitted result", async () => {
  const { rows, event } = await setup([], []);
  const item = { ...child, type: "subagent", id: "item", subagentId: "child", nodeId: "child" };
  event(item, "turn-item.updated");
  const task = { ...child, nativeTaskRef: { driver: "codex", nativeId: "provider-child" }, status: "completed", resultOmitted: true };
  event(task);
  event({ ...item, status: "completed", childThreadId: "other", result: "Foreign." }, "turn-item.updated");
  assert.equal(rows[0].helper.result, null);
  event({ ...item, status: "completed", result: "Ready." }, "turn-item.updated");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].helper.state, "done");
  assert.equal(rows[0].helper.result, "Ready.");
});

test("an automatic T3 delegation wake contributes its answer once without another user send", async () => {
  const { rows, event } = await setup([], [delegated]);
  event({ ...delegated, status: "completed", result: "Passed." });
  const wake = { ...root, id: "wake", rootNodeId: "next", status: "running" };
  event(wake, "run.created");
  const item = { threadId: "native", runId: "wake", nodeId: "next", status: "completed" };
  event({ ...item, id: "notice", type: "notification", sourceRunId: "run",
    source: { kind: "delegated_task", taskIds: ["task"] }, summary: "Ready" }, "turn-item.updated");
  event({ ...item, id: "answer", type: "assistant_message", text: "Checking." }, "turn-item.updated");
  event({ ...item, id: "more", type: "assistant_message", text: "Tests passed." }, "turn-item.updated");
  event({ ...wake, status: "completed" }, "run.updated");
  event({ ...wake, status: "completed" }, "run.updated");
  assert.deepEqual(rows.map(row => row.kind), ["launch", "text"]);
  assert.equal(rows[1].text, "Checking.\n\nTests passed.");
});

test("the list retains launches outside the loaded transcript page", () => {
  const launch = { id: "worker", kind: "launch", role: "bot", helper: { state: "working" } };
  const messages = [launch, { id: "last", parentId: "worker", kind: "text" }];
  const page = createPager().botPage({ messages, activeLeafId: "last" }, new URLSearchParams("messages=1"));
  assert.deepEqual(page.workerHistory, [launch]);
  assert.equal(page.messages.length, 1);
});

test("pane events retain their full session and never become a second helper", async () => {
  const { chat, rows, frames } = await setup();
  const workerSessionId = "abcdef01-1";
  const launch = { id: "l", role: "bot", kind: "launch", at: 1, text: "Launched Designer\nSession: abcdef01-1" };
  const note = { id: "n", role: "bot", kind: "note", at: 2, workerSessionId,
    text: "[pane abcdef01] from Wink (bot): DONE Designer branch=x sha=y dirty=no" };
  chat.launch(launch);
  chat.launch(launch);
  chat.launch({ ...note, workerSessionId: undefined });
  chat.launch({ ...note, mailbox: { key: "private" } });
  chat.launch(note);
  assert.deepEqual(rows.map(row => row.kind), ["launch", "launch"]);
  assert.deepEqual(frames.map(row => row.kind), ["message", "message", "message.patch"]);
  assert.equal(rows[1].paneEvents.length, 1);
  assert.equal(rows[1].paneEvents[0].workerSessionId, workerSessionId);
  assert.equal(rows[1].paneEvents[0].mailbox, undefined);
  assert.equal(rows.filter(row => row.helper).length, 1);
});
