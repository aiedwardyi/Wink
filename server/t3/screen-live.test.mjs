import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { after } from "node:test";
import { home } from "../testing/node-home.ts";
import { removeTestData } from "../testing/test-home.ts";

const { openFixture } = await import("../../lab/t3/live/app-fixture.mjs");
const { PhoneAccess } = await import("../phone-access.ts");
const { PHONE_COOKIE } = await import("../phone-auth.ts");
const { createPhoneRelay } = await import("../phone-relay/runtime.ts");
const { FakeClock } = await import("../phone-relay/testing/fake-clock.ts");
const { rig, StatusLog } = await import("../phone-relay/testing/harness.ts");
const { isRelayRequest } = await import("../phone-relay/via.ts");
const { savedPage } = await import("./history.ts");
const { createWorkerTurns } = await import("../worker-turn.ts");
const { chatLifecycle } = await import("./lifecycle.ts");
const { Store } = await import("../store.ts");
const { paneNoteWaiting } = await import("../pane-wake.ts");
const { closeMessageDb } = await import("../message-db.ts");
after(() => { closeMessageDb(); removeTestData(home); });

async function clients(t, app) {
  const r = await rig();
  const statuses = new StatusLog();
  const access = new PhoneAccess({
    dataDir: r.dataDir, env: {}, staticDir: null, config: () => r.config, saveEnabled() {},
    onChange: () => statuses.push(access.status()),
    start: options => createPhoneRelay(options, { clock: new FakeClock(), env: {}, connector: r.relay.connector(),
      ctSource: null, acmeInsecureDirectories: true }),
    google: { sub: () => "owner" },
  });
  const local = "Bearer " + randomUUID();
  async function handler(req, res) {
    let owner;
    if (isRelayRequest(req)) {
      const gate = await access.gate(req, res);
      if (gate.handled) return;
      owner = gate.phone?.id;
    } else if (req.headers.authorization === local) owner = "desktop";
    await app.handle(req, res, new URL(req.url, "http://localhost"), owner);
  }
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await access.stop();
    await r.close();
  });
  await access.start(handler);
  await statuses.until(s => s.state === "connected");
  function client(device, via = "google") {
    const remote = device !== "desktop";
    const session = remote && via !== "none" && (via === "google"
      ? access.phones.admit(device, via, "owner")
      : access.phones.redeem(access.phones.openPairing()[via], device));
    const cookie = session ? PHONE_COOKIE + "=" + session.token : "";
    const call = async (path, data, stream) => {
      const socket = remote && r.relay.phone(r.host);
      const headers = remote ? { host: r.host, cookie, origin: "https://" + r.host } : { authorization: local };
      const target = remote ? { host: r.host, createConnection: () => socket } : { host: "127.0.0.1", port: server.address().port };
      const req = request({ ...target, path, method: data ? "POST" : "GET", headers, signal: AbortSignal.timeout(30000) });
      const result = once(req, "response");
      req.end(Buffer.isBuffer(data) ? data : data && JSON.stringify(data));
      const [res] = await result;
      if (stream) return res;
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      if (socket) socket.destroy();
      return { status: res.statusCode, text: Buffer.concat(chunks).toString() };
    };
    call.revoke = () => access.phones.revoke(session.phone.id);
    return call;
  }
  return client;
}

async function connect(call, { url, threadId }, compact = false) {
  const document = await call(url);
  assert.equal(document.status, 200);
  const asset = /src="([^"]+\/assets\/index-[\w-]+\.js)"/.exec(document.text)?.[1];
  assert.ok(asset?.startsWith("/api/t3/screen/assets/"));
  assert.equal((await call(asset)).status, 200);
  assert.equal(JSON.parse((await call(url + ".well-known/t3/environment")).text).serverVersion, "0.1.16");
  const session = JSON.parse((await call(url + "api/auth/session")).text);
  assert.ok(Date.parse(session.expiresAt) > Date.now() + 3600000);
  const id = randomUUID();
  const stream = await call(url + "ws", { id, data: "?orchestrationProtocol=2" }, true);
  assert.equal(stream.statusCode, 200);
  const lines = createInterface({ input: stream })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, ":open");
  const answers = [];
  const updates = [];
  async function receive(match) {
    for (;;) {
      const { value, done } = await lines.next();
      assert.equal(done, false, "Stream closed");
      if (!value.startsWith("data:")) continue;
      const result = JSON.parse(value.slice(5));
      if (result._tag === "Chunk") {
        const ack = { _tag: "Ack", requestId: result.requestId };
        await call(url + "send", { id, data: [JSON.stringify(ack)] });
        for (const update of result.values) {
          if (update.event) updates.push(update.event);
          const row = update.event?.payload;
          if (row?.type === "assistant_message" && row.status === "completed") answers.push(row.text);
        }
      }
      if (match(result)) return result;
    }
  }
  async function rpc(tag, payload) {
    const frame = { _tag: "Request", id: randomUUID(), tag, payload, headers: [] };
    const sent = await call(url + "send", { id, data: [JSON.stringify(frame)] });
    assert.equal(sent.status, 200);
    return receive(result => result.requestId === frame.id);
  }
  await rpc("orchestration.subscribeShell", {});
  const snapshot = await rpc("orchestration.subscribeThread", { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true, acceptDedupedBodies: compact });
  assert.equal(snapshot.values[0].projection.thread.id, threadId);
  return { rpc, updates, thread: snapshot.values[0].projection.thread, receive,
    async event(match) {
      if (!updates.some(match)) await receive(() => updates.some(match));
      return updates.find(match);
    },
    close: () => stream.destroy(), answer: text => answers.includes(text) || receive(() => answers.includes(text)) };
}

