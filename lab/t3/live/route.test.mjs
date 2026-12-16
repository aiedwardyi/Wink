import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { openT3 } from "../runtime.mjs";
import { startServer } from "../runtime/host.mjs";
import { failedCall } from "../runtime/refusal.mjs";
import { bindLive } from "./bind.mjs";
import { catalog } from "./models.mjs";

test("explicit live mode never falls through to the scripted host", async () => {
  for (const live of [null, {}, false, { startServer, provider, select, receipts: ledger() }]) {
    await assert.rejects(openT3({ root: ".", onEvent() {}, live }), /live/i);
  }
});

const request = { threadId: "wink", messageId: "first", text: "ask", mode: "queue",
  engine: "local", model: "alpha", effort: "low" };
const provider = { binaryPath: "inert", instanceId: "local", model: "beta", effort: "high" };

function select({ instanceId, model, effort }) {
  if (!["local", "second"].includes(instanceId) || !["alpha", "beta"].includes(model) ||
      !["low", "high"].includes(effort)) throw new Error("Unsupported live selection");
  return { instanceId, model, options: [{ id: "reasoningEffort", value: effort }] };
}

function ledger() {
  const entries = new Map();
  return {
    reserve(input) {
      const id = JSON.stringify([input.threadId, input.messageId]);
      const prior = entries.get(id);
      if (prior) {
        assert.deepEqual(input, prior.input);
        return prior;
      }
      const key = "key-" + entries.size;
      entries.set(id, { key, input, state: "uncertain" });
      return { key, state: "new" };
    },
    accept(threadId, messageId, key, receipt) {
      const entry = entries.get(JSON.stringify([threadId, messageId]));
      assert.equal(entry.key, key);
      assert.ok(Object.isFrozen(receipt));
      Object.assign(entry, { state: "accepted", receipt });
    },
  };
}

function harness(t, cwd = "isolated") {
  const calls = [];
  const events = [];
  const changes = new Map();
  const projectId = "project";
  const state = { closed: 0, events, changes, commands: [], createdAt: new Date(0).toISOString() };
  const inputs = name => calls.filter(call => call.name === name).map(call => call.arguments);
  const switched = () => state.commands.map(frame => frame.payload).filter(({ type }) => type === "message.dispatch");
  // A switched message names its model on the control socket, and its run arrives on the live one.
  state.answer = ({ type, threadId, messageId, modelSelection }) => {
    assert.equal(type, "message.dispatch");
    state.selection = modelSelection;
    return state.emit(["run.updated", { id: "run-" + messageId, threadId, userMessageId: messageId, modelSelection,
      rootNodeId: "node-" + messageId, activeAttemptId: null, status: "starting" }],
    ["turn-item.updated", { id: "input-" + messageId, threadId, runId: "run-" + messageId, ordinal: 0,
      type: "user_message", messageId, inputIntent: "turn_start" }]);
  };
  function reply(name, args) {
    const { threadId, modelSelection, runId } = args;
    switch (name) {
      case "t3_project_list": return { projects: [{ workspaceRoot: cwd, id: projectId }] };
      case "t3_thread_launch":
        state.selection = modelSelection;
        return { projectId, threadId: "native-" + inputs(name).length, modelSelection };
      case "t3_thread_read": return { thread: { threadId, projectId, runtimeMode: "approval-required",
        createdAt: state.createdAt, latestRunId: state.run?.id ?? null, archived: false,
        providerInstanceId: state.selection.instanceId, model: state.selection.model } };
      case "t3_thread_configure":
        assert.equal(modelSelection, undefined, "a running reply refuses this");
        return { threadId, runtimeMode: "approval-required", modelSelection: state.selection };
      case "t3_thread_send": return { threadId, runId: "run-" + inputs(name).length,
        messageId: "msg-" + inputs(name).length, delivery: "started" };
      case "t3_thread_interrupt": return { runId, status: "interrupt_requested" };
      default: assert.fail(name);
    }
  }
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/rpc")) return Response.json({ ticket: "local" });
    const { id, method, params } = JSON.parse(options.body);
    if (method !== "tools/call") return Response.json({ id, result: {} });
    calls.push(params);
    const { name, arguments: args } = params;
    const result = reply(name, args);
    const structuredContent = state.respond ? state.respond(name, args, result) : result;
    return Response.json({ id, result: { structuredContent } });
  });
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onopen()); }
    send(raw) {
      const { _tag, id, payload } = JSON.parse(raw);
      if (_tag !== "Request") return;
      const { threadId } = payload;
      let sequence = 0;
      const chunk = values => this.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: id, values }) });
      const update = (runs = [], attempts = [], turnItems = []) => {
        const projection = { thread: { id: threadId, projectId, createdAt: state.createdAt,
          runtimeMode: "approval-required", archivedAt: null, deletedAt: null, ...state.snapshotThread },
          runs, attempts, turnItems, nodes: [], providerTurns: [] };
        const values = [{ kind: "snapshot", snapshotSequence: ++sequence, projection }];
        if (payload.requestCompletionMarker) values.push({ kind: "synchronized" });
        chunk(values);
      };
      state.emit = (...rows) => {
        chunk(rows.map(([type, payload]) => ({ kind: "event", sequence: ++sequence, event: { threadId, type, payload } })));
        return sequence;
      };
      state.drop = () => this.onclose();
      changes.set(threadId, update);
      update(state.run ? [state.run] : [], state.attempt ? [state.attempt] : [], state.items);
    }
    close() {}
  };
  const live = {
    provider, select, receipts: ledger(),
    startServer(root, options) {
      assert.equal(root, cwd);
      assert.deepEqual(options, { provider, browser: options.browser });
      return { origin: "http://127.0.0.1:5090", cwd, closed: new Promise(() => {}),
        control(use) {
          const socket = {
            send(raw) {
              const frame = JSON.parse(raw);
              state.commands.push(frame);
              const sequence = state.answer(frame.payload);
              queueMicrotask(() => this.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: frame.id,
                exit: { _tag: "Success", value: { sequence } } }) }));
            },
            close() {},
          };
          queueMicrotask(() => {
            state.beforeOpen?.();
            socket.onopen();
          });
          return use(socket);
        },
        access: options.browser && { session() {} }, close() { state.closed++; } };
    },
  };
  async function open(browser = false) {
    const runtime = await openT3({ root: cwd, browser, onEvent: event => events.push(event), live });
    t.after(() => runtime.close());
    return runtime;
  }
  return { live, open, inputs, switched, state };
}

