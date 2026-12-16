import "../testing/node-home.ts";
import * as queue from "../steer-queue.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { openChat } from "../../lab/t3/chat/chat.ts";
import { catalog } from "../../lab/t3/live/models.mjs";
import { threadProjection } from "../../lab/t3/runtime/projection.mjs";
import { createApp } from "./app.mjs";
import { chatFolder, history } from "./history.ts";
import { nativeMessageId, nativeTurns } from "./screen-turns.mjs";
import { phoneMessage } from "./starts.mjs";
import { chatWriters } from "./writers.mjs";

const modelSelection = { instanceId: "codex", model: "test" };
const run = (id, status = "running") => ({ id, threadId: "native", userMessageId: "m" + id, rootNodeId: "root", modelSelection, status });
const input = id => ({ type: "user_message", id: "u" + id, messageId: "m" + id, runId: id,
  threadId: "native", nodeId: "root", text: "question " + id, ordinal: 1, status: "completed" });
const answer = id => ({ ...input(id), type: "assistant_message", id: "a" + id, messageId: "a" + id, text: "reply " + id, ordinal: 2 });
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "chat-runs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function setup(t, extra = {}, service) {
  const root = extra.root ?? mkdtempSync(join(tmpdir(), "chat-page-"));
  const waits = [], phoneSends = [];
  const store = { bot: () => bot, messagesFor: () => [], taskByThread: () => ({}), onChange() {} };
  function drain() {
    queue.drainSteeredMessages(store, assert.fail, id => extra.occupied?.(id) || app.writer(id), undefined, app.deliver);
  }
  const bot = { id: "bot", threadId: "first", name: "Bot", cwd: root, modelSelection };
  let selected = bot, sequence = 0;
  const events = [], ends = [], commands = [], replies = [], held = [];
  const projection = threadProjection("native");
  function snapshot(runs, turnItems = runs.map(row => input(row.id))) {
    projection.update([{ kind: "snapshot", snapshotSequence: ++sequence, projection: {
      thread: { id: "native" }, runs, attempts: [], providerTurns: [], nodes: [], turnItems,
    } }]);
  }
  const instances = catalog([{ instanceId: "codex", driver: "codex", installed: true, enabled: true, status: "ready",
    auth: { status: "authenticated" }, models: [{ slug: "test", name: "Test", isCustom: false, capabilities: null },
      { slug: "other", name: "Other", isCustom: false, capabilities: {
        optionDescriptors: [{ type: "select", id: "effort", options: [{ id: "high" }] }] } }] }]);
  const sockets = [];
  const host = { instances, providers: instances, origin: "http://127.0.0.1:8799", close() {},
    retain(id) { held.push(id); return () => held.splice(held.indexOf(id), 1); },
    prepareTurn: (_, text) => ({ text }),
    access: { session: () => ({ authenticated: true, scopes: ["orchestration:read", "orchestration:operate"] }),
      rpc() {
        const socket = { send: raw => commands.push(JSON.parse(raw)), close() {} };
        sockets.push(socket);
        return socket;
      } },
    control(use) {
      const socket = { readyState: WebSocket.OPEN, close() {},
        send(raw) {
          const packet = JSON.parse(raw);
          commands.push(packet);
          queueMicrotask(() => socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: packet.id,
            exit: { _tag: "Success", value: { sequence } } }) }));
        } };
      queueMicrotask(() => socket.onopen());
      return use(socket);
    },
  };
  host.openT3 = async ({ live, onEvent }) => ({
    async send(input) {
      phoneSends.push(input);
      await live.prepare(input);
      return { runId: "2", delivery: "queued" };
    },
    async stop() { return []; },
    resume(threadId) {
      const scope = { threadId, t3ThreadId: "native", projectId: "project" };
      live.onThread(scope, threadId === bot.threadId ? projection : threadProjection("native"));
      return scope;
    }, close() {},
    ...service?.(live, onEvent),
  });
  const app = createApp({ root, queue: queue.chatQueue, drainQueuedSends: drain, lookup: (id, byThread) => byThread && id === bot.threadId ? bot : selected,
    context: () => "", pin() {}, restoreAccounts() {}, started: (_, id) => events.push(id),
    settled: (_, id, ok, source, reply, event) => ends.push([event.turnId, id, ok, reply?.text, event.stopReason]),
    busyRejection: message => Object.assign(new Error(message), { status: 409 }), ...extra,
  }, { openTools: () => ({ bind() {}, close() {} }), startHost: () => host });
  t.after(async () => {
    await app.close();
    queue._resetSteerQueue();
    if (!extra.root) rmSync(root, { recursive: true, force: true });
  });

  async function request(path, body, headers = {}, { owner = "desktop", method = body ? "POST" : "GET" } = {}) {
    const req = Object.assign(Readable.from(typeof body === "function" ? body() : body ? [JSON.stringify(body)] : []),
      { method, headers });
    const res = Object.assign(new EventEmitter(), { setHeader() {}, flushHeaders() {}, writeHead(status, headers) { this.status = status; this.headers = headers; },
      write(text) {
        if (text.startsWith(":waiting ")) waits.push(JSON.parse(text.slice(9)));
        if (text.startsWith("data:")) replies.push(JSON.parse(text.slice(5))); },
      end(text) { if (text) this.body = JSON.parse(text); } });
    await app.handle(req, res, new URL(path, host.origin), owner);
    return res;
  }
  async function open(threadId) {
    selected = { ...bot, threadId };
    const { body } = await request("/api/t3/screen?botId=bot&chatId=" + threadId);
    const id = randomUUID();
    const socket = await request(body.url + "ws", { id, data: "?orchestrationProtocol=2" });
    assert.equal(socket.body, undefined);
    sockets.at(-1).onopen();
    return async (key, extra = {}) => {
      const payload = { type: "message.dispatch", commandId: randomUUID(), threadId: "native",
        messageId: "m" + key, text: "question " + key, attachments: [], ...extra };
      const packet = { _tag: "Request", tag: "orchestration.dispatchCommand", id: key, payload, headers: [] };
      const result = await request(body.url + "send", { id, data: [JSON.stringify(packet)] });
      assert.deepEqual(result.body, {});
    };
  }
  const send = extra.closedPage ? undefined : await open("first");
  const update = (type, payload) => projection.update([{ kind: "event", sequence: ++sequence, event: { threadId: "native", type, payload } }]);
  return { app, open, send, snapshot, update, waits, drain, store, phoneSends, events, ends, commands, replies, held, request, sockets, host };
}