test("an empty chat opens with Auto and follows a change to Ask without sending", { timeout: 90000 }, async t => {
  const client = await openFixture(t);
  const device = await clients(t, client.app);
  client.bots[0].autoApprove = true;
  const local = device("desktop");
  const contract = JSON.parse((await local("/api/t3/screen?botId=one&chatId=thread-one")).text);
  const channel = await connect(local, contract);
  try {
    assert.equal(channel.thread.runtimeMode, "full-access");
    client.bots[0].autoApprove = false;
    client.app.refreshRights("one");
    const change = await channel.receive(packet => packet.values?.some(row => row.event?.type === "thread.runtime-mode-updated"));
    assert.equal(change.values.find(row => row.event?.type === "thread.runtime-mode-updated").event.payload.runtimeMode, "approval-required");
    assert.equal((await client.trace()).some(row => row.method === "turn/start"), false);
  } finally {
    channel.close();
  }
});

test("one owner thread on desktop, phone and a second PC survives sleep and engine exit", { timeout: 120000 }, async t => {
  const client = await openFixture(t, { context: () => "\nProject note. Memory note." });
  const device = await clients(t, client.app);
  client.bots[0].modelSelection.model = "gpt-5.5";
  const path = "/api/t3/screen?botId=one&chatId=thread-one";
  assert.equal((await device("unpaired", "none")(path)).status, 403);
  assert.equal(client.engines.length, 0);
  const local = device("desktop");
  const contract = JSON.parse((await local(path)).text);
  assert.ok(contract.threadId, JSON.stringify(contract));
  const { url, threadId } = contract;
  assert.equal(url, "/api/t3/screen/one/" + encodeURIComponent(threadId) + "/");
  const cwd = join(client.root, "data/work");
  await writeFile(join(cwd, "note.txt"), "test file");
  for (const suffix of ["api/settings", "api/terminal", "api/phone/pair", "api/accounts",
    "api/orchestration/threads/other/history", "api/assets/foreign/file.txt"]) {
    assert.equal((await local(url + suffix)).status, 404);
  }
  assert.equal((await local("/api/t3/screen/one/other/")).status, 403);
  await client.follow("one");
  const messages = () => savedPage(join(client.root, "data"), "thread-one")?.messages ?? [];
  for (const name of ["desktop", "phone", "second-pc"]) {
    const call = device(name, name === "phone" ? "code" : "google");
    assert.deepEqual(JSON.parse((await call(path)).text), contract);
    const channel = await connect(call, contract);
    try {
      const file = await channel.rpc("projects.readFile", { cwd, relativePath: "note.txt" });
      assert.equal(file.exit.value.contents, "test file");
      const asset = await channel.rpc("assets.createUrl", { resource: { _tag: "workspace-file", threadId, path: "note.txt" } });
      assert.equal(asset.exit._tag, "Success", JSON.stringify(asset));
      assert.match(asset.exit.value.relativeUrl, /^\/api\/assets\/[a-f0-9]{64}\/note\.txt$/);
      assert.equal((await call(url.slice(0, -1) + asset.exit.value.relativeUrl)).text, "test file");
      const attachment = { type: "file", name: "test.txt", mimeType: "text/plain", sizeBytes: 4 };
      const upload = await channel.rpc("attachments.createUploadUrl", attachment);
      assert.equal(upload.exit._tag, "Success");
      const { relativeUrl, attachmentId } = upload.exit.value;
      assert.equal(relativeUrl, "/api/attachments/upload/" + attachmentId);
      const sent = await call(url.slice(0, -1) + relativeUrl, Buffer.from("file"));
      assert.equal(sent.status, 204);
      const preview = await channel.rpc("assets.createUrl", { resource: { _tag: "attachment", attachmentId } });
      assert.equal(preview.exit._tag, "Success");
      assert.equal((await call(url.slice(0, -1) + preview.exit.value.relativeUrl)).text, "file");
      const result = await channel.rpc("orchestration.dispatchCommand", {
        commandId: randomUUID(), type: "message.dispatch", messageId: randomUUID(), threadId,
        text: name, attachments: [], modelSelection: { instanceId: "codex", model: "gpt-5.5" },
        dispatchMode: { type: "start_immediately" }, createdBy: "user", creationSource: "web",
      });
      assert.equal(result.exit._tag, "Success", JSON.stringify(result));
      await channel.answer("reply " + name);
      await client.until(() => messages().at(-1)?.text === "reply " + name, "native reply in history");
      const rows = await client.trace();
      const started = rows.filter(row => row.method === "turn/start").at(-1);
      assert.equal(started.cwd, cwd);
      assert.equal(started.model, "gpt-5.5");
      const opened = rows.filter(row => /^thread\/(start|resume)$/.test(row.method)).at(-1);
      assert.match(opened.instructions, /You are Atlas.*\nProject note\. Memory note\./);
      assert.equal(started.raw, name);
      t.diagnostic(name + " opened the pinned client, read a project file and sent a native turn");
    } finally {
      channel.close();
    }
    if (name === "desktop") await client.drop();
    if (name === "phone") {
      const [engine] = client.engines;
      engine.kill();
      await once(engine, "close");
      // The shipped client probes the existing URL before it opens a replacement socket.
      assert.equal((await call(url + ".well-known/t3/environment")).status, 200);
    }
  }
  assert.equal(client.engines.length, 2);
  assert.deepEqual(messages().map(row => row.text), ["desktop", "reply desktop", "phone", "reply phone", "second-pc", "reply second-pc"]);
});

