import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { openT3 } from "../runtime.mjs";
import { startServer } from "../runtime/host.mjs";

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

function harness(t) {
  const calls = [];
  const events = [];
  const changes = new Map();
  const projectId = "project";
  const cwd = "isolated";
  const state = { closed: 0, events, changes };
  const inputs = name => calls.filter(call => call.name === name).map(call => call.arguments);
  function reply(name, args) {
    const { threadId, modelSelection, runId } = args;
    switch (name) {
      case "t3_project_list": return { projects: [{ workspaceRoot: cwd, id: projectId }] };
      case "t3_thread_launch": return { projectId, threadId: "native-" + inputs(name).length, modelSelection };
      case "t3_thread_read": return { thread: { threadId, projectId, runtimeMode: "approval-required" } };
      case "t3_thread_configure": return modelSelection ? { sequence: 3 }
        : { threadId, modelSelection: select({ ...request, instanceId: request.engine }) };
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
      const update = (runs = [], attempts = [], turnItems = []) => {
        const projection = { thread: { id: threadId }, runs, attempts, turnItems, nodes: [], providerTurns: [] };
        const values = [{ kind: "snapshot", snapshotSequence: ++sequence, projection }];
        this.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: id, values }) });
      };
      changes.set(threadId, update);
      update();
    }
    close() {}
  };
  const live = {
    provider, select, receipts: ledger(),
    startServer(root, options) {
      assert.equal(root, cwd);
      assert.deepEqual(options, { provider, browser: options.browser });
      return { origin: "http://127.0.0.1:5090", cwd, closed: new Promise(() => {}),
        access: options.browser && { session() {} }, close() { state.closed++; } };
    },
  };
  async function open(browser = false) {
    const runtime = await openT3({ root: cwd, browser, onEvent: event => events.push(event), live });
    t.after(() => runtime.close());
    return runtime;
  }
  return { live, open, inputs, state };
}

test("without live dependencies the guarded scripted catalog and receipts stay local", async t => {
  const { inputs } = harness(t);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "./runtime/host.mjs" || !context.parentURL.endsWith("/runtime.mjs?scripted")) {
        return next(specifier, context);
      }
      const source = `export function startServer(cwd) {
        return { cwd, origin: "http://127.0.0.1:5090", closed: new Promise(() => {}), close() {} };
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
  assert.deepEqual(inputs("t3_thread_configure")[0].modelSelection, { instanceId: "acp", model: "scripted" });
  assert.equal(inputs("t3_thread_send").length, 2);
});

test("native and chat launches, effort changes and provider switches all use the catalog", async t => {
  const { open, inputs, state } = harness(t);
  const runtime = await open(true);
  assert.equal(runtime.inner.threadId, "native-1");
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
  assert.deepEqual(inputs("t3_thread_configure"), ["local", "second"].map(instanceId =>
    ({ threadId: route.t3ThreadId, modelSelection: select({ instanceId, model: "alpha", effort: "high" }) })));
  assert.equal(inputs("t3_thread_send").length, 3);
  await Promise.all([runtime.close(), runtime.close()]);
  assert.equal(state.closed, 1);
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
      assert.equal(validate(mapping), true);
      assert.equal(validate({ ...mapping, threadId: "other" }), false);
      const projection = await streams.watch(mapping.t3ThreadId, onChange);
      return { t3ThreadId: mapping.t3ThreadId, projection };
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

test("after a lost configure reply even the old model must be configured before a send", async t => {
  const { open, inputs, state } = harness(t);
  const runtime = await open();
  await runtime.send(request);
  state.respond = name => {
    assert.equal(name, "t3_thread_configure");
    throw new Error("Lost configure response");
  };
  await assert.rejects(runtime.send({ ...request, messageId: "switch", model: "beta" }), /Lost configure/);
  state.respond = undefined;
  await runtime.send({ ...request, messageId: "original" });
  assert.deepEqual(inputs("t3_thread_configure").map(call => call.modelSelection.model), ["beta", "alpha"]);
  assert.equal(inputs("t3_thread_send").length, 2);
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
