import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { startBridge } from "../chat/bridge.ts";
import { botId, instance, threadId } from "../chat/chat.ts";
import { createConnection } from "../chat/connect.ts";
import { openT3 } from "../runtime.mjs";
import { scratch } from "../runtime/release.mjs";
import { catalog, selectModel, toT3Selection } from "./models.mjs";
import { createReceipts } from "./receipts.mjs";

const base = "/api/bots/" + botId;
const thread = "/api/threads/" + threadId;
const request = fetch;

function client({ origin, token }, page) {
  return (path, body, headers = {}, method = body ? "POST" : "GET") => request(origin + path, {
    method, body: JSON.stringify(body),
    headers: { origin, "x-trial": token, ...(page && { "x-trial-page": page }), "content-type": "application/json", ...headers },
  });
}

test("unmapped pages cannot read the shared chat or reach an injected handler", async t => {
  const calls = [];
  const bridge = await startBridge(async () => ({ async close() {} }), new Map(), {
    live: { instances: [instance], selection: { instanceId: instance.instanceId, model: instance.models.default } },
    handlers: {
      authorized: page => page === "assigned",
      recover: async page => { calls.push(page); return []; },
    },
  });
  t.after(() => bridge.close());
  for (const page of [undefined, "forged"]) {
    const get = client(bridge, page);
    assert.equal((await get("/api/bots?messages=10")).status, 403);
    assert.equal((await get(thread + "/drafts")).status, 403);
  }
  assert.equal((await client(bridge, "assigned")(thread + "/drafts")).status, 200);
  assert.deepEqual(calls, ["assigned"]);
});

const instances = catalog([{ instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready",
  auth: { status: "authenticated" }, supportedRuntimeModes: ["approval-required"],
  models: [{ slug: "sample", name: "Sample", isCustom: false, capabilities: null }] }]);
const selection = selectModel(instances, { instanceId: "codex", model: "sample" });
const native = "native";
const runId = n => "run:thread:native:ordinal:" + n;
const send = (post, sendId, text = sendId, after = false) =>
  post(base + "/messages", { threadId, sendId, text, ...(after && { deliver: "after" }) });
const stop = (post, message) => post(base + "/interrupt", {}, { "x-trial-message": message });
const decide = (requestId, behavior = "allow") => ({ requestId, behavior });

async function stream(t, get) {
  const response = await get("/api/events");
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let pending = "";
  const frames = [];
  async function through(check) {
    while (!frames.some(check)) {
      if (!pending.includes("\n\n")) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        pending += value;
        continue;
      }
      const end = pending.indexOf("\n\n");
      const data = pending.slice(0, end).split("\n").find(line => line.startsWith("data: "));
      pending = pending.slice(end + 2);
      frames.push(JSON.parse(data.slice(6)));
    }
    return frames.find(check);
  }
  await through(frame => frame.kind === "hello");
  return { through, frames, events: () => frames.filter(frame => frame.kind === "runtime").map(frame => frame.event) };
}

function active(ordinal = 1, status = "running") {
  const rootNodeId = "root-" + ordinal;
  const id = "attempt-" + ordinal;
  const run = { threadId: native, id: runId(1), userMessageId: "message-1", activeAttemptId: id,
    providerInstanceId: "codex", rootNodeId, status };
  const attempt = { id, runId: run.id, attemptOrdinal: ordinal, providerInstanceId: "codex", rootNodeId,
    providerTurnId: "provider-" + ordinal, status: status === "waiting" ? "running" : status };
  const now = new Date().toISOString();
  const item = (type, fields) => ({ type, id: type, threadId: native, runId: run.id, nodeId: rootNodeId,
    providerTurnId: attempt.providerTurnId, ordinal: 1, status: "running", startedAt: now, updatedAt: now, ...fields });
  const answer = text => item("assistant_message", { text, ordinal: 2 });
  const ask = (requestId, status = "waiting") =>
    item("approval_request", { id: requestId, requestId, requestKind: "command", status, prompt: "Inspect?" });
  return { run, attempt, item, answer, ask };
}