test("a chat opened during the account check keeps its model and effort", { timeout: 90000 }, async t => {
  const check = Promise.withResolvers();
  const client = await openFixture(t, { catalog: check.promise });
  const local = (await clients(t, client.app))("desktop");
  client.bots[0].modelSelection.effort = "medium";
  const first = local("/api/t3/screen?botId=one&chatId=thread-one");
  assert.equal(await Promise.race([first.then(() => "opened"), client.held.then(() => "checking")]), "checking");
  check.resolve();
  const channel = await connect(local, JSON.parse((await first).text));
  try {
    const { instanceId, model, options } = channel.thread.modelSelection;
    assert.deepEqual([instanceId, model, options?.map(o => o.value)], ["codex", "gpt-5.4", ["medium"]]);
  } finally { channel.close(); }
});

test("a chat still opens when the account check fails", { timeout: 90000 }, async t => {
  const failed = Promise.reject(new Error("no answer"));
  failed.catch(() => {});
  const client = await openFixture(t, { catalog: failed });
  const local = (await clients(t, client.app))("desktop");
  for (let i = 0; i < 2; i++) {
    const { status, text } = await local("/api/t3/screen?botId=one&chatId=thread-one");
    assert.equal(status, 200, text + client.warnings.join("\n"));
    assert.ok(JSON.parse(text).url, client.warnings.join("\n"));
  }
});

test("a chat opens when another chat adds the same folder first", { timeout: 90000 }, async t => {
  const client = await openFixture(t, { folderTaken: true });
  client.bots[0].cwd = join(client.root, "data", "shared");
  await mkdir(client.bots[0].cwd);
  const local = (await clients(t, client.app))("desktop");
  const { status, text } = await local("/api/t3/screen?botId=one&chatId=thread-one");
  assert.equal(status, 200, client.warnings.join("\n"));
  assert.ok(JSON.parse(text).url, client.warnings.join("\n"));
});