function durable(t, instanceId) {
  const root = mkdtempSync(resolve(".omb-scratch/t3-live-"));
  const trial = harness(t, root);
  const { live } = trial;
  const instances = catalog([{ instanceId, driver: "codex", enabled: true, installed: true,
    status: "ready", auth: { status: "unknown" }, models: [
      { slug: "alpha", name: "Alpha", isCustom: false, capabilities: { optionDescriptors: [
        { type: "select", id: "reasoningEffort", options: [{ id: "low" }] },
      ] } },
    ] }]);
  assert.throws(() => bindLive({ root, instances: structuredClone(instances) }), /catalog/);
  function connect() {
    Object.assign(live, bindLive({ root, instances }));
  }
  connect();
  t.after(() => {
    live.close();
    rmSync(root, { recursive: true });
  });
  return { ...trial, root, reconnect() { live.close(); connect(); } };
}

test("service receipts compare private input without storing a recoverable draft", async t => {
  const { open, root, live, reconnect } = durable(t, request.engine);
  const service = { ...request, internal: true, text: "private instructions and notes" };
  const first = await open();
  const receipt = await first.send(service);
  await first.close();
  reconnect();
  const db = new DatabaseSync(resolve(root, "receipts/receipts.sqlite"), { readOnly: true });
  try {
    const { payload } = db.prepare("SELECT payload FROM receipts").get();
    assert.ok(!payload.includes(service.text));
    assert.match(JSON.parse(payload).privateHash, /^[a-f0-9]{64}$/);
  } finally { db.close(); }
  assert.deepEqual(live.receipts.reserve(service).receipt, receipt);
  assert.throws(() => live.receipts.reserve({ ...service, text: "other" }), /Conflicting/);
});

test("a catalog instance can be reserved without admitting an unknown instance or model", async t => {
  const { open, live, inputs } = durable(t, request.engine);
  const runtime = await open();
  assert.equal(runtime.respond, undefined);
  for (const patch of [{ engine: "codex" }, { model: "other" }, { effort: "high" }]) {
    await assert.rejects(runtime.send({ ...request, ...patch }));
    assert.throws(() => live.receipts.reserve({ ...request, ...patch }));
  }
  assert.deepEqual(live.receipts.pending("wink"), []);
  await runtime.send(request);
  assert.equal(inputs("t3_thread_send").length, 1);
});