async function setup(t) {
  const root = mkdtempSync(join(scratch, "T3-CONNECT-1214."));
  const receipts = createReceipts({ root: mkdtempSync(join(root, "receipts-")) });
  const state = { sent: [], launches: 0, commands: [], controls: [], results: [], changes: [], closed: 0, sequence: 0 };
  const projectId = "project";
  const pages = new Map([["phone", "mobile"], ["desk", "desktop"]]);
  const waiting = [];
  let update;
  const original = globalThis.WebSocket;
  t.after(async () => {
    globalThis.WebSocket = original;
    await state.bridge?.close();
    await state.connection?.close();
    receipts.close();
    rmSync(root, { recursive: true });
  });

  function project(current, turnItems = []) {
    const projection = {
      thread: { id: native }, runs: [...(current ? [current.run] : []), ...waiting],
      attempts: current ? [current.attempt] : [], nodes: [{ id: "child", rootNodeId: current?.run.rootNodeId }],
      providerTurns: [], turnItems,
    };
    update({ kind: "snapshot", snapshotSequence: ++state.sequence, projection });
  }

  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(raw) {
      const { _tag, id, payload } = JSON.parse(raw);
      if (_tag !== "Request") return;
      assert.equal(payload.threadId, native);
      update = frame => this.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: id, values: [frame] }) });
      project();
    }
    close() {}
  };

  function control(use) {
    const socket = {
      readyState: 1, close() {},
      send(raw) {
        const { id, payload } = JSON.parse(raw);
        state.controls.push(payload);
        if (payload.type === "run.interrupt") {
          for (const run of waiting) run.queueHeld = true;
        } else {
          const run = waiting.find(run => run.id === payload.runId);
          if (!state.refused) run.status = "cancelled";
        }
        project(active(1, "interrupted"), state.lastItems);
        queueMicrotask(() => socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: id,
          exit: { _tag: "Success", value: { sequence: state.sequence } } }) }));
      },
    };
    queueMicrotask(() => socket.onopen());
    return use(socket);
  }

  function call(name, args) {
    if (name === "t3_project_list") return { projects: [{ workspaceRoot: root, id: projectId }] };
    if (name === "t3_thread_launch") {
      state.launches++;
      assert.equal(args.runtimeMode, "approval-required");
      return { threadId: native, projectId, modelSelection: args.modelSelection };
    }
    assert.equal(name, "t3_thread_send");
    state.sent.push(args);
    const n = state.sent.length;
    const messageId = "message-" + n;
    const id = runId(n);
    if (n === 1) state.early?.();
    else waiting.push({ id, threadId: native, userMessageId: messageId, status: "queued", activeAttemptId: null });
    return { threadId: native, messageId, runId: id, delivery: n === 1 ? "started" : "queued" };
  }

  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/rpc")) return Response.json({ ticket: "synthetic" });
    const { id, method, params } = JSON.parse(options.body);
    const result = method === "tools/call" ? { structuredContent: call(params.name, params.arguments) } : {};
    return Response.json({ id, result });
  });

  const options = {
    root, instances, selection, session: { sessionId: "trial", ownerId: "owner", actorId: "owner" },
    clientIdForPage: page => pages.get(page),
    loadBot: scope => ({ id: scope.botId, ownerId: scope.ownerId, name: "Sample" }),
    loadMemory: scope => [{ ...scope, text: "private note", ...state.memory }],
    loadMembership: scope => ({ ...scope, allowed: true, ...state.grant }),
    helpers: { publish: row => state.changes.push(row), onResult: row => state.results.push(row) },
    command(payload, scope) {
      state.commands.push({ payload, scope });
      return state.answer?.(payload) ?? state.sequence;
    },
    openRuntime({ browser, onEvent, live }) {
      return openT3({ root, browser, onEvent, live: {
        ...live, provider: selection, receipts, select: input => toT3Selection(selectModel(instances, input)),
        startServer: () => ({ origin: "http://127.0.0.1:5090", cwd: root, closed: new Promise(() => {}),
          control, close() { state.closed++; } }),
      } });
    },
  };
  const connection = state.connection = createConnection(options);
  const bridge = state.bridge = await startBridge(connection.openRuntime, new Map(), connection.chatOptions);
  const phone = client(bridge, "phone");
  const desk = client(bridge, "desk");
  const bot = async () => (await (await phone("/api/bots?messages=20")).json()).bots[0];
  return { state, phone, desk, project, pages, bot, bridge, options };
}