test("a message reaches the bot with the file attached to it", { timeout: 90000 }, async t => {
  const client = await openFixture(t);
  const local = (await clients(t, client.app))("desktop");
  const contract = JSON.parse((await local("/api/t3/screen?botId=one&chatId=thread-one")).text);
  await client.follow("one");
  const channel = await connect(local, contract);
  try {
    const file = { name: "test.txt", mimeType: "text/plain", sizeBytes: 4 };
    const upload = await channel.rpc("attachments.createUploadUrl", { type: "file", ...file });
    const { relativeUrl, attachmentId } = upload.exit.value;
    assert.equal((await local(contract.url.slice(0, -1) + relativeUrl, Buffer.from("file"))).status, 204);
    // The message box lists each attachment twice: as a file and as context for the text.
    const send = (id, text) => channel.rpc("orchestration.dispatchCommand", {
      commandId: randomUUID(), type: "message.dispatch", messageId: randomUUID(), threadId: contract.threadId, text,
      attachments: [{ type: "file", id, ...file }], titleSeed: text, deliveryIntent: "auto",
      context: { version: 1, records: [{ version: 1, contextId: "file_" + randomUUID(), label: file.name, kind: "file", attachmentId: id, ...file }] },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      dispatchMode: { type: "start_immediately" }, createdBy: "user", creationSource: "web",
    });
    assert.equal((await send("pending-" + randomUUID(), "other")).exit._tag, "Failure");
    const sent = await send(attachmentId, "read it");
    assert.equal(sent.exit._tag, "Success", JSON.stringify(sent));
    const turn = () => client.trace().then(rows => rows.find(row => row.method === "turn/start"));
    await client.until(turn, "the bot's turn");
    assert.match((await turn()).text, /^read it\n\n\[Attached file "test\.txt" is saved at: /);
  } finally { channel.close(); }
});

const typed = (channel, threadId, text, extra = {}) => channel.rpc("orchestration.dispatchCommand", {
  commandId: randomUUID(), type: "message.dispatch", messageId: randomUUID(), threadId, text, attachments: [],
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  dispatchMode: { type: "start_immediately" }, createdBy: "user", creationSource: "web", ...extra,
});

test("a QR-paired phone can answer and stop until removed", async t => {
  const client = await openFixture(t);
  const phone = (await clients(t, client.app))("phone", "token");
  const path = "/api/t3/screen?botId=one&chatId=thread-one";
  const opened = await phone(path);
  assert.equal(opened.status, 200);
  const contract = JSON.parse(opened.text);
  const { threadId } = contract;
  const channel = await connect(phone, contract);
  const command = payload => channel.rpc("orchestration.dispatchCommand", { commandId: randomUUID(), threadId, ...payload });
  try {
    assert.equal((await typed(channel, threadId, "question")).exit._tag, "Success");
    const question = event => event.payload?.type === "user_input_request";
    const { requestId } = (await channel.event(question)).payload;
    assert.equal((await command({ type: "runtime-request.respond", requestId, answers: { choice: "Yes" } })).exit._tag, "Success");
    await channel.answer("Answered Yes.");
    assert.equal((await typed(channel, threadId, "question")).exit._tag, "Success");
    await channel.event(event => question(event) && event.payload.requestId !== requestId);
    assert.equal((await command({ type: "thread.stop" })).exit._tag, "Success");
    await channel.event(event => event.type === "run.updated" && ["interrupted", "cancelled"].includes(event.payload.status));
  } finally { channel.close(); }
  phone.revoke();
  assert.equal((await phone(path)).status, 403);
  assert.equal((await phone(contract.url + "send", {})).status, 403);
});

async function workingChat(t, text) {
  const activity = [], ends = [], starts = [];
  const waiting = Promise.withResolvers();
  const { request } = chatLifecycle({
    store: { bot: () => client.bots[0], setActivity(...args) { activity.push(args); waiting.resolve(); } }, notify() {},
  });
  const client = await openFixture(t, { services: {
    started: (_bot, _id, _source, event) => starts.push(event.turnId),
    request,
    settled: (_bot, _id, ok) => ends.push(ok),
  } });
  const device = await clients(t, client.app);
  const local = device("desktop");
  const { url, threadId } = JSON.parse((await local("/api/t3/screen?botId=one&chatId=thread-one")).text);
  await client.follow("one");
  const channel = await connect(local, { url, threadId });
  t.after(channel.close);
  assert.equal((await typed(channel, threadId, text)).exit._tag, "Success");
  await client.until(() => starts.length, "screen turn");
  return { client, device, channel, activity, starts, ends, waiting: waiting.promise };
}

for (const owner of ["phone", "desktop"]) test(owner + " can stop a turn typed in the chat", async t => {
  const { client, device, channel, ends } = await workingChat(t, "hold");
  await channel.event(event => event.payload?.type === "assistant_message");
  const stop = await device(owner)("/api/bots/one/interrupt", {});
  assert.equal(stop.status, 200, stop.text);
  await client.until(() => ends.length, "interruption");
  assert.deepEqual(ends, [false]);
  assert.equal((await client.trace()).filter(row => row.method === "turn/interrupt").length, 1);
  assert.equal(client.app.writer("one"), undefined);
});

test("a screen approval waits on the user and keeps Stop bound to its run", { timeout: 90000 }, async t => {
  const { client, channel, activity, starts, ends, waiting } = await workingChat(t, "Check approval.");
  await channel.event(event => event.payload?.type === "approval_request");
  await waiting;
  assert.deepEqual(activity, [["one", "waiting-on-you", "thread-one"]]);
  assert.equal(client.app.writer("one"), "thread-one");
  assert.equal(await client.app.interrupt("thread-one", "stale"), false);
  assert.equal(await client.app.interrupt("thread-one", starts[0]), true);
  await client.until(() => ends.length, "stopped approval");
  assert.deepEqual(activity.at(-1), ["one", "working", "thread-one"]);
});

async function recordedDesktop(t, autoApprove = false) {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.4" }));
  const { threadId: savedId } = store.createBot({ name: "Atlas" }, { seedMessages: false });
  const client = await openFixture(t, { services: { record: { store } } });
  client.bots[0].threadId = savedId;
  client.bots[0].autoApprove = autoApprove;
  const device = await clients(t, client.app);
  const local = device("desktop");
  const contract = JSON.parse((await local("/api/t3/screen?botId=one&chatId=" + savedId)).text);
  const { threadId } = contract;
  await client.follow("one");
  const channel = await connect(local, contract);
  return { store, savedId, client, device, local, threadId, channel };
}

test("a report withdrawn before its pickup leaves the reply running and waits for the next turn", { timeout: 90000 }, async t => {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.4" }));
  const { id, threadId } = store.createBot({ name: "Atlas" }, { seedMessages: false });
  const ends = [];
  const client = await openFixture(t, { services: { record: { store },
    settled: (_bot, _turn, ok, _source, answer) => ends.push([ok, answer?.text]) } });
  Object.assign(client.bots[0], { id, threadId });
  const frames = await client.follow(id);
  const say = async text => assert.equal((await client.request("POST", "bots/" + id + "/messages", { threadId, sendId: randomUUID(), text })).status, 200);
  const bot = store.bot(id);
  const asked = Promise.withResolvers();
  const send = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype, "send", function (data) {
    const { text, dispatchMode } = JSON.parse(data).payload ?? {};
    if (dispatchMode?.type === "steer_active") {
      bot.paneWakePaused = true;
      client.engines[0].stdout.on("data", chunk => { if (chunk.includes(text.slice(6, 42))) asked.resolve(); });
    }
    return send.call(this, data);
  });
  await say("wait go");
  await client.until(() => JSON.stringify(frames()).includes("first half"), "the running reply");
  const note = store.appendMessage(threadId, { role: "bot", kind: "note", text: "Worker finished", workerSessionId: "worker" });
  await client.app.launch(threadId, note);
  await asked.promise;
  // This goes down the same pipe, after the report.
  await say("more");
  await client.until(() => ends.length, "the finished reply");
  assert.deepEqual(ends, [[true, "reply more"]]);
  bot.paneWakePaused = false;
  assert.ok(paneNoteWaiting(store, id, threadId));
  await say("next");
  await client.until(() => ends.length > 1, "the next reply");
  assert.deepEqual(ends[1], [true, "reply next"]);
  assert.deepEqual((await client.trace()).filter(row => row.method?.startsWith("turn/")).map(row => row.text), ["wait go", "more", "next"]);
});