async function peer(t) {
  const started = Promise.withResolvers();
  const answers = [], stops = [], requests = [], joins = [];
  const scope = { threadId: "first", t3ThreadId: "native", projectId: "project", messageId: "ask", t3MessageId: "mask",
    runId: "ask", attemptId: "attempt", attemptOrdinal: 1 };
  const provider = { rootNodeId: "root", providerInstanceId: "codex", status: "running" };
  const active = { ...run("ask"), ...provider, activeAttemptId: scope.attemptId };
  const attempt = { ...provider, id: scope.attemptId, runId: active.id, attemptOrdinal: 1 };
  let project, event;
  const f = await setup(t, { started: started.resolve, request: (_, row) => requests.push(row.type), screenJoined: () => joins.push(true) },
    (live, onEvent) => ({
      scope: () => scope,
      async send(input) {
        await live.prepare(input);
        project = items => live.onProjection({ run: active, attempt, items }, scope);
        event = (type, text) => onEvent({ ...scope, type, text });
        return { runId: active.id, delivery: "started" };
      },
      async stop(target) { stops.push(target.runId); return []; },
    }));
  const answer = f.app.ask("bot", "What is 2+2?", null, { sendId: "ask" }).then(result => answers.push(result));
  await started.promise;
  f.snapshot([active]);
  f.update("run-attempt.created", attempt);
  project([]);
  event("delta", "Checking now. ");
  return { ...f, answers, stops, requests, joins, project, async finish() {
    event("done", "The answer is four.");
    await answer;
  } };
}

for (const reason of ["failed preparation", "withdrawn promotion", "refused dispatch"]) {
  test(reason + " leaves the teammate waiting for the finished answer", async t => {
    const f = await peer(t);
    if (reason === "withdrawn promotion") {
      await f.send("2");
      f.update("run.created", run("2", "queued"));
      f.update("run.updated", run("2", "cancelled"));
      await f.send("3", { type: "queued-message.promote-to-steer", queuedRunId: "2", targetRunId: "ask" });
    } else {
      if (reason === "failed preparation") f.host.prepareTurn = () => { throw new Error("Preparation failed"); };
      await f.send("2", { deliveryIntent: "steer" });
      if (reason === "failed preparation") assert.equal(f.commands.length, 0);
      else f.sockets[0].onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "2", exit: { _tag: "Failure", cause: [] } }) });
    }
    await f.finish();
    assert.deepEqual(f.answers, [{ replied: true, text: "The answer is four." }]);
    assert.deepEqual(f.joins, []);
  });
}

test("a follow-up that restarts the teammate's run releases the shared part only", async t => {
  const f = await peer(t);
  await f.send("2", { deliveryIntent: "steer" });
  assert.deepEqual(f.joins, []);
  f.update("run.updated", { ...run("ask"), userMessageId: "m2" });
  assert.equal(f.joins.length, 1);
  await f.finish();
  assert.deepEqual(f.answers, [{ replied: true, text: "Checking now." }]);
});

for (const promote of [false, true]) test((promote ? "a promoted" : "a direct") + " follow-up releases the teammate only on pickup", async t => {
  const f = await peer(t);
  await f.send("2", { deliveryIntent: promote ? "queue" : "steer" });
  if (promote) {
    f.update("run.created", run("2", "queued"));
    await f.send("3", { type: "queued-message.promote-to-steer", queuedRunId: "2", targetRunId: "ask" });
    f.update("run.updated", run("2", "cancelled"));
  }
  const line = { ...input("2"), runId: "ask", inputIntent: "steer", ordinal: 2 };
  f.update("turn-item.updated", line);
  f.update("turn-item.updated", { ...line, status: "pending" });
  assert.deepEqual(f.joins, []);
  f.update("turn-item.updated", line);
  f.update("turn-item.updated", line);
  assert.equal(f.joins.length, 1);
  await f.finish();
  assert.deepEqual(f.answers, [{ replied: true, text: "Checking now." }]);
});

const permission = { ...input("ask"), rootNodeId: "root", type: "approval_request", requestKind: "command",
  prompt: "Run the test?", requestId: "request", status: "waiting" };