test("authorized projections keep helpers and tools separate from the answer across reload", { timeout: 8000 }, async t => {
  const { phone, project, state, bot, bridge } = await setup(t);
  const live = await stream(t, phone);
  const turn = active();
  const tool = turn.item("command_execution", { input: "hidden" });
  const helper = turn.item("subagent", { nodeId: "child", subagentId: "child", origin: "provider_native",
    driver: "codex", providerInstanceId: "codex", childThreadId: "child-thread", result: null });
  const other = turn.item("dynamic_tool", { nodeId: "foreign", providerTurnId: "other", toolName: "wrong" });
  state.early = () => project(turn, [turn.answer("partial"), tool, helper, other]);
  assert.equal((await send(phone, "one")).status, 200);
  assert.match(state.sent[0].message, /You are Sample.*Wink.*private note.*latest message:.*one$/s);
  const done = { ...helper, status: "completed", result: "helper output" };
  const rows = [turn.answer("partial"), { ...tool, status: "completed" }, done, other];
  project(turn, rows);
  project(turn, rows);
  assert.equal(state.results.length, 1);
  assert.equal(state.results[0].result, "helper output");
  assert.equal(state.results[0].reviewed, false);
  const fresh = await stream(t, phone);
  await fresh.through(frame => frame.event?.delta === "partial");
  assert.deepEqual(fresh.events().map(event => event.type), ["turn.started", "content.delta"]);
  assert.equal((await send(phone, "one")).status, 200);
  project(active(1, "completed"), [turn.answer("partial answer"), done]);
  await live.through(frame => frame.event?.type === "turn.completed");
  await fresh.through(frame => frame.event?.type === "turn.completed");
  for (const view of [live, fresh]) {
    assert.equal(view.events().filter(e => e.streamKind === "assistant_text").map(e => e.delta).join(""), "partial answer");
    assert.ok(view.events().every(e => e.threadId === threadId && e.turnId === "one"));
  }
  assert.deepEqual(live.events().filter(e => e.type === "item.started").map(e => e.title), ["shell", "Helper"]);
  assert.equal(live.events().filter(e => e.type === "item.completed").length, 2);
  assert.ok(!JSON.stringify(live.frames).includes("private note"));
  assert.deepEqual((await bot()).messages.map(row => row.text), ["one", "partial answer"]);
  assert.equal(state.results.length, 1);
  assert.equal(state.launches, 1);
  assert.equal(state.sent.length, 1);
  await Promise.all([bridge.close(), bridge.close()]);
  assert.equal(state.closed, 1);
});

test("only the initiating page can settle a current permission once", { timeout: 8000 }, async t => {
  const { state, phone, desk, project, bot } = await setup(t);
  const other = await stream(t, desk);
  const first = active(1, "waiting");
  const second = active(2, "waiting");
  await send(phone, "one");
  project(first, [first.answer("before"), first.ask("old")]);
  const reload = await stream(t, phone);
  await reload.through(frame => frame.event?.requestId === "old");
  project(second, [second.ask("new")]);
  project(first, [first.ask("old")]);
  const path = thread + "/respond";
  assert.equal((await phone(path, decide("old"))).status, 409);
  assert.equal((await desk(path, decide("new"))).status, 409);
  assert.equal((await phone(path, { ...decide("new"), requester: "phone" })).status, 400);
  assert.equal((await phone(path, { ...decide("new"), message: "extra" })).status, 409);
  assert.equal((await phone(path, decide("new", "answer"))).status, 409);
  state.grant = { allowed: false };
  assert.equal((await phone(path, decide("new"))).status, 403);
  state.grant = undefined;
  assert.equal(state.commands.length, 0);
  state.answer = () => project(second, [second.ask("new", "completed")]);
  assert.deepEqual(await (await phone(base + "/respond", decide("new"))).json(), { status: "allowed-once" });
  assert.equal((await phone(path, decide("new"))).status, 409);
  assert.equal(state.commands[0].payload.threadId, native);
  assert.equal(state.commands[0].payload.decision, "accept");
  assert.equal(state.commands[0].scope.attemptId, "attempt-2");
  assert.equal(state.commands.length, 1);
  project(active(2, "completed"), [second.answer("after")]);
  for (const view of [reload, other]) await view.through(frame => frame.event?.type === "turn.completed" &&
    frame.event.turnId === "attempt-2");
  assert.deepEqual(reload.events().filter(e => e.type === "request.opened").map(e => e.requestId), ["old", "new"]);
  assert.deepEqual(reload.events().filter(e => e.type === "request.resolved").map(e => e.source), ["unavailable", "user"]);
  assert.ok(!other.events().some(e => e.requestId));
  const rows = (await bot()).messages;
  assert.equal(rows[1].stopped, true);
  assert.deepEqual(rows.map(row => row.text), ["one", "before", "after"]);
});

test("ambiguous and replaced prompts never dispatch and an unconfirmed decline cannot be replayed", async t => {
  const { phone, project, state } = await setup(t);
  const turn = active(1, "waiting");
  await send(phone, "first");
  const ask = turn.ask("duplicate");
  project(turn, [ask, { ...ask, id: "collision" }]);
  const respond = id => phone(thread + "/respond", decide(id, "deny"));
  await respond("duplicate");
  const original = turn.ask("changed");
  project(turn, [original]);
  project(turn, [{ ...original, prompt: "Different request" }]);
  await respond("changed");
  assert.equal(state.commands.length, 0);
  project(turn, [turn.ask("decline")]);
  assert.equal((await respond("decline")).status, 409);
  assert.equal((await respond("decline")).status, 409);
  assert.deepEqual(state.commands.map(row => row.payload.decision), ["decline"]);
});