test("a cold reopen joins the durable registry, snapshot and accepted receipt", async t => {
  const { open, live, reconnect, state, inputs } = durable(t, "codex");
  const input = { ...request, engine: "codex" };
  const first = await open();
  const accepted = await first.send(input);
  const route = first.scope("wink");
  await first.close();
  reconnect();
  state.run = { threadId: route.t3ThreadId, id: accepted.runId, userMessageId: "msg-1",
    rootNodeId: "node", activeAttemptId: "attempt", status: "running" };
  state.attempt = { id: "attempt", runId: accepted.runId, rootNodeId: "node", attemptOrdinal: 1, status: "running" };
  const item = { id: "answer", threadId: route.t3ThreadId, runId: accepted.runId, nodeId: "node", ordinal: 1,
    type: "assistant_message", messageId: "answer-1", text: "partial" };
  state.items = [item];
  const seen = [];
  live.resume.onResume = projection => seen.push(projection.read(accepted.runId).run);
  const next = await open();
  assert.deepEqual(await next.resume("wink"), route);
  assert.deepEqual(seen, [state.run]);
  assert.deepEqual(await next.send(input), accepted);
  assert.equal(next.scope("wink", accepted.runId).attemptId, "attempt");
  assert.deepEqual(state.events, []);
  state.emit(["turn-item.updated", { ...item, text: "partial answer" }]);
  assert.deepEqual(state.events.map(({ type, messageId, text }) => [type, messageId, text]),
    [["delta", "first", " answer"]]);
  await next.stop({ threadId: "wink", runId: accepted.runId });
  assert.equal(inputs("t3_thread_interrupt")[0].threadId, route.t3ThreadId);
  state.emit(["run.updated", { ...state.run, status: "interrupted" }],
    ["run-attempt.updated", { ...state.attempt, status: "interrupted" }]);
  assert.equal(state.events.at(-1).type, "interrupted");
  assert.equal(next.scope("wink", accepted.runId), undefined);
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.equal(inputs("t3_thread_send").length, 1);
  await next.send({ ...input, messageId: "second" });
  assert.deepEqual(inputs("t3_thread_send").map(entry => entry.threadId), [route.t3ThreadId, route.t3ThreadId]);
});

test("a receipt cannot claim a different native message or launch over a missing mapping", async t => {
  const { open, reconnect, state, inputs, live } = durable(t, request.engine);
  const first = await open();
  await first.send(request);
  await first.close();
  reconnect();
  state.run = { threadId: "native-1", id: "run-1", userMessageId: "other",
    rootNodeId: "node", activeAttemptId: null, status: "queued" };
  const next = await open();
  await assert.rejects(next.send(request), /input/);
  await next.close();
  reconnect();
  live.receipts.accept("missing", "first", live.receipts.reserve({ ...request, threadId: "missing" }).key,
    { runId: "other", delivery: "started" }, { threadId: "missing", projectId: "project",
      t3ThreadId: "lost", t3MessageId: "native-message" });
  const last = await open();
  await assert.rejects(last.send({ ...request, threadId: "missing", messageId: "new" }), /mapping/);
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.equal(inputs("t3_thread_send").length, 1);
});

test("a send cut before intake keeps its key and order after reopening both stores", async t => {
  const { open, reconnect, state, inputs, live } = durable(t, request.engine);
  state.respond = (name, args, result) => {
    if (name === "t3_thread_send") throw new Error("Lost reply");
    return result;
  };
  const first = await open();
  await assert.rejects(first.send(request), /Lost reply/);
  await first.close();
  reconnect();
  const key = live.receipts.pending("wink")[0].key;
  state.respond = undefined;
  const next = await open();
  await next.send(request);
  await next.send({ ...request, messageId: "second", text: "next" });
  const sends = inputs("t3_thread_send");
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.deepEqual(sends.map(row => row.message), ["ask", "ask", "next"]);
  assert.deepEqual(sends.slice(0, 2).map(row => row.clientRequestId), [key, key]);
  assert.deepEqual(live.receipts.pending("wink"), []);
});

test("a second connection failure keeps the key but a missing engine record ends delivery", async t => {
  const { open, state, inputs, live } = durable(t, request.engine);
  const runtime = await open();
  const missing = failedCall("t3_thread_send", JSON.stringify({ code: "thread_not_found", message: "gone" }));
  for (const failure of [new Error("Lost reply"), new TypeError("Offline", { cause: { code: "ECONNREFUSED" } }), missing]) {
    state.respond = (name, args, result) => {
      if (name === "t3_thread_send") throw failure;
      return result;
    };
    await assert.rejects(runtime.send(request), error => error === failure && !!error.uncertain === (failure === missing));
  }
  const [{ key }] = live.receipts.pending("wink");
  assert.deepEqual(inputs("t3_thread_send").map(row => row.clientRequestId), [key, key, key]);
  state.respond = undefined;
  await runtime.send({ ...request, messageId: "second" });
});

test("the first reconnect rejects foreign scope, changed generation and unvetted configuration before sending", async t => {
  const { open, reconnect, state, inputs, live } = durable(t, request.engine);
  const first = await open();
  await first.send(request);
  await first.close();
  reconnect();
  const next = await open();
  const second = { ...request, messageId: "second" };
  for (const patch of [{ threadId: "foreign" }, { projectId: "foreign" }, { archived: true }, { readOnly: true },
    { runtimeMode: "full-access" }, { latestRunId: undefined }, { latestRunId: " " }, { createdAt: "invalid" },
    { createdAt: new Date(1).toISOString() }, { providerInstanceId: "unknown" }, { model: "unknown" }]) {
    state.respond = (name, args, result) => name === "t3_thread_read"
      ? { thread: { ...result.thread, ...patch } } : result;
    await assert.rejects(next.send(second), /target|mismatch|selection/);
  }
  for (const patch of [{ threadId: "foreign" }, { runtimeMode: "full-access" },
    { modelSelection: { ...state.selection, options: [{ id: "other", value: "low" }] } }]) {
    state.respond = (name, args, result) => name === "t3_thread_configure" ? { ...result, ...patch } : result;
    await assert.rejects(next.send(second), /selection|options/);
  }
  assert.deepEqual(live.receipts.pending("wink"), []);
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.equal(inputs("t3_thread_send").length, 1);
});