for (const owner of ["desktop", "phone"]) test("a teammate waits for a decision on the open " + owner + " page", async t => {
  const f = await peer(t);
  const window = owner === "desktop" && await f.request("/api/t3/screen/stream");
  const headers = window ? { "x-chat-stream": window.headers["x-chat-stream"] } : {};
  const page = await f.request("/api/t3/screen/bot/native/ws", { id: randomUUID(), data: "?orchestrationProtocol=2" }, headers, { owner });
  f.sockets[1].onopen();
  const prompt = window ? permission : { ...permission, type: "user_input_request", questions: [{ id: "q", question: "Which one?" }] };
  f.project([prompt]);
  f.sockets[0].onclose();
  await new Promise(setImmediate);
  assert.deepEqual(f.requests, ["request.opened"]);
  assert.deepEqual(f.answers, []);
  assert.deepEqual(f.stops, []);
  f.project([{ ...prompt, status: "completed" }]);
  (window || page).emit("close");
  await f.finish();
  assert.deepEqual(f.requests, ["request.opened", "request.resolved"]);
  assert.deepEqual(f.answers, [{ replied: true, text: "The answer is four." }]);
});

for (const before of [true, false]) test("a teammate stops if the last page closes " + (before ? "before" : "during") + " approval", async t => {
  const f = await peer(t);
  f.sockets[0].onopen();
  if (before) f.sockets[0].onclose();
  f.project([permission]);
  if (!before) {
    await new Promise(setImmediate);
    assert.deepEqual(f.stops, []);
    f.sockets[0].onclose();
  }
  await new Promise(setImmediate);
  assert.deepEqual(f.answers, [{ replied: false, text: "Approval unavailable" }]);
  assert.deepEqual(f.stops, ["ask"]);
});

test("each overlapping answer closes its own turn and keeps the writer until the last end", async t => {
  const f = await setup(t);
  await f.send("1");
  f.snapshot([run("1")]);
  await f.send("2");
  f.snapshot([run("2"), run("1", "completed")], [input("2"), input("1"), answer("1")]);
  const writer = f.app.writer("bot");
  f.snapshot([run("1", "completed"), run("2", "completed")], [input("1"), input("2"), answer("1"), answer("2")]);
  assert.deepEqual(f.ends, [["1", f.events[0], true, "reply 1", undefined], ["2", f.events[1], true, "reply 2", undefined]]);
  assert.equal(writer, "first");
  assert.equal(f.app.writer("bot"), undefined);
});

test("a missing run on reconnect ends once and releases the bot", async t => {
  const f = await setup(t);
  await f.send("1");
  f.snapshot([run("1")]);
  f.snapshot([]);
  f.snapshot([]);
  assert.deepEqual(f.ends, [["1", f.events[0], false, undefined, "interrupted"]]);
  assert.equal(f.app.writer("bot"), undefined);
});