test("a report waits for the next turn when the engine would stop the reply to deliver it", { timeout: 90000 }, async t => {
  const modelSelection = { instanceId: "grokAgent", model: "scripted" };
  const store = new Store(() => modelSelection);
  const { id, threadId } = store.createBot({ name: "Atlas" }, { seedMessages: false });
  const ends = [];
  const client = await openFixture(t, { services: { record: { store },
    settled: (_bot, _turn, ok, _source, answer) => ends.push([ok, answer?.text]) } });
  Object.assign(client.bots[0], { id, threadId, modelSelection });
  const shim = join(client.root, "shim.cjs");
  const agent = join(import.meta.dirname, "../../lab/t3/runtime/acp.mjs");
  await writeFile(join(client.root, "bin", "grok.exe"), "");
  await writeFile(shim, (await readFile(shim, "utf8")).replace('!== "codex.exe"', '!== "grok.exe"')
    .replace(JSON.stringify(join(client.root, "codex.mjs")), () => JSON.stringify(agent)));
  const frames = await client.follow(id);
  const say = async text => {
    const { status, body } = await client.request("POST", "bots/" + id + "/messages", { threadId, sendId: randomUUID(), text });
    assert.equal(status, 200, JSON.stringify(body));
  };
  await say("trial-continue visibly");
  await client.until(() => JSON.stringify(frames()).includes("ACP reply"), "the running reply");
  const note = store.appendMessage(threadId, { role: "bot", kind: "note", text: "Worker finished", workerSessionId: "worker" });
  await client.app.launch(threadId, note);
  await client.until(() => ends.length, "the finished reply");
  assert.deepEqual(ends, [[true, "ACP reply"]]);
  assert.ok(paneNoteWaiting(store, id, threadId));
  await say("next");
  await client.until(() => ends.length > 1, "the next reply");
  assert.deepEqual(ends[1], [true, "ACP reply"]);
  assert.deepEqual((await client.trace()).map(row => row.method).filter(method => /prompt|cancel/.test(method)), ["session/prompt", "session/prompt"]);
});

test("a desktop send during a phone edit follows the edited answer once", { timeout: 90000 }, async t => {
  const { store, savedId, client, device, threadId, channel } = await recordedDesktop(t, true);
  const phone = device("phone", "token");
  const release = Promise.withResolvers();
  try {
    await typed(channel, threadId, "Original");
    await channel.answer("reply Original");
    await client.idle("one");
    const original = store.activePath(savedId)[0];
    // Hold the edit until the desktop has pressed Send on the page it still sees.
    const entered = Promise.withResolvers(), posted = Promise.withResolvers();
    const send = WebSocket.prototype.send;
    t.mock.method(WebSocket.prototype, "send", function (data) {
      if (JSON.parse(data).payload?.type === "message.dispatch") {
        entered.resolve();
        return release.promise.then(() => send.call(this, data));
      }
      return send.call(this, data);
    });
    const edit = phone("/api/bots/one/messages/" + original.id + "/edit", { text: "wait Changed" });
    await entered.promise;
    // The browser finishes earlier traffic before it can post what the person typed.
    await channel.rpc("server.getConfig", {});
    const handle = client.app.handle;
    t.mock.method(client.app, "handle", (req, res, url, owner) => {
      const result = handle(req, res, url, owner);
      if (url.pathname.endsWith("/send") && owner === "desktop") setImmediate(posted.resolve);
      return result;
    });
    const sent = typed(channel, threadId, "From desktop");
    await posted.promise;
    release.resolve();
    const [edited, result] = await Promise.all([edit, sent]);
    assert.equal(edited.status, 200);
    assert.equal(result.exit._tag, "Success", JSON.stringify(result.exit));
    await client.release("Changed");
    await client.until(() => store.activePath(savedId).at(-1)?.text === "reply From desktop", "desktop answer");
    await client.idle("one");
    assert.deepEqual(store.activePath(savedId).map(row => row.text),
      ["wait Changed", "reply first half, second half", "From desktop", "reply From desktop"]);
    assert.deepEqual((await client.starts()).map(row => row.text), ["Original", "wait Changed", "From desktop"]);
  } finally {
    release.resolve();
    channel.close();
  }
});