test("a foreign snapshot or missing latest run never attaches to the durable route", async t => {
  const { open, reconnect, state, inputs, live } = durable(t, request.engine);
  const first = await open();
  await first.send(request);
  await first.close();
  for (const patch of [{ id: "other" }, { projectId: "other" }, { createdAt: new Date(1).toISOString() },
    { runtimeMode: "full-access" }, null]) {
    reconnect();
    live.resume.onResume = () => assert.fail("unexpected attachment");
    state.snapshotThread = patch;
    if (!patch) state.respond = (name, args, result) => name === "t3_thread_read"
      ? { thread: { ...result.thread, latestRunId: "missing" } } : result;
    const next = await open();
    await assert.rejects(next.resume("wink"), /history/);
    await next.close();
  }
  assert.equal(inputs("t3_thread_send").length, 1);
});

test("only a projected approval on the initiating page and latest attempt can reach control", async t => {
  const { open, live, state } = durable(t, request.engine);
  const notices = [];
  live.onConsent = (event, scope) => notices.push({ event, scope });
  const runtime = await open();
  const { runId } = await runtime.send(request, "page");
  const threadId = runtime.scope("wink").t3ThreadId;
  const providerInstanceId = request.engine;
  function ask(ordinal, instance = providerInstanceId) {
    const rootNodeId = "node-" + ordinal;
    const providerTurnId = "turn-" + ordinal;
    const activeAttemptId = "attempt-" + ordinal;
    const run = { threadId, id: runId, activeAttemptId, userMessageId: "msg-1", rootNodeId,
      providerInstanceId: instance, status: "waiting" };
    const attempt = { id: activeAttemptId, runId, rootNodeId, providerInstanceId: instance, providerTurnId,
      attemptOrdinal: ordinal, status: "running" };
    const item = { threadId, runId, nodeId: rootNodeId, providerTurnId, ordinal, id: "item-" + ordinal,
      type: "approval_request", requestKind: "command", requestId: "ask-" + ordinal, status: "waiting" };
    state.emit(["run.updated", run], ["run-attempt.updated", attempt], ["turn-item.updated", item]);
    state.answer = () => state.emit(["turn-item.updated", { ...item, status: "completed" }]);
    return notices.at(-1)?.scope;
  }
  ask(1, "foreign");
  assert.equal(notices.length, 0);
  const target = ask(1);
  const decision = { requestId: "ask-1", behavior: "allow" };
  assert.equal(notices[0].event.type, "request.opened");
  for (const field of Object.keys(target)) {
    assert.equal(await runtime.respond({ ...target, [field]: "foreign" }, decision), "unavailable");
  }
  assert.equal(await runtime.respond(target, { ...decision, requestId: "invented" }), "unavailable");
  assert.equal(await runtime.respond(target, { ...decision, behavior: "answer" }), "unavailable");
  state.beforeOpen = () => ask(2);
  assert.equal(await runtime.respond(target, decision), "unavailable");
  state.beforeOpen = undefined;
  assert.equal(await runtime.respond(target, decision), "unavailable");
  assert.equal(state.commands.length, 0);
  const latest = notices.at(-1).scope;
  const allow = { ...decision, requestId: "ask-2" };
  assert.equal(await runtime.respond(latest, allow), "allowed-once");
  assert.equal(await runtime.respond(latest, allow), "unavailable");
  const [frame] = state.commands;
  assert.equal(frame.tag, "orchestration.dispatchCommand");
  assert.deepEqual(frame.payload, { type: "runtime-request.respond", commandId: frame.id, threadId,
    requestId: "ask-2", decision: "accept" });
  const last = ask(3);
  await runtime.stop({ threadId: "wink", runId });
  assert.equal(await runtime.respond(last, { ...decision, requestId: "ask-3" }), "unavailable");
  assert.equal(state.commands.length, 1);
});