for (const route of ["app", "/api/bots/bot/interrupt", "/api/t3/bots/bot/interrupt"]) {
  for (const count of [1, 2]) test(route + " stops a page reply with " + count + " message(s)", async t => {
    const f = await setup(t);
    await f.send("1");
    if (count === 2) await f.send("2");
    f.snapshot(count === 2 ? [run("1"), run("2", "queued")] : [run("1")]);
    assert.equal(await f.app.interrupt("first", "stale"), false);
    if (route === "app") assert.equal(await f.app.interrupt("first", "1"), true);
    else {
      const res = await f.request(route, { threadId: "first" }, route.includes("t3") ? { "x-trial-message": "m1" } : {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.stopped, true);
    }
    const stop = f.commands.filter(c => c.payload.type === "run.interrupt");
    assert.deepEqual(stop.map(c => [c.payload.runId, c.payload.holdQueue]), [["1", true]]);
    assert.equal(f.app.writer("bot"), "first");
    f.snapshot([run("1", "interrupted")]);
    assert.equal(f.app.writer("bot"), undefined);
  });
}

test("a Stop that arrives while its reply ends leaves the next reply alone", async t => {
  const f = await setup(t);
  await f.send("1");
  await f.send("2");
  f.snapshot([run("1"), run("2", "queued")]);
  const stop = await f.request("/api/bots/bot/interrupt", async function* () {
    f.snapshot([run("1", "completed"), run("2")], [input("1"), answer("1"), input("2")]);
    yield JSON.stringify({ threadId: "first" });
  });
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  assert.equal(stop.body.stopped, false);
  assert.deepEqual(f.commands.filter(c => c.payload.type === "run.interrupt"), []);
  assert.equal(await f.app.interrupt("first", "2"), true);
});

const choice = { instanceId: "codex", model: "other", effort: "high" };

for (const started of [false, true]) test("another page waits during " + (started ? "a reply" : "dispatch"), async t => {
  const f = await setup(t);
  await f.send("1");
  if (started) f.snapshot([run("1")]);
  const other = await f.open("other");
  await other("2");
  assert.equal(f.commands.length, 1);
  assert.equal(f.replies.at(-1).exit._tag, "Success");
  assert.equal(f.app.writer("bot"), "first");
  if (started) f.snapshot([run("1", "completed")]);
  else f.sockets[0].onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Failure", cause: [] } }) });
  await new Promise(setImmediate);
  assert.deepEqual(f.commands.map(row => row.payload.messageId), ["m1", "m2"]);
  assert.equal(f.app.writer("bot"), "other");
});

test("a group frees the saved page line in order with its picture and choice, even after reopening", async t => {
  let busy = true;
  const root = mkdtempSync(join(tmpdir(), "saved-page-"));
  mkdirSync(chatFolder(root, "first"), { recursive: true });
  const saved = history(chatFolder(root, "first"));
  saved.uploads.keep("picture");
  saved.close();
  const options = { root, occupied: () => busy };
  const f = await setup(t, options);
  const picture = { id: "picture", type: "image", name: "pic.png", mimeType: "image/png", sizeBytes: 1 };
  const input = { headerSelection: choice, commandId: randomUUID(), attachments: [picture] };
  await f.send("1", input);
  await f.send("1", input);
  await f.send("2");
  assert.equal(f.replies.at(-1).exit._tag, "Success");
  assert.deepEqual(f.commands, []);
  assert.equal(f.app.writer("bot"), undefined);
  await f.app.close();
  queue._resetSteerQueue();
  queue.initializeSteerQueue(f.store);
  const reopened = await setup(t, options);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(reopened.waits.at(-1).map(row => row.text), ["question 1", "question 2"]);
  reopened.drain();
  assert.deepEqual(reopened.commands, []);
  busy = false;
  reopened.drain();
  reopened.drain();
  await new Promise(setImmediate);
  const first = reopened.commands[0].payload;
  assert.equal(first.commandId, input.commandId);
  assert.deepEqual(first.attachments, [picture]);
  assert.equal(first.modelSelection.model, "other");
  assert.equal(first.modelSelection.options[0].value, "high");
  reopened.snapshot([run("1")]);
  reopened.snapshot([run("1", "completed")]);
  await new Promise(setImmediate);
  assert.deepEqual(reopened.commands.map(row => row.payload.messageId), ["m1", "m2"]);
  assert.deepEqual(reopened.waits.at(-1), []);
});

test("startup delivers a saved line with no page open and clears it for other windows", async t => {
  const root = mkdtempSync(join(tmpdir(), "closed-page-"));
  const f = await setup(t, { root, occupied: () => true });
  await f.send("1");
  const [{ runId }] = f.waits.at(-1);
  await f.app.close();
  queue._resetSteerQueue();
  queue.initializeSteerQueue(f.store);
  const frames = [];
  const reopened = await setup(t, { root, closedPage: true, publish: frame => frames.push(frame) });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  reopened.drain();
  await new Promise(setImmediate);
  assert.deepEqual(reopened.commands.map(row => row.payload.messageId), ["m1"]);
  assert.deepEqual(queue.waitingSends(), {});
  assert.equal(frames.find(frame => frame.kind === "queue.cancelled")?.sends[0].queueId, runId);
});

test("editing the rest of the line during pickup cannot send the first message twice", async t => {
  let busy = true;
  const f = await setup(t, { occupied: () => busy });
  await f.send("1");
  await f.send("2");
  await f.send("3");
  const [, b, c] = f.waits.at(-1);
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  const control = f.host.control;
  f.host.control = async use => {
    const answer = await control(use);
    sent.resolve();
    await release.promise;
    return answer;
  };
  busy = false;
  f.drain();
  await sent.promise;
  await f.send("move", { type: "queued-run.reorder", runId: c.runId, beforeRunId: b.runId });
  release.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(f.waits.at(-1).map(row => row.messageId), ["m3", "m2"]);
  f.snapshot([run("1")]);
  f.snapshot([run("1", "completed")]);
  await new Promise(setImmediate);
  assert.deepEqual(f.commands.map(row => row.payload.messageId), ["m1", "m3"]);
});

test("a waiting message that could not start goes first when the next one is sent", async t => {
  let busy = true;
  const f = await setup(t, { occupied: () => busy });
  await f.send("1");
  const { control } = f.host;
  f.host.control = () => Promise.reject(new Error("offline"));
  busy = false;
  f.drain();
  await new Promise(setImmediate);
  assert.deepEqual(f.waits.at(-1).map(row => row.messageId), ["m1"]);
  f.host.control = control;
  await f.send("2");
  await new Promise(setImmediate);
  assert.deepEqual(f.commands.map(row => row.payload.messageId), ["m1"]);
  assert.deepEqual(f.waits.at(-1).map(row => row.messageId), ["m2"]);
});

test("a waiting phone message keeps its choice and only goes out once", async t => {
  let busy = true;
  const f = await setup(t, { occupied: () => busy });
  const body = { sendId: "phone", text: "from phone", headerSelection: choice };
  const send = () => f.request("/api/bots/bot/messages", body);
  const result = await send();
  assert.equal(result.status, 200);
  assert.equal(result.body.queued, true);
  assert.equal((await send()).body.queueId, result.body.queueId);
  assert.equal(f.waits.at(-1).length, 1);
  assert.deepEqual(f.phoneSends, []);
  busy = false;
  f.drain();
  f.drain();
  await new Promise(setImmediate);
  assert.equal(f.phoneSends.length, 1);
  assert.equal(f.phoneSends[0].text, body.text);
  const { engine, model, effort } = f.phoneSends[0];
  assert.deepEqual({ instanceId: engine, model, effort }, choice);
});

test("a removed phone send stays out on a late request after the group ends", async t => {
  let busy = true;
  const f = await setup(t, { occupied: () => busy });
  const body = { sendId: "remove", text: "from phone" };
  const send = () => f.request("/api/bots/bot/messages", body);
  const result = await send();
  const path = "/api/bots/bot/queue/" + result.body.queueId;
  const removed = await f.request(path, { threadId: "first" }, {}, { method: "DELETE" });
  assert.equal(removed.body.cancelled, true);
  assert.deepEqual(f.waits.at(-1), []);
  busy = false;
  f.drain();
  assert.equal((await send()).body.cancelled, true);
  assert.deepEqual(f.phoneSends, []);
});

test("edit, move, remove and take back waiting messages without stopping the other reply", async t => {
  const f = await setup(t);
  await f.send("1");
  f.snapshot([run("1")]);
  const other = await f.open("other");
  await other("2");
  await other("3");
  const [a, b] = f.waits.at(-1);
  await other("edit", { type: "queued-run.edit", runId: a.runId, text: "changed" });
  await other("move", { type: "queued-run.reorder", runId: b.runId, beforeRunId: a.runId });
  assert.deepEqual(queue.waitingSends().other.map(row => row.text), ["question 3", "changed"]);
  assert.deepEqual(f.waits.at(-1).map(row => row.text), ["question 3", "changed"]);
  await other("remove", { type: "queued-run.cancel", runId: b.runId });
  const stop = await f.request("/api/bots/bot/interrupt", { threadId: "other" });
  assert.deepEqual(stop.body.returned.map(row => row.text), ["changed"]);
  assert.deepEqual(f.waits.at(-1), []);
  assert.equal(f.app.writer("bot"), "first");
  assert.equal(f.commands.length, 1);
  f.snapshot([run("1", "completed")]);
  await new Promise(setImmediate);
  assert.equal(f.commands.length, 1);
});

test("a waiting picture survives editing, returning to the box and a late resend", async t => {
  const root = mkdtempSync(join(tmpdir(), "take-back-"));
  mkdirSync(chatFolder(root, "first"), { recursive: true });
  const saved = history(chatFolder(root, "first"));
  const tag = '<attached-image path="picture.png" />';
  saved.uploads.keep("picture", tag);
  saved.close();
  let busy = true;
  const f = await setup(t, { root, occupied: () => busy });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payload = { commandId: randomUUID(), attachments: [{ id: "picture", type: "image" }] };
  await f.send("1", payload);
  const { runId } = f.waits.at(-1)[0];
  await f.send("change", { type: "queued-run.edit", runId, text: "new words", attachments: undefined });
  assert.deepEqual(f.waits.at(-1)[0].attachments, payload.attachments);
  const stop = await f.request("/api/bots/bot/interrupt", { threadId: "first" });
  assert.equal(stop.body.returned[0].text, "new words\n\n" + tag);
  busy = false;
  await f.send("1", payload);
  assert.deepEqual(f.commands, []);
});

test("a waiting phone picture shows on the page and stays attached after editing", async t => {
  let busy = true;
  const f = await setup(t, { occupied: () => busy });
  const tag = '<attached-image path="abc.png" />';
  await f.request("/api/bots/bot/messages", { sendId: "phone", text: "old\n\n" + tag });
  const { runId, attachments, text } = f.waits.at(-1)[0];
  assert.equal(text, "old");
  assert.equal(attachments[0].type, "image");
  await f.send("change", { type: "queued-run.edit", runId, text: "new", attachments });
  busy = false;
  f.drain();
  await new Promise(setImmediate);
  assert.equal(f.phoneSends[0].text, "new\n\n" + tag);
});

test("Stop takes back the message while the engine list is still being checked", async t => {
  const f = await setup(t);
  const ready = Promise.withResolvers();
  f.host.checking = ready.promise;
  const send = f.send("1");
  await new Promise(setImmediate);
  const stop = f.request("/api/bots/bot/interrupt", { threadId: "first" });
  await new Promise(setImmediate);
  ready.resolve();
  await send;
  assert.equal((await stop).body.stopped, true);
  assert.deepEqual(f.commands, []);
  assert.equal(f.replies.at(-1).exit.cause[0]._tag, "Interrupt");
});

test("a page message waits for its engine's update, and Stop takes it back without an error", async t => {
  const updates = new Map([["codex", Promise.withResolvers()]]);
  const f = await setup(t, { updating: id => updates.get(id)?.promise });
  const waiting = async () => { while (f.app.writer("bot") !== "first") await new Promise(setImmediate); await new Promise(setImmediate); };
  const first = f.send("1");
  await waiting();
  assert.equal(f.commands.length, 0);
  const { resolve } = updates.get("codex");
  updates.delete("codex");
  resolve();
  await first;
  assert.deepEqual(f.commands.map(c => c.payload.messageId), ["m1"]);
  f.snapshot([run("1")]);
  f.snapshot([run("1", "completed")], [input("1"), answer("1")]);
  assert.equal(f.app.writer("bot"), undefined);

  updates.set("codex", Promise.withResolvers());
  const second = f.send("2");
  await waiting();
  const res = await f.request("/api/bots/bot/interrupt", { threadId: "first" });
  assert.deepEqual([res.status, res.body], [200, { stopped: true, returned: [] }]);
  await second;
  assert.equal(f.commands.length, 1);
  assert.equal(f.replies.at(-1).requestId, "2");
  assert.equal(f.replies.at(-1).exit.cause[0]._tag, "Interrupt");
  assert.equal(f.app.writer("bot"), undefined);

  // The next message waits too. Stop does not wait behind it.
  const third = f.send("3");
  await waiting();
  const fourth = f.send("4");
  await new Promise(setImmediate);
  const again = await f.request("/api/bots/bot/interrupt", { threadId: "first" });
  assert.deepEqual([again.status, again.body], [200, { stopped: true, returned: [] }]);
  await third;
  assert.equal(f.commands.length, 1);
  const update = updates.get("codex");
  updates.delete("codex");
  update.resolve();
  await fourth;
  assert.deepEqual(f.commands.map(c => c.payload.messageId), ["m1", "m4"]);
});

test("the wait follows the model picked for the next message", async () => {
  const asked = [];
  const { write } = chatWriters({ updating: id => { asked.push(id); } });
  const chat = { snapshot: () => ({ bots: [{ busy: false, modelSelection: { instanceId: "codex" }, pendingModelSelection: { instanceId: "claudeAgent" } }] }) };
  assert.equal(await write({ id: "bot", threadId: "first" }, chat, () => "sent"), "sent");
  assert.deepEqual(asked, ["claudeAgent"]);
});

test("the page checks the shared busy guard before preparing a message", async t => {
  const f = await setup(t, { prepare() { throw Object.assign(new Error("Working in another chat"), { status: 409 }); } });
  await f.send("1");
  assert.equal(f.commands.length, 0);
  assert.equal(f.replies[0].exit.cause[0].error.message, "Working in another chat");
  assert.equal(f.app.writer("bot"), undefined);
});

test("a restarted steer releases the original account and writer on completion", async t => {
  const f = await setup(t);
  await f.send("1");
  f.snapshot([run("1")]);
  await f.send("2", { deliveryIntent: "steer" });
  const steer = { ...input("2"), runId: "1", inputIntent: "steer", ordinal: 2 };
  f.snapshot([run("1")], [input("1"), steer]);
  const restarted = { ...run("1"), userMessageId: "m2" };
  f.snapshot([restarted], [input("1"), steer]);
  assert.deepEqual(f.held, ["codex"]);
  f.snapshot([{ ...restarted, status: "completed" }], [input("1"), steer, answer("1")]);
  assert.deepEqual(f.held, []);
  assert.equal(f.app.writer("bot"), undefined);
  assert.equal(f.ends.length, 1);
});

test("a page retains the selected account from dispatch until the reply finishes", async t => {
  const f = await setup(t);
  await f.send("1");
  assert.deepEqual(f.held, ["codex"]);
  f.snapshot([run("1")]);
  assert.deepEqual(f.held, ["codex"]);
  f.sockets[0].onclose();
  assert.deepEqual(f.held, ["codex"]);
  f.snapshot([run("1", "completed")]);
  assert.deepEqual(f.held, []);
});

test("replaying an already answered message cannot reserve the bot again", async t => {
  const f = await setup(t);
  await f.send("1");
  f.snapshot([run("1", "completed")], [input("1"), answer("1")]);
  await f.send("2", { messageId: "m1" });
  f.snapshot([run("1", "completed")], [input("1"), answer("1")]);
  assert.equal(f.ends.length, 1);
  assert.deepEqual(f.held, []);
  assert.equal(f.app.writer("bot"), undefined);
});

test("a refused send releases its reservation before another chat sends", async t => {
  const f = await setup(t);
  await f.send("1");
  f.sockets[0].onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Failure", cause: [] } }) });
  assert.deepEqual(f.held, []);
  assert.equal(f.app.writer("bot"), undefined);
  const other = await f.open("other");
  await other("2");
  assert.equal(f.commands.length, 2);
});

for (const type of ["queue.resume", "queued-run.start", "prepared-run.retry"]) {
  test(type + " respects another chat and releases a rejected start", async t => {
    const f = await setup(t);
    const command = { type, messageId: undefined, text: undefined, runId: type === "queue.resume" ? undefined : "1" };
    await f.send("resume", command);
    assert.equal(f.app.writer("bot"), "first");
    f.sockets[0].onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "resume", exit: { _tag: "Failure", cause: [] } }) });
    assert.equal(f.app.writer("bot"), undefined);
    assert.deepEqual(f.held, []);
    const other = await f.open("other");
    await other("2");
    const back = await f.open("first");
    await back("retry", command);
    assert.equal(f.commands.length, 2);
    assert.equal(f.replies.at(-1).exit.cause[0].error.commandType, type);
    assert.equal(f.app.writer("bot"), "other");
  });
}