test("a refused desktop edit leaves the same page and its later messages usable", { timeout: 90000 }, async t => {
  const { store, savedId, client, local, threadId, channel } = await recordedDesktop(t, true);
  try {
    for (const text of ["Base", "Later"]) {
      assert.equal((await typed(channel, threadId, text)).exit._tag, "Success");
      await channel.answer("reply " + text);
      await client.idle("one");
    }
    const before = store.activePath(savedId);
    const base = before.find(row => row.text === "Base");
    client.wire.mode = "refuse";
    const denied = await local("/api/bots/one/messages/" + base.id + "/edit", { text: "Refused edit" });
    client.wire.mode = undefined;
    assert.equal(denied.status, 502, denied.text);
    assert.equal(client.wire.changed, 1);
    assert.deepEqual(store.activePath(savedId), before);
    const page = JSON.parse((await local("/api/t3/screen?botId=one&chatId=" + savedId)).text);
    assert.equal(page.threadId, threadId);
    assert.equal((await typed(channel, threadId, "Continue")).exit._tag, "Success");
    await channel.answer("reply Continue");
    await client.idle("one");
    assert.deepEqual((await client.starts()).map(row => row.text), ["Base", "Later", "Continue"]);
  } finally { channel.close(); }
});

for (const action of ["resume", "remove"]) test(`a held desktop queue blocks edits and arrows until you ${action} the message`, { timeout: 90000 }, async t => {
  const { store, savedId, client, local, threadId, channel } = await recordedDesktop(t);
  try {
    assert.equal((await typed(channel, threadId, "Base")).exit._tag, "Success");
    await channel.answer("reply Base");
    await client.idle("one");
    const base = store.activePath(savedId).find(row => row.text === "Base");
    const sibling = store.branchMessage(savedId, base.id, "Other version");
    store.setActiveLeaf(savedId, base.id);
    const edit = () => local("/api/bots/one/messages/" + base.id + "/edit", { text: "Changed" });
    const arrow = () => local("/api/bots/one/active-branch", { messageId: sibling.id });

    const messageId = randomUUID();
    assert.equal((await typed(channel, threadId, "hold", { messageId })).exit._tag, "Success");
    await channel.event(e => e.type === "run.updated" && e.payload.userMessageId === messageId && e.payload.status === "running");
    const wait = await typed(channel, threadId, "QueueMARK", { dispatchMode: { type: "queue_after_active" } });
    assert.equal(wait.exit._tag, "Success");
    await channel.event(e => e.payload?.status === "queued");
    const stopped = await local("/api/bots/one/interrupt", { threadId: savedId });
    assert.equal(JSON.parse(stopped.text).stopped, true, stopped.text);
    const held = await channel.event(e => e.payload?.status === "queued" && e.payload.queueHeld);
    await client.idle("one");
    assert.equal((await client.starts()).some(row => row.text === "QueueMARK"), false);
    for (const request of [edit, arrow]) {
      const response = await request();
      assert.equal(response.status, 409, response.text);
      assert.equal(JSON.parse(response.text).error, "The chat has changed");
    }

    const command = action === "resume" ? { type: "queue.resume" } : { type: "queued-run.cancel", runId: held.payload.id };
    const result = await channel.rpc("orchestration.dispatchCommand", { ...command, commandId: randomUUID(), threadId });
    assert.equal(result.exit._tag, "Success");
    if (action === "resume") await channel.answer("reply QueueMARK");
    else await channel.event(e => e.payload?.id === held.payload.id && e.payload.status === "cancelled");
    await client.idle("one");
    assert.equal((await client.starts()).filter(row => row.text === "QueueMARK").length, action === "resume" ? 1 : 0);
    assert.equal((await edit()).status, 200);
    await client.idle("one");
    assert.equal((await arrow()).status, 200);
  } finally { channel.close(); }
});

test("a held desktop message survives a phone edit after restart", { timeout: 120000 }, async t => {
  const { store, savedId, client, local, threadId, channel } = await recordedDesktop(t);
  try {
    await typed(channel, threadId, "Base");
    await channel.answer("reply Base");
    await client.idle("one");
    const messageId = randomUUID();
    await typed(channel, threadId, "hold", { messageId });
    await channel.event(e => e.payload?.userMessageId === messageId && e.payload.status === "running");
    await typed(channel, threadId, "Waiting", { dispatchMode: { type: "queue_after_active" } });
    await channel.event(e => e.payload?.status === "queued");
    const stopped = await local("/api/bots/one/interrupt", { threadId: savedId });
    assert.equal(JSON.parse(stopped.text).stopped, true);
    await channel.event(e => e.payload?.status === "queued" && e.payload.queueHeld);
    await client.idle("one");
  } finally { channel.close(); }

  await client.restart();
  const device = await clients(t, client.app);
  const desktop = device("desktop"), phone = device("phone", "token");
  const original = store.activePath(savedId)[0];
  const edit = () => phone("/api/bots/one/messages/" + original.id + "/edit", { text: "Changed" });
  await client.follow("one");
  assert.equal((await edit()).status, 409);
  const page = JSON.parse((await desktop("/api/t3/screen?botId=one&chatId=" + savedId)).text);
  assert.equal(page.threadId, threadId);
  const reopened = await connect(desktop, page);
  try {
    assert.equal((await edit()).status, 409);
    const resumed = await reopened.rpc("orchestration.dispatchCommand", { commandId: randomUUID(), threadId, type: "queue.resume" });
    assert.equal(resumed.exit._tag, "Success");
    await reopened.answer("reply Waiting");
    await client.idle("one");
    assert.equal((await client.starts()).filter(row => row.text === "Waiting").length, 1);
    assert.equal((await edit()).status, 200);
    await client.idle("one");
  } finally { reopened.close(); }
});