test("a changed provider cannot contribute text or a helper to an authorized attempt", async t => {
  const { phone, project, state, bot } = await setup(t);
  const turn = active();
  await send(phone, "first");
  project(turn, [turn.answer("safe")]);
  const foreign = active();
  foreign.run.providerInstanceId = foreign.attempt.providerInstanceId = "other";
  project(foreign, [foreign.answer("safe leaked"), foreign.item("subagent", { nodeId: "child", subagentId: "child",
    origin: "provider_native", driver: "codex", providerInstanceId: "codex", childThreadId: "another",
    status: "completed", result: "leaked" })]);
  await stop(phone, "first");
  assert.equal(state.results.length, 0);
  assert.equal((await bot()).messages.at(-1).text, "safe");
});

test("a successful Stop keeps the matching tail projected during the interrupt", async t => {
  const { phone, project, state, bot } = await setup(t);
  const turn = active();
  await send(phone, "one");
  project(turn, [turn.answer("part")]);
  state.lastItems = [turn.answer("partial")];
  assert.equal((await stop(phone, "one")).status, 200);
  assert.equal((await bot()).messages.at(-1).text, "partial");
  assert.equal((await bot()).messages.at(-1).stopped, true);
});

test("closing releases an outstanding approval without waiting on a lost command receipt", { timeout: 5000 }, async t => {
  const { phone, project, state, bridge } = await setup(t);
  const turn = active(1, "waiting");
  await send(phone, "one");
  project(turn, [turn.ask("prompt")]);
  const started = Promise.withResolvers();
  state.answer = () => {
    started.resolve();
    return new Promise(() => {});
  };
  const response = phone(thread + "/respond", decide("prompt")).catch(() => {});
  await started.promise;
  await bridge.close();
  await response;
  assert.equal(state.closed, 1);
});

test("Stop confirms held runs, preserves the partial and recovers exact text only for its sender", async t => {
  const { phone, desk, project, state, bot } = await setup(t);
  const turn = active();
  await send(phone, "one");
  project(turn, [turn.answer("part"), turn.ask("prompt")]);
  const text = "  keep my line\n";
  await send(desk, "two", text, true);
  await send(phone, "three", "mine", true);
  project(turn, [turn.answer("part")]);
  assert.equal((await phone(base + "/queue/two", {}, {}, "DELETE")).status, 403);
  const drafts = async get => (await (await get(thread + "/drafts")).json()).drafts;
  assert.deepEqual(await drafts(desk), []);
  const response = await (await stop(phone, "one")).json();
  assert.deepEqual(response.returned.map(row => row.text), ["mine"]);
  assert.equal(state.controls[0].holdQueue, true);
  assert.deepEqual(state.controls.slice(1).map(row => row.runId), [runId(2), runId(3)]);
  assert.deepEqual((await drafts(phone)).map(row => row.text), ["mine"]);
  const [draft] = await drafts(desk);
  assert.deepEqual(draft, { id: draft.id, sendId: "two", text });
  const ack = async post => (await (await post(thread + "/drafts/ack", { ids: [draft.id] })).json()).acknowledged;
  assert.deepEqual(await ack(phone), []);
  assert.deepEqual(await drafts(desk), [draft]);
  assert.deepEqual(await ack(desk), [draft.id]);
  assert.deepEqual(await ack(desk), []);
  assert.deepEqual(await drafts(desk), []);
  assert.equal((await (await send(desk, "two", text, true)).json()).cancelled, true);
  assert.equal(state.sent.length, 3);
  assert.equal((await bot()).messages.at(-1).text, "part");
  assert.equal((await bot()).messages.at(-1).stopped, true);
  assert.equal((await phone(thread + "/respond", decide("prompt"))).status, 409);
});

test("a cancellation receipt without the matching projection restores nothing", async t => {
  const { phone, project, state } = await setup(t);
  await send(phone, "one");
  await send(phone, "two", "held", true);
  project(active());
  state.refused = true;
  assert.deepEqual((await (await stop(phone, "one")).json()).returned, []);
  assert.deepEqual(await (await phone(thread + "/drafts")).json(), { drafts: [] });
  assert.equal(state.sent.length, 2);
});

test("cross-bot context, spoofed ownership and untrusted catalogs fail before launch", async t => {
  const { phone, state, options, pages } = await setup(t);
  assert.throws(() => createConnection({ ...options, instances: [...instances] }), /selection/);
  assert.throws(() => createConnection({ ...options, session: { ...options.session, actorId: "other" } }));
  assert.equal((await phone(base + "/messages", { threadId, sendId: "a", text: "a", sessionId: "other" })).status, 400);
  state.grant = { botId: "other" };
  assert.equal((await send(phone, "a")).status, 502);
  state.grant = undefined;
  state.memory = { botId: "other" };
  assert.equal((await send(phone, "b")).status, 502);
  pages.set("phone", "desktop");
  assert.equal((await send(phone, "c")).status, 403);
  assert.equal(state.launches, 0);
  assert.equal(state.sent.length, 0);
});
