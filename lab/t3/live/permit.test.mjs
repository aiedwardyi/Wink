import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { openT3 } from "../runtime.mjs";
import { connectActivities } from "./connect-activities.mjs";

const input = { threadId: "chat", messageId: "send", engine: "local", model: "sample", mode: "queue", text: "ask" };
const payload = { type: "runtime-request.respond", commandId: "command", threadId: "native",
  requestId: "ask", decision: "accept" };

async function setup(t, { page = "phone", failReceipt = false, ...hooks } = {}) {
  const state = { frames: [], sequence: 0, opens: 0 };
  const run = { id: "run", threadId: "native", userMessageId: "message", activeAttemptId: "attempt",
    rootNodeId: "root", providerInstanceId: input.engine, status: "waiting" };
  const attempt = { id: run.activeAttemptId, runId: run.id, rootNodeId: run.rootNodeId, attemptOrdinal: 1,
    providerInstanceId: input.engine, providerTurnId: "provider", status: "running" };
  const item = { id: "item", threadId: run.threadId, runId: run.id, nodeId: run.rootNodeId,
    providerTurnId: attempt.providerTurnId, type: "approval_request", requestId: payload.requestId,
    status: "waiting", requestKind: "command", prompt: "Inspect?" };

  function reply({ name, arguments: args }) {
    switch (name) {
      case "t3_project_list": return { projects: [{ id: "project", workspaceRoot: "isolated" }] };
      case "t3_thread_launch": return { projectId: "project", threadId: run.threadId, modelSelection: args.modelSelection };
      case "t3_thread_send": return { threadId: run.threadId, messageId: run.userMessageId, runId: run.id, delivery: "started" };
      case "t3_thread_interrupt": return { runId: run.id, status: "interrupt_requested" };
      default: assert.fail(name);
    }
  }
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/rpc")) return Response.json({ ticket: "synthetic" });
    const { id, method, params } = JSON.parse(options.body);
    const result = method === "tools/call" ? { structuredContent: reply(params) } : {};
    return Response.json({ id, result });
  });
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen()); }
    close() {}
    send(raw) {
      const { _tag, id } = JSON.parse(raw);
      if (_tag !== "Request") return;
      state.project = (...turnItems) => {
        const projection = { thread: { id: run.threadId }, runs: [run], attempts: [attempt],
          nodes: [], providerTurns: [], turnItems };
        const values = [{ kind: "snapshot", snapshotSequence: ++state.sequence, projection }];
        this.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: id, values }) });
      };
      state.project();
    }
  };

  function control(use) {
    state.opens++;
    const socket = {
      close() {},
      send(raw) {
        const frame = JSON.parse(raw);
        state.frames.push(frame);
        const sequence = state.replySequence ?? state.sequence + 1;
        this.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: frame.id,
          exit: { _tag: "Success", value: { sequence } } }) });
      },
    };
    queueMicrotask(() => socket.onopen());
    return use(socket);
  }
  const live = {
    provider: {}, select: value => value,
    receipts: {
      reserve: () => ({ key: "key", state: "new" }),
      accept() { if (failReceipt) throw new Error("Receipt unavailable"); },
    },
    startServer: cwd => ({ cwd, origin: "http://127.0.0.1:5090", closed: new Promise(() => {}), control, close() {} }),
    onProjection(snapshot, scope) {
      state.scope = { ...scope, requesterId: page, providerInstanceId: input.engine,
        botId: "bot", turnId: "send", provider: "codex" };
      state.observe?.(snapshot, state.scope);
    },
    ...hooks,
  };
  const runtime = await openT3({ root: "isolated", onEvent() {}, live });
  t.after(() => runtime.close());
  const sent = runtime.send(input, page);
  if (failReceipt) await assert.rejects(sent, /Receipt unavailable/);
  else await sent;
  state.project(item);
  return { runtime, state, run, attempt, item, scope: state.scope, project: state.project };
}