test("Stop leaves a waiting phone message idle until the person resumes it", { timeout: 90000 }, async t => {
  const client = await openFixture(t);
  const device = await clients(t, client.app);
  const local = device("desktop"), phone = device("phone", "token");
  const contract = JSON.parse((await local("/api/t3/screen?botId=one&chatId=thread-one")).text);
  const { threadId } = contract;
  await client.follow("one");
  const channel = await connect(local, contract);
  try {
    assert.equal((await typed(channel, threadId, "hold")).exit._tag, "Success");
    await channel.event(e => e.type === "run.updated" && e.payload.status === "running");
    const sent = await phone("/api/bots/one/messages", { text: "from phone", sendId: "phone-message" });
    assert.equal(JSON.parse(sent.text).queued, true, sent.text);
    const stopped = await local("/api/bots/one/interrupt", { threadId: "thread-one" });
    assert.equal(JSON.parse(stopped.text).stopped, true, stopped.text);
    await channel.event(e => e.payload?.status === "interrupted");
    await channel.event(e => e.payload?.status === "queued" && e.payload.queueHeld);
    // The page can hear about the hold a moment before the bot's own state follows.
    await client.idle("one");
    const state = JSON.parse((await phone("/api/t3/bots?botId=one")).text);
    assert.equal(state.bots[0].busy, false);
    assert.equal(state.bots[0].activity, "idle");
    assert.equal(client.app.writer("one"), undefined);
    assert.deepEqual(state.queued["thread-one"].map(row => row.text), ["from phone"]);
    assert.equal((await client.starts()).some(r => r.text === "from phone"), false);
    const resumed = await channel.rpc("orchestration.dispatchCommand", { type: "queue.resume", commandId: randomUUID(), threadId });
    assert.equal(resumed.exit._tag, "Success", JSON.stringify(resumed));
    await channel.answer("reply from phone");
    await client.idle("one");
    assert.equal((await client.starts()).filter(r => r.text === "from phone").length, 1);
    assert.equal(client.app.writer("one"), undefined);
  } finally { channel.close(); }
});