test("without live dependencies the guarded scripted catalog and receipts stay local", async t => {
  const { live, inputs, switched } = harness(t);
  globalThis.scriptedControl = live.startServer("isolated", { provider, browser: undefined }).control;
  t.after(() => { delete globalThis.scriptedControl; });
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "./runtime/host.mjs" || !context.parentURL.endsWith("/runtime.mjs?scripted")) {
        return next(specifier, context);
      }
      const source = `export function startServer(cwd) {
        return { cwd, origin: "http://127.0.0.1:5090", closed: new Promise(() => {}), close() {},
          control: globalThis.scriptedControl };
      }`;
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    },
  });
  t.after(() => hook.deregister());
  const scripted = await import("../runtime.mjs?scripted");
  const runtime = await scripted.openT3({ root: "isolated", onEvent() {} });
  t.after(() => runtime.close());
  assert.equal(runtime.scope, undefined);
  await assert.rejects(runtime.send(request), /trial engine/);
  await assert.rejects(runtime.send({ ...request, engine: "codex" }), /trial model/);
  const input = { ...request, engine: "codex", model: "gpt-5.4" };
  await assert.rejects(runtime.send({ ...input, mode: "steer" }), /steer/);
  assert.deepEqual(await runtime.send(input), await runtime.send(input));
  await runtime.send({ ...input, messageId: "second", engine: "acp", model: "scripted" });
  assert.deepEqual(inputs("t3_thread_launch")[0].modelSelection, { instanceId: "codex", model: "gpt-5.4" });
  assert.deepEqual(switched().map(call => call.modelSelection), [{ instanceId: "acp", model: "scripted" }]);
  assert.equal(inputs("t3_thread_send").length, 1);
});

test("native and chat launches, effort changes and provider switches all use the catalog", async t => {
  const { open, inputs, switched, state } = harness(t);
  const runtime = await open(true);
  assert.equal(runtime.inner.threadId, "native-1");
  assert.equal(runtime.closed, false);
  await runtime.send(request);
  const route = runtime.scope(request.threadId);
  assert.deepEqual(route, { threadId: "wink", projectId: "project", t3ThreadId: "native-2" });
  assert.ok(Object.isFrozen(route));
  assert.deepEqual(inputs("t3_thread_launch").map(call => call.modelSelection),
    [select(provider), select({ instanceId: "local", model: "alpha", effort: "low" })]);
  for (const change of [{ engine: "other" }, { effort: "other" }, { model: "other" }]) {
    await assert.rejects(runtime.send({ ...request, ...change, messageId: "bad" }), /Unsupported/);
  }
  const high = { ...request, messageId: "next", effort: "high" };
  await assert.rejects(runtime.send({ ...high, mode: "steer" }), /steer/);
  await Promise.all([runtime.send(high), runtime.send({ ...high, messageId: "last", engine: "second" })]);
  assert.deepEqual(switched().map(({ threadId, modelSelection }) => ({ threadId, modelSelection })),
    ["local", "second"].map(instanceId =>
      ({ threadId: route.t3ThreadId, modelSelection: select({ instanceId, model: "alpha", effort: "high" }) })));
  assert.equal(inputs("t3_thread_send").length, 1);
  await Promise.all([runtime.close(), runtime.close()]);
  assert.equal(state.closed, 1);
  assert.equal(runtime.closed, true);
});

test("context changes only the wire text, concurrent and reopened replays return one receipt", async t => {
  const { live, open, inputs } = harness(t);
  live.prepare = async input => {
    assert.deepEqual(input, request);
    assert.ok(Object.isFrozen(input));
    return { instructions: "private context", text: input.text, threadId: "foreign", messageId: "foreign" };
  };
  const runtime = await open();
  const [first, again] = await Promise.all([runtime.send(request), runtime.send(request)]);
  assert.equal(first, again);
  assert.deepEqual(first, { runId: "run-1", delivery: "started" });
  assert.ok(Object.isFrozen(first));
  await assert.rejects(runtime.send({ ...request, effort: "high" }), /Conflicting/);
  await runtime.close();
  const reopened = await open();
  assert.deepEqual(await reopened.send(request), first);
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.deepEqual(inputs("t3_thread_send"), [
    { threadId: "native-1", clientRequestId: "key-0", message: "private context\n\nask", mode: "queue" },
  ]);
});

test("missing acknowledgement prevents a resend across a reopen", async t => {
  const { open, inputs, state } = harness(t);
  state.respond = (name, args, result) => {
    if (name === "t3_thread_send") throw new Error("Lost acknowledgement");
    return result;
  };
  const runtime = await open();
  await assert.rejects(runtime.send(request), /Lost/);
  await assert.rejects(runtime.send(request), /uncertain/);
  await runtime.close();
  const reopened = await open();
  await assert.rejects(reopened.send(request), /uncertain/);
  assert.equal(inputs("t3_thread_send").length, 1);
  assert.equal(inputs("t3_thread_launch").length, 1);
});