test("a resumed queue holds the bot across the gap between acknowledgement and pickup", async t => {
  const f = await setup(t);
  await f.send("1");
  f.snapshot([{ ...run("1", "queued"), queueHeld: true }]);
  assert.equal(f.app.writer("bot"), undefined);
  await f.send("resume", { type: "queue.resume", messageId: undefined, text: undefined });
  f.sockets[0].onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "resume", exit: { _tag: "Success", value: { sequence: 2 } } }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.app.writer("bot"), "first");
  f.snapshot([run("1")]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.held, ["codex"]);
  f.snapshot([run("1", "completed")]);
  assert.equal(f.app.writer("bot"), undefined);
  assert.deepEqual(f.held, []);
});

for (const pickedUp of [false, true]) test("Stop " + (pickedUp ? "keeps a phone turn that started" : "parks a held phone send and releases its account"), async t => {
  const f = await setup(t);
  await f.send("1");
  f.snapshot([run("1")]);
  const phone = { "x-trial-page": "phone" };
  const sent = await f.request("/api/bots/bot/messages", { sendId: "waiting", text: "keep this", deliver: "after" }, phone);
  assert.equal(sent.body.queued, true, JSON.stringify(sent.body));
  f.snapshot([run("1"), run("2", "queued")]);
  assert.equal(f.held.length, 2);
  const stop = await f.request("/api/bots/bot/interrupt", { threadId: "first" });
  assert.equal(stop.body.stopped, true);
  assert.deepEqual(stop.body.returned, []);
  f.snapshot([run("1", "interrupted"), pickedUp ? run("2") : { ...run("2", "queued"), queueHeld: true }]);
  const state = (await f.request("/api/t3/bots?botId=bot", undefined, phone)).body;
  assert.equal(state.bots[0].busy, pickedUp);
  assert.equal(f.app.writer("bot"), pickedUp ? "first" : undefined);
  assert.equal(f.held.length, pickedUp ? 1 : 0);
  assert.equal(f.commands.some(c => c.payload.type === "queued-run.cancel"), false);
  if (pickedUp) return;
  assert.deepEqual(state.queued.first.map(row => row.text), ["keep this"]);
  assert.deepEqual((await f.request("/api/t3/bots?botId=bot")).body.queued.first, []);
  const other = await f.open("other");
  await other("3");
  assert.equal(f.app.writer("bot"), "other");
});