test("automatic starts show only public questions live, after reopen and in Find", { timeout: 90000 }, async t => {
  const client = await openFixture(t);
  const local = (await clients(t, client.app))("desktop");
  const path = "/api/t3/screen?botId=one&chatId=thread-one";
  const contract = JSON.parse((await local(path)).text);
  const { threadId } = contract;
  await client.follow("one");
  const waiting = { id: randomUUID(), text: "say it again", role: "user", kind: "text", at: Date.now(), queueId: "held" };
  const peer = { botId: "two", name: "Second", color: "green" };
  const questions = [waiting.text, waiting.text, "@Second\n\nPublic peer question"];
  const live = await connect(local, contract, true);
  try {
    for (const [text, source] of [
      [waiting.text, { userMessage: waiting, excludeMessageIds: [waiting.id] }],
      ["private service note", { userMessage: { ...waiting, id: randomUUID() } }],
      ["private alarm", { cardContinuation: true, automationSource: "schedule" }],
      ["private pull request", { cardContinuation: true, automationSource: "github" }],
      ["private helper report", { cardContinuation: true, commsDepth: 1 }],
      ["private resume", { cardContinuation: true, onTaskResumed() {} }],
      ["private continuation", { cardContinuation: true, unattended: true, keepGoingWake: true }],
      ["private envelope", { peerSender: peer, transcriptText: "Public peer question", commsDepth: 1 }],
    ]) {
      await client.app.start("one", text, source);
      await client.idle("one");
    }
    await live.event(e => e.type === "run.updated" && e.payload.ordinal === 8 && e.payload.status === "completed");
    assert.doesNotMatch(JSON.stringify(live.updates), /\[wink:|private /);
    for (const type of ["message.updated", "turn-item.updated"]) {
      const rows = live.updates.filter(e => e.type === type).map(e => e.payload);
      const prompts = rows.filter(r => r.role === "user" || r.type === "user_message");
      assert.equal(prompts.length, questions.length);
      if (type === "message.updated") assert.deepEqual(prompts.map(r => r.text), questions);
    }
    assert.doesNotMatch(JSON.stringify((await client.bot("one")).messages), /\[wink:|private /);
  } finally { live.close(); }

  await client.restart();
  const desktop = (await clients(t, client.app))("desktop");
  await client.follow("one");
  const channel = await connect(desktop, JSON.parse((await desktop(path)).text));
  try {
    const { values: [{ projection }] } = await channel.rpc("orchestration.subscribeThread",
      { threadId, acceptBoundedSnapshot: true, acceptTextDeltas: true });
    for (const rows of [projection.messages, projection.turnItems, projection.visibleTurnItems.map(row => row.item)]) {
      assert.deepEqual(rows.filter(r => r.role === "user" || r.type === "user_message").map(r => r.text), questions);
      assert.doesNotMatch(JSON.stringify(rows), /\[wink:|private /);
    }
    // The first waiting message also appears in the reply.
    for (const [query, hits] of [["wink:", 0], ["Public peer", 1], ["say it again", 3], ["private", 0]]) {
      const result = await channel.rpc("orchestration.searchThread", { threadId, query });
      assert.equal(result.exit.value.totalMatches, hits, query);
    }
  } finally { channel.close(); }
});

test("engine exit ends a background page reply and the next message resumes once", { timeout: 90000 }, async t => {
  const ended = [], writers = new Map();
  const client = await openFixture(t, { services: { writers,
    settled: (_bot, _id, ok) => ended.push(ok),
  } });
  const local = (await clients(t, client.app))("desktop");
  const path = "/api/t3/screen?botId=one&chatId=thread-one";
  const contract = JSON.parse((await local(path)).text);
  const { threadId } = contract;
  await client.follow("one");
  const channel = await connect(local, contract);
  try {
    assert.equal((await typed(channel, threadId, "hold")).exit._tag, "Success");
    await channel.event(e => e.type === "run.updated" && e.payload.status === "running");
    const wait = await typed(channel, threadId, "later", { dispatchMode: { type: "queue_after_active" } });
    assert.equal(wait.exit._tag, "Success");
    await channel.event(e => e.payload?.status === "queued");
  } finally { channel.close(); }
  assert.equal(writers.get("one"), "thread-one");
  const [engine] = client.engines;
  engine.kill();
  await once(engine, "close");
  assert.deepEqual(ended, [false]);
  assert.equal(writers.size, 0);
  assert.equal((await client.bot("one")).busy, false);
  const reopened = await connect(local, JSON.parse((await local(path)).text));
  try {
    const resume = await reopened.rpc("orchestration.dispatchCommand", { type: "queue.resume", threadId, commandId: randomUUID() });
    assert.equal(resume.exit._tag, "Success", JSON.stringify(resume));
    await reopened.answer("reply later");
    await client.idle("one");
    assert.deepEqual(ended, [false, true]);
    assert.equal((await client.starts()).filter(row => row.text === "later").length, 1);
    assert.equal(writers.size, 0);
  } finally { reopened.close(); }
});

test("a bot can start helpers while it answers a message typed in the chat", { timeout: 90000 }, async t => {
  const turns = createWorkerTurns();
  const ended = [];
  const writers = new Map();
  const client = await openFixture(t, { services: { writers,
    started: (bot, _turn, source, event, model, mode) => {
      assert.deepEqual([source, model.model], [{}, "gpt-5.4"]);
      turns.capture(bot.id, bot.threadId, { instanceId: model.instanceId, driverKind: event.provider },
        { approval: mode === "full-access" ? "auto" : "ask" });
    },
    settled: (bot, _turn, ok, _source, answer) => { turns.settled(bot.threadId); ended.push([ok, answer?.text]); },
  } });
  client.bots[0].autoApprove = true;
  const local = (await clients(t, client.app))("desktop");
  const contract = JSON.parse((await local("/api/t3/screen?botId=one&chatId=thread-one")).text);
  await client.follow("one");
  const channel = await connect(local, contract);
  try {
    assert.equal((await typed(channel, contract.threadId, "wait go")).exit._tag, "Success");
    const turn = await client.until(() => turns.resolveWorkerTurn("one"), "the turn Wink starts helpers from");
    assert.deepEqual([turn.instanceId, turn.driverKind, turn.approval], ["codex", "codex", "auto"]);
    assert.equal(writers.get("one"), "thread-one");
    await client.release("go");
    await client.until(() => ended.length, "the end of the turn");
    assert.deepEqual(ended, [[true, "reply first half, second half"]]);
    assert.equal(turns.resolveWorkerTurn("one"), undefined);
    assert.equal(writers.size, 0);
  } finally { channel.close(); }
});

test("a picture sent in the chat stays in Wink's own copy of it", { timeout: 90000 }, async t => {
  const kept = [];
  const media = { picture: () => null, save(meta, bytes) {
    kept.push([meta.name, meta.mimeType, bytes.toString()]);
    return '<attached-image path="C:\\data\\11-22.png" />';
  } };
  const client = await openFixture(t, { services: { media } });
  const local = (await clients(t, client.app))("desktop");
  const contract = JSON.parse((await local("/api/t3/screen?botId=one&chatId=thread-one")).text);
  await client.follow("one");
  const channel = await connect(local, contract);
  try {
    const file = { name: "cat.png", mimeType: "image/png", sizeBytes: 5 };
    const { relativeUrl, attachmentId } = (await channel.rpc("attachments.createUploadUrl", { type: "image", ...file })).exit.value;
    assert.equal((await local(contract.url.slice(0, -1) + relativeUrl, Buffer.from("image"))).status, 204);
    const sent = await typed(channel, contract.threadId, "look", { attachments: [{ type: "image", id: attachmentId, ...file }] });
    assert.equal(sent.exit._tag, "Success", JSON.stringify(sent));
    const rows = () => savedPage(join(client.root, "data"), "thread-one")?.messages ?? [];
    await client.until(() => rows().find(row => row.role === "user"), "the saved message");
    assert.deepEqual(kept, [["cat.png", "image/png", "image"]]);
    assert.equal(rows().find(row => row.role === "user").text, 'look\n\n<attached-image path="C:\\data\\11-22.png" />');
  } finally { channel.close(); }
});