function snapshot(update, ordinal, status, text, messageId = "msg-1", attemptStatus = status) {
  const rootNodeId = "root-" + ordinal;
  const activeAttemptId = "attempt-" + ordinal;
  const run = { threadId: "native-1", id: "run-1", userMessageId: messageId, rootNodeId, activeAttemptId, status };
  const attempt = { id: activeAttemptId, runId: run.id, rootNodeId, attemptOrdinal: ordinal, status: attemptStatus };
  const item = { id: "item", threadId: run.threadId, runId: run.id, type: "assistant_message", nodeId: rootNodeId, text };
  update([run], [attempt], [item, { ...item, id: "old", nodeId: "other", text: "old" }]);
}

test("projection and Stop follow the accepted thread and latest attempt only", async t => {
  const { live, open, inputs, state } = harness(t);
  const projections = [];
  live.onProjection = (snapshot, scope) => projections.push({ snapshot, scope });
  const runtime = await open();
  await runtime.send(request);
  await runtime.send({ ...request, threadId: "another" });
  const change = state.changes.get("native-1");
  snapshot(change, 2, "running", "partial");
  const expected = { threadId: "wink", projectId: "project", t3ThreadId: "native-1", messageId: "first",
    t3MessageId: "msg-1", runId: "run-1", attemptId: "attempt-2", attemptOrdinal: 2 };
  assert.deepEqual(projections[0].scope, expected);
  assert.deepEqual(runtime.scope("wink", "run-1"), expected);
  assert.equal(runtime.scope("another", "run-1"), undefined);
  assert.deepEqual(projections[0].snapshot.items.map(item => item.text), ["partial"]);
  snapshot(change, 1, "completed", "stale");
  snapshot(change, 2, "completed", "partial", "msg-1", "running");
  snapshot(change, 2, "running", "wrong", "foreign");
  assert.equal(projections.length, 1);
  await assert.rejects(runtime.stop({ threadId: "another", runId: "run-1" }), /Unknown/);
  await runtime.stop({ threadId: "wink", runId: "run-1" });
  assert.equal(inputs("t3_thread_interrupt")[0].threadId, "native-1");
  snapshot(change, 2, "interrupted", "partial");
  snapshot(change, 2, "completed", "late");
  assert.deepEqual(state.events.map(event => event.type), ["delta", "interrupted"]);
  assert.equal(projections.length, 2);
  assert.equal(runtime.scope("wink", "run-1"), undefined);
  await assert.rejects(runtime.stop({ threadId: "wink", runId: "run-1" }), /finished/);
});

test("a drop between queue pickup and the first attempt preserves the waiting send", async t => {
  const { live, open, state, inputs } = harness(t);
  live.resume = resumeWith(new Map());
  state.respond = (name, args, result) => name === "t3_thread_send" ? { ...result, delivery: "queued" } : result;
  const runtime = await open();
  await runtime.send(request);
  state.run = { id: "run-1", threadId: "native-1", userMessageId: "msg-1", rootNodeId: "root-1",
    activeAttemptId: "attempt-1", status: "starting" };
  state.drop();
  await runtime.resume("wink");
  state.drop();
  assert.deepEqual(state.events, []);
  state.attempt = { id: "attempt-1", runId: "run-1", rootNodeId: "root-1", attemptOrdinal: 1, status: "running" };
  state.run.status = "running";
  await runtime.resume("wink");
  snapshot(state.changes.get("native-1"), 1, "completed", "answer");
  assert.deepEqual(state.events.map(e => e.type), ["delta", "done"]);
  assert.equal(inputs("t3_thread_send").length, 1);
  assert.equal(inputs("t3_thread_interrupt").length, 0);
});

test("a page restart retires the service reply once and stays with the page on reopen", async t => {
  const { live, open, state } = durable(t, "codex");
  live.resume = resumeWith(new Map());
  live.isScreenInput = id => id === "page";
  const runtime = await open();
  await runtime.send({ ...request, engine: "codex" });
  const change = state.changes.get("native-1");
  snapshot(change, 1, "running", "partial");
  snapshot(change, 2, "running", "private", "page");
  snapshot(change, 2, "completed", "private answer", "page");
  assert.deepEqual(state.events.map(e => [e.type, e.messageId, e.attemptId]), [
    ["delta", "first", "attempt-1"], ["interrupted", "first", "attempt-1"],
  ]);
  assert.equal(runtime.scope("wink", "run-1"), undefined);
  await runtime.close();
  snapshot(([run], [attempt], items) => Object.assign(state, { run, attempt, items }), 2, "completed", "private answer", "page");
  const next = await open();
  await next.resume("wink");
  assert.equal(next.scope("wink", "run-1"), undefined);
  assert.equal(state.events.length, 2);
});