test("chat answers once through the live control socket and waits for the projection", async t => {
  const { runtime, state, item, project } = await setup(t);
  assert.equal(typeof runtime.approve, "function");
  assert.equal(runtime.respond, undefined);
  const events = [];
  const activities = connectActivities({ command: runtime.approve });
  state.observe = (snapshot, scope) => activities.observe(snapshot, scope, frame => events.push(frame.event));
  project(item);
  const decision = { requestId: item.requestId, behavior: "allow" };
  assert.equal(await activities.respond("desk", decision), "unavailable");
  const result = activities.respond("phone", decision);
  await setImmediate();
  assert.deepEqual(events.map(event => event.type), ["request.opened"]);
  assert.equal(state.frames.length, 1);
  const [frame] = state.frames;
  assert.equal(frame.tag, "orchestration.dispatchCommand");
  assert.deepEqual(frame.payload, { ...payload, commandId: frame.id });
  project({ ...item, status: "completed" });
  assert.equal(await result, "allowed-once");
  assert.equal(events.at(-1).source, "user");
});

test("only the exact current activity can submit a one-time decision", async t => {
  const { runtime, state, scope, item, project } = await setup(t);
  for (const key of [...Object.keys(runtime.scope("chat", "run")), "requesterId", "providerInstanceId"]) {
    await assert.rejects(runtime.approve(payload, { ...scope, [key]: key === "attemptOrdinal" ? 2 : "foreign" }));
  }
  for (const patch of [{ type: "run.interrupt" }, { commandId: "" }, { requestId: "other" },
    { threadId: "other" }, { decision: "acceptForSession" }, { extra: true }]) {
    await assert.rejects(runtime.approve({ ...payload, ...patch }, scope));
  }
  assert.equal(state.opens, 0);
  const decline = { ...payload, decision: "decline" };
  const pending = runtime.approve(decline, scope);
  decline.decision = "accept";
  await assert.rejects(runtime.approve(payload, scope));
  await setImmediate();
  assert.equal(state.frames[0].payload.decision, "decline");
  project({ ...item, status: "cancelled" });
  assert.equal(await pending, state.sequence);
  project(item);
  await assert.rejects(runtime.approve(payload, scope));
  assert.equal(state.frames.length, 1);
});

test("an edited request or a replacement attempt expires before socket open", async t => {
  const { runtime, state, scope, item, project, run, attempt } = await setup(t);
  const pending = runtime.approve(payload, scope);
  project({ ...item, prompt: "Changed" });
  project(item);
  await assert.rejects(pending);
  await assert.rejects(runtime.approve(payload, scope));
  const next = { ...item, id: "second", requestId: "next" };
  project(next);
  const second = runtime.approve({ ...payload, requestId: next.requestId, commandId: "other" }, scope);
  attempt.id = run.activeAttemptId = "replacement";
  attempt.attemptOrdinal++;
  project(next);
  await assert.rejects(second);
  await assert.rejects(runtime.approve({ ...payload, requestId: next.requestId }, state.scope));
  assert.equal(state.frames.length, 0);
});

test("Stop and close revoke pending approvals before the socket opens", async t => {
  for (const action of ["stop", "close"]) {
    await t.test(action, async t => {
      const { runtime, state, scope, item, project } = await setup(t);
      const pending = runtime.approve(payload, scope);
      const ending = action === "stop" ? runtime.stop(scope) : runtime.close();
      await assert.rejects(pending);
      await ending;
      project(item);
      await assert.rejects(runtime.approve(payload, scope));
      assert.equal(state.frames.length, 0);
    });
  }
});

test("direct consent and unobserved runtimes have no chat approval hook", async t => {
  for (const hooks of [{ onConsent() {} }, { onProjection: undefined }]) {
    await t.test(hooks.onConsent ? "direct" : "unobserved", async t => {
      const { runtime } = await setup(t, hooks);
      assert.equal(runtime.approve, undefined);
      assert.equal(typeof runtime.respond, hooks.onConsent ? "function" : "undefined");
    });
  }
});