test("the page Stop holds the queue and a later pickup is stopped by its own id", async t => {
  const f = await setup(t);
  await f.send("1");
  await f.send("2");
  f.snapshot([run("1"), run("2", "queued")]);
  await f.send("stop", { type: "run.interrupt", runId: "1", holdQueue: true });
  f.snapshot([run("1", "interrupted"), { ...run("2", "queued"), queueHeld: true }]);
  assert.equal(f.app.writer("bot"), undefined);
  f.snapshot([run("2")]);
  const { body } = await f.request("/api/t3/bots?botId=bot");
  assert.equal(body.bots[0].trialMessage, "m2");
  assert.equal(await f.app.interrupt("first", "1"), false);
  assert.equal(await f.app.interrupt("first", "2"), true);
  assert.deepEqual(f.commands.filter(c => c.payload.type === "run.interrupt").map(c => c.payload.runId), ["1", "2"]);
});

for (const legacy of [false, true]) test(legacy ? "an old missing file row is repaired without announcing the turn" :
  "a file without a local copy survives restart without a second charge", t => {
  const root = folder(t);
  const file = { id: "large", name: "photo.png", type: "image" };
  const user = { ...input("1"), text: "", attachments: [file] };
  const projection = threadProjection("native");
  const events = [];
  function reopen() {
    const store = history(root);
    const native = nativeTurns(store, message => store.record({ kind: "message", message }), (_, event) => events.push(event.type));
    return { store, native };
  }
  const first = reopen();
  first.store.uploads.keep(file.id);
  first.native.track({ messageId: user.messageId, attachments: [file] });
  const frame = { kind: "snapshot", snapshotSequence: 1, projection: { thread: { id: "native" },
    runs: [run("1", "failed")], attempts: [], nodes: [], providerTurns: [], turnItems: [user] } };
  projection.update([frame]);
  if (!legacy) first.native.observe([frame], projection);
  first.store.close();
  const next = reopen();
  try {
    next.native.observe([frame], projection);
    assert.deepEqual(events, legacy ? [] : ["turn.started", "turn.completed"]);
    assert.match(next.store.recover()[0].text, /photo.png/);
  } finally { next.store.close(); }
});