test("a steering restart ignores a stale completion on the same run", async t => {
  const { live, open, state } = harness(t);
  const messages = [];
  live.onProjection = (_, scope) => messages.push(scope.messageId);
  const runtime = await open();
  await runtime.send(request);
  const change = state.changes.get("native-1");
  snapshot(change, 1, "running", "partial");
  state.respond = (name, args, result) => {
    assert.equal(name, "t3_thread_send");
    return { ...result, runId: "run-1", delivery: "steered" };
  };
  await runtime.send({ ...request, mode: "steer", messageId: "correction" });
  snapshot(change, 2, "running", "new", "msg-2");
  snapshot(change, 1, "completed", "old");
  snapshot(change, 2, "completed", "new answer", "msg-2");
  assert.deepEqual(messages, ["first", "correction", "correction"]);
  assert.deepEqual(state.events.filter(event => event.type === "done").map(event => event.text), ["new answer"]);
});

function resumeWith(routes, onResume) {
  return {
    registry: {
      lookup: threadId => routes.get(threadId),
      bind: mapping => routes.set(mapping.threadId, mapping),
    },
    async resumeThread({ registry, threadId, projectId, streams, onChange, validate }) {
      const mapping = registry.lookup(threadId);
      assert.equal(mapping.projectId, projectId);
      assert.equal(validate(mapping).threadId, mapping.t3ThreadId);
      assert.throws(() => validate({ ...mapping, threadId: "other" }), /mapping/);
      const projection = await streams.watch(mapping.t3ThreadId, onChange);
      return { ...mapping, projection };
    },
    onResume,
  };
}

test("bind once and resume a projection without creating a run or changing the native thread", async t => {
  const { live, open, inputs } = harness(t);
  const routes = new Map();
  const seen = [];
  live.resume = resumeWith(routes, (projection, scope) => seen.push({ projection, scope }));
  const first = await open();
  assert.equal(await first.resume("wink"), undefined);
  await first.send(request);
  const scope = first.scope("wink");
  assert.deepEqual(routes.get("wink"), scope);
  await first.close();
  const reopened = await open();
  assert.deepEqual(await reopened.resume("wink"), scope);
  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0].projection.read, "function");
  assert.deepEqual(seen[0].scope, scope);
  await reopened.send(request);
  assert.equal(inputs("t3_thread_send").length, 1);
  await reopened.send({ ...request, messageId: "second" });
  assert.deepEqual(inputs("t3_thread_send").map(input => input.threadId), ["native-1", "native-1"]);
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.equal(seen.length, 1);
  routes.set("alias", { ...scope, threadId: "alias" });
  await assert.rejects(reopened.resume("alias"), /owner/);
});

for (const options of [
  [{ id: "reasoningEffort", value: "low" }, { id: "style", value: "short" }],
  { reasoningEffort: "low", style: "short" },
]) test("resume leaves multiple saved options unknown until the next selection (" +
  (Array.isArray(options) ? "list" : "map") + ")", async t => {
  const { live, open, state, switched, inputs } = harness(t);
  live.resume = resumeWith(new Map());
  const first = await open();
  await first.send(request);
  const saved = first.scope("wink");
  await first.close();
  state.selection = { ...state.selection, options };
  const strict = await open();
  await assert.rejects(strict.resume("wink"), /selection|options/);
  await strict.close();
  live.resume.canSelect = () => true;
  const reopened = await open();
  assert.deepEqual(await reopened.resume("wink"), saved);
  assert.equal(switched().length, 0);
  await reopened.send({ ...request, messageId: "next" });
  assert.deepEqual(switched().map(row => row.modelSelection),
    [select({ instanceId: request.engine, model: request.model, effort: request.effort })]);
  assert.equal(inputs("t3_thread_launch").length, 1);
});

test("a removed account can be read but requires a validated replacement before the next send", async t => {
  const { live, open, inputs, switched } = harness(t);
  live.resume = resumeWith(new Map());
  const first = await open();
  await first.send(request);
  const scope = first.scope("wink");
  await first.close();
  const selectCurrent = live.select;
  live.select = value => {
    if (value.instanceId === request.engine) throw new Error("removed");
    return selectCurrent(value);
  };
  live.resume.canSelect = id => id !== request.engine;
  const reopened = await open();
  assert.deepEqual(await reopened.resume("wink"), scope);
  await assert.rejects(reopened.send({ ...request, messageId: "removed" }), /removed/);
  await reopened.send({ ...request, messageId: "replacement", engine: "second" });
  assert.deepEqual(inputs("t3_thread_send").map(row => row.threadId), ["native-1"]);
  assert.deepEqual(switched().map(row => [row.threadId, row.modelSelection.instanceId]), [["native-1", "second"]]);
});