test("Stop, close and replacement revoke a decision still waiting for projection", async t => {
  for (const action of ["stop", "close", "replace"]) {
    await t.test(action, async t => {
      const { runtime, state, scope, run, attempt, project } = await setup(t);
      const pending = runtime.approve(payload, scope).then(() => "accepted", () => "revoked");
      await setImmediate();
      assert.equal(state.frames.length, 1);
      if (action === "stop") await runtime.stop(scope);
      if (action === "close") await runtime.close();
      if (action === "replace") {
        attempt.id = run.activeAttemptId = "replacement";
        attempt.attemptOrdinal++;
        project();
      }
      assert.equal(await Promise.race([pending, setImmediate("pending")]), "revoked");
    });
  }
});

test("ambiguous requests, unsupported options and lost receipts fail closed", async t => {
  const { runtime, state, scope, item, project } = await setup(t);
  project(item, { ...item, id: "duplicate" });
  await assert.rejects(runtime.approve(payload, scope));
  const requestId = "limited";
  project({ ...item, requestId, options: [{ decision: "acceptAlways" }, { decision: "decline" }] });
  await assert.rejects(runtime.approve({ ...payload, requestId }, scope));
  assert.equal(state.opens, 0);
  state.replySequence = -1;
  const decline = { ...payload, requestId, decision: "decline" };
  await assert.rejects(runtime.approve(decline, scope));
  await assert.rejects(runtime.approve({ ...decline, commandId: "retry" }, scope));
  assert.equal(state.frames.length, 1);
});

test("a send without a requester cannot be claimed by a page", async t => {
  const { runtime, state, scope } = await setup(t, { page: null });
  await assert.rejects(runtime.approve(payload, { ...scope, requesterId: "phone" }));
  assert.equal(state.opens, 0);
});

test("a failed receipt leaves the run stoppable without authorizing approval", async t => {
  const { runtime, state, scope } = await setup(t, { failReceipt: true });
  state.replySequence = 0;
  await assert.rejects(runtime.approve(payload, scope));
  assert.equal(state.opens, 0);
  await runtime.stop(scope);
});

test("chat answers a question once, with answers for exactly its ids", async t => {
  const { runtime, state, item, project, scope } = await setup(t);
  const asked = { ...item, id: "question", requestId: "input", type: "user_input_request", requestKind: undefined,
    prompt: undefined, questions: [{ id: "choice", header: "Confirm", question: "Continue?" }] };
  const events = [];
  const activities = connectActivities({ command: runtime.approve });
  state.observe = (snapshot, current) => activities.observe(snapshot, current, frame => events.push(frame.event));
  project(item, asked);
  const answer = { type: payload.type, commandId: "command", threadId: "native", requestId: "input" };
  for (const answers of [{ choice: "" }, { other: "Yes" }, { choice: "Yes", other: "No" }, {}, ["Yes"]]) {
    await assert.rejects(runtime.approve({ ...answer, answers }, scope), JSON.stringify(answers));
  }
  for (const bad of [{ ...answer, answers: { choice: "Yes" }, decision: "accept" }, { ...answer, decision: "accept" },
    { ...answer, threadId: "other", answers: { choice: "Yes" } }, { ...payload, answers: { choice: "Yes" }, decision: undefined }]) {
    await assert.rejects(runtime.approve(bad, scope), JSON.stringify(bad));
  }
  assert.equal(state.opens, 0);
  const result = activities.respond("phone", { requestId: "input", behavior: "answer", message: "Yes" });
  await setImmediate();
  assert.equal(state.frames.length, 1);
  assert.deepEqual(state.frames[0].payload, { ...answer, commandId: state.frames[0].id, answers: { choice: "Yes" } });
  project(item, { ...asked, status: "completed" });
  assert.equal(await result, "answered");
  project(item, asked);
  await assert.rejects(runtime.approve({ ...answer, commandId: "again", answers: { choice: "Yes" } }, scope));
  assert.equal(state.frames.length, 1);
});