test("tool updates reuse saved progress only for the live run", t => {
  const store = history(folder(t));
  try {
    const published = [];
    const native = nativeTurns(store, message => {
      published.push(message.text);
      store.record({ kind: "message", message });
    });
    const projection = threadProjection("native");
    const note = n => ({ ...answer("1"), id: "p" + n, messageId: "p" + n, ordinal: n + 1, phase: "commentary", text: "step " + n });
    store.trackNative("m1");
    for (const row of [input("1"), note(1)]) {
      store.record({ kind: "message", message: { id: nativeMessageId(row), role: row.type === "user_message" ? "user" : "bot",
        kind: "text", text: row.text, at: 1 } });
    }
    let sequence = 0;
    const snapshot = (status, turnItems) => projection.update([{ kind: "snapshot", snapshotSequence: ++sequence, projection: {
      thread: { id: "native" }, runs: [run("1", status)], attempts: [], nodes: [], providerTurns: [], turnItems,
    } }]);
    const update = payload => projection.update([{ kind: "event", sequence: ++sequence,
      event: { type: "turn-item.updated", threadId: "native", payload } }]);
    projection.watchWorkers(frames => native.observe(frames, projection));
    const lookup = t.mock.method(store, "message");
    snapshot("running", [input("1"), note(1), note(2)]);
    assert.equal(native.busy(), true);
    const saved = nativeMessageId(note(1));
    assert.equal(lookup.mock.calls.filter(call => call.arguments[0] === saved).length, 1);
    lookup.mock.resetCalls();
    for (const id of ["first", "second"]) {
      update({ type: "command_execution", id, runId: "1", threadId: "native", nodeId: "root", status: "completed" });
    }
    assert.equal(lookup.mock.callCount(), 0);
    update(note(3));
    const finished = [input("1"), note(1), note(2), note(3), { ...answer("1"), ordinal: 5 }];
    snapshot("completed", finished);
    assert.equal(native.busy(), false);
    lookup.mock.resetCalls();
    snapshot("completed", finished);
    assert.ok(lookup.mock.callCount() > 0);
    assert.deepEqual(published, ["step 2", "step 3", "reply 1"]);
  } finally { store.close(); }
});