test("a mismatched or native resume target cannot trigger a replacement launch or send", async t => {
  const { live, open, inputs, state } = harness(t);
  const routes = new Map();
  live.resume = resumeWith(routes);
  const runtime = await open(true);
  const mapping = { threadId: "wink", projectId: "project", t3ThreadId: "saved" };
  routes.set("wink", { ...mapping, projectId: "other" });
  await assert.rejects(runtime.send(request), /scope/);
  routes.set("wink", { ...mapping, t3ThreadId: runtime.inner.threadId });
  await assert.rejects(runtime.send(request), /owner/);
  routes.set("wink", mapping);
  state.respond = () => ({ thread: { threadId: "saved", projectId: "other", runtimeMode: "approval-required" } });
  await assert.rejects(runtime.send(request), /target/);
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.equal(inputs("t3_thread_send").length, 0);
});

test("wrong launch effort and mismatched acknowledgements fail closed", async t => {
  const { open, state, inputs } = harness(t);
  state.respond = (name, args, result) => name === "t3_thread_launch"
    ? { ...result, modelSelection: { ...args.modelSelection, options: [] } } : result;
  await assert.rejects(open(true), /selection/);
  assert.equal(state.closed, 1);
  const runtime = await open();
  state.respond = (name, args, result) => name === "t3_thread_send" ? { ...result, threadId: "other" } : result;
  await assert.rejects(runtime.send(request), /send result/);
  await assert.rejects(runtime.send(request), /uncertain/);
  assert.equal(inputs("t3_thread_send").length, 1);
});

test("after a lost switch even the old model must be named with a send", async t => {
  const { open, inputs, switched, state } = harness(t);
  const runtime = await open();
  await runtime.send(request);
  const { answer } = state;
  state.answer = () => { throw new Error("Lost switch response"); };
  const switching = { ...request, messageId: "switch", model: "beta" };
  await assert.rejects(runtime.send(switching), /Lost switch/);
  state.answer = answer;
  await assert.rejects(runtime.send(switching), /uncertain/);
  await runtime.send({ ...request, messageId: "original" });
  assert.deepEqual(switched().map(call => call.modelSelection.model), ["beta", "alpha"]);
  assert.equal(inputs("t3_thread_send").length, 1);
});

test("an acceptance write failure leaves the run stoppable and prevents redelivery", async t => {
  const { live, open, inputs } = harness(t);
  live.receipts.accept = () => { throw new Error("Receipt write failed"); };
  const runtime = await open();
  await assert.rejects(runtime.send(request), /write failed/);
  await assert.rejects(runtime.send(request), /uncertain/);
  assert.equal(inputs("t3_thread_send").length, 1);
  await runtime.stop({ threadId: "wink", runId: "run-1" });
  assert.equal(inputs("t3_thread_interrupt").length, 1);
});

test("a failed rights update leaves the running reply, Stop, reopen and next send intact", async t => {
  const { live, open, state, inputs } = durable(t, request.engine);
  let mode = "approval-required";
  live.rights = () => ({ runtimeMode: mode });
  const runtime = await open();
  const first = await runtime.send(request);
  live.rights = () => { throw new Error("Chat changed"); };
  await assert.rejects(runtime.refreshRights("wink", "local"), /Chat changed/);
  mode = "full-access";
  live.rights = () => ({ runtimeMode: mode });
  state.answer = () => { throw new Error("Lost response"); };
  await assert.rejects(runtime.refreshRights("wink", "local"), /approval unavailable/);
  assert.equal(state.closed, 0);
  assert.equal(state.events.some(e => e.connectionLost), false);
  await runtime.stop({ threadId: "wink", runId: first.runId });
  assert.equal((await runtime.resume("wink")).t3ThreadId, "native-1");
  state.answer = ({ runtimeMode }) => {
    assert.equal(runtimeMode, mode);
    return state.emit(["thread.runtime-mode-updated", { id: "native-1", projectId: "project",
      createdAt: state.createdAt, archivedAt: null, deletedAt: null, runtimeMode }]);
  };
  await runtime.refreshRights("wink", "local");
  assert.equal(state.commands.at(-1).payload.runtimeMode, "full-access");
  mode = "approval-required";
  await runtime.send({ ...request, messageId: "second" });
  assert.equal(state.commands.at(-1).payload.runtimeMode, mode);
  assert.equal(inputs("t3_thread_launch").length, 1);
  assert.equal(inputs("t3_thread_send").length, 2);
});

test("a late mode event does not drop the feed and the next send reapplies the current choice", async t => {
  const { live, open, state, inputs } = durable(t, request.engine);
  live.rights = () => ({ runtimeMode: "approval-required" });
  const runtime = await open();
  await runtime.send(request);
  const change = runtimeMode => state.emit(["thread.runtime-mode-updated", { id: "native-1",
    projectId: "project", createdAt: state.createdAt, archivedAt: null, deletedAt: null, runtimeMode }]);
  change("full-access");
  state.answer = ({ runtimeMode }) => change(runtimeMode);
  await runtime.send({ ...request, messageId: "next" });
  assert.equal(inputs("t3_project_list").length, 1);
  assert.equal(state.commands.at(-1)?.payload.runtimeMode, "approval-required");
});