test("settled snapshots skip old progress without reading every saved turn", t => {
  const store = history(folder(t));
  try {
    const native = nativeTurns(store, message => store.record({ kind: "message", message }));
    const projection = threadProjection("native");
    const read = t.mock.method(projection, "read");
    const runs = ["1", "2"].map(id => run(id, "completed"));
    const turnItems = runs.flatMap(({ id }) => [input(id), { ...answer(id), ordinal: 3 }]);
    for (const row of runs) store.trackNative(row.userMessageId);
    function observe(snapshotSequence) {
      const frame = { kind: "snapshot", snapshotSequence, projection: {
        thread: { id: "native" }, runs, attempts: [], nodes: [], providerTurns: [], turnItems,
      } };
      projection.update([frame]);
      native.observe([frame], projection);
    }
    observe(1);
    // The snapshot can list progress before or after its saved reply.
    const note = id => ({ ...answer(id), id: "p" + id, messageId: "p" + id, phase: "commentary", text: "Checking" });
    turnItems.splice(1, 0, note("1"));
    turnItems.push(note("2"));
    read.mock.resetCalls();
    observe(2);
    observe(3);
    assert.equal(read.mock.callCount(), 0);
    turnItems.push({ ...answer("2"), id: "later", messageId: "later", ordinal: 4, text: "Later reply" });
    observe(4);
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual(store.recover().map(row => row.text), ["question 1", "reply 1", "question 2", "reply 2", "Later reply"]);
  } finally { store.close(); }
});

for (const phone of ["0", "1"]) test("reopening mixed turns keeps the last reply when the phone sent request " + phone, async t => {
  const root = folder(t);
  const identity = { botId: "bot", threadId: "chat" };
  const runs = [run("0", "interrupted"), run("1", "completed")].map((row, i) => ({ ...row, ordinal: i + 1 }));
  const progress = { ...answer("0"), phase: "commentary", text: "Working 0" };
  const turnItems = [input("0"), progress, input("1"), answer("1")];
  const projection = threadProjection("native");
  const frame = { kind: "snapshot", snapshotSequence: 1, projection: {
    thread: { id: "native" }, runs, attempts: [], nodes: [], providerTurns: [], turnItems,
  } };
  projection.update([frame]);
  let saved;
  for (const pass of ["original", "snapshot", "subscription"]) {
    const store = history(root);
    const chat = await openChat(async ({ onEvent }) => ({
      async send({ threadId, messageId }) {
        onEvent({ threadId, messageId, runId: phone, type: phone === "0" ? "interrupted" : "done", text: answer(phone).text });
        return { runId: phone, delivery: "started" };
      },
      async close() {},
    }), root, store.record, { identity });
    try {
      chat.replaceHistory(store.recover());
      if (pass === "original") {
        // Older versions saved page messages without progress. Phone messages use their own ids.
        for (const { id, userMessageId } of runs) {
          if (id === phone) {
            const { cardId, answered, ...body } = phoneMessage({ sendId: userMessageId, text: input(id).text }, identity.threadId);
            await chat.send(body);
          } else {
            store.trackNative(userMessageId);
            chat.worker({ id: nativeMessageId(input(id)), role: "user", kind: "text", at: 1, text: input(id).text });
            if (id === "1") chat.worker({ id: nativeMessageId(answer(id)), role: "bot", kind: "text", at: 2, text: answer(id).text });
          }
        }
        saved = store.recover();
        assert.deepEqual(saved.map(row => row.text).filter(Boolean), ["question 0", "question 1", "reply 1"]);
      } else {
        const native = nativeTurns(store, chat.worker);
        if (pass === "snapshot") native.observe([frame], projection);
        else projection.watchWorkers(frames => native.observe(frames, projection));
        assert.deepEqual(store.recover(), saved);
      }
    } finally {
      await chat.close();
      store.close();
    }
  }
});

test("only a later started run hides progress, even before its first item arrives", t => {
  const store = history(folder(t));
  try {
    store.trackNative("m0");
    store.record({ kind: "message", message: { id: nativeMessageId(input("0")), role: "user", kind: "text", at: 1, text: "question 0" } });
    const turnItems = [input("0"), { ...answer("0"), phase: "commentary", text: "Working 0" }];
    for (const status of ["running", "queued", "preparing", "cancelled"]) {
      const projection = threadProjection("native");
      const published = [];
      const native = nativeTurns(store, row => published.push(row.text));
      const runs = [run("0", "interrupted"), run("1", status)];
      projection.update([{ kind: "snapshot", snapshotSequence: 1, projection: {
        thread: { id: "native" }, runs, attempts: [], nodes: [], providerTurns: [], turnItems,
      } }]);
      projection.watchWorkers(frames => native.observe(frames, projection));
      assert.deepEqual(published, status === "running" ? [] : ["Working 0"], status);
    }
  } finally { store.close(); }
});
