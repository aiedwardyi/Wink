import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { after } from "node:test";

const root = process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "edit-chat-"));
const { createApp } = await import("./app.mjs");
const { Refusal } = await import("../../lab/t3/chat/chat.ts");
const { createChat } = await import("./chat.mjs");
const { chatLifecycle } = await import("./lifecycle.ts");
const { createMemoryLookup } = await import("../memory-lookup.ts");
const { ensureWorkspace, memorySystemPrompt, writeMemoryFile } = await import("../workspace.ts");
const { catalog } = await import("../../lab/t3/live/models.mjs");
const { Store } = await import("../store.ts");
const { threadProjection } = await import("../../lab/t3/runtime/projection.mjs");
const { closeMessageDb, insertMessage, setActiveLeaf, withMessageTransaction } = await import("../message-db.ts");
after(() => { closeMessageDb(); rmSync(root, { recursive: true, force: true }); });

function fixture(t, instanceId, engine, driver, configure) {
  const instances = catalog([{ driver, instanceId: engine, enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: ["first", "second"].map(slug => ({
      slug, name: slug, isCustom: false, capabilities: { optionDescriptors: [{ id: "effort", type: "select",
        options: [{ id: "low" }, { id: "high" }] }] },
    })) }]);
  const store = new Store(() => ({ instanceId, model: "first" }));
  const bot = store.createBot({ name: "Example" }, { seedMessages: false });
  const { id, threadId } = bot;
  const sessions = new Map(), calls = [];
  let parent, failure, replay;
  const reply = text => "Answer to " + text;
  async function openT3({ live, onEvent }) {
    live.onProject("project");
    const registry = live.resume.registry;
    const scope = registry.lookup(threadId) ?? registry.bind({ threadId, projectId: "project", t3ThreadId: randomUUID() });
    const key = scope.t3ThreadId;
    if (!sessions.has(key)) sessions.set(key, []);
    const transcript = sessions.get(key);
    if (replay?.threadId === key) live.onThread(scope, replay.projection);
    return {
      resume: () => scope, scope: () => scope, close() {},
      async send(input) {
        const { text } = await live.prepare(input);
        const { messageId, model, effort } = input;
        assert.equal(input.engine, engine);
        const runId = randomUUID();
        const receipt = { runId, delivery: "started" };
        parent = { live, scope, runId };
        const fail = failure;
        failure = undefined;
        if (fail === 409) throw new Refusal(409, "Chat changed");
        const reserved = live.receipts.reserve(input);
        if (fail === "pending") throw new Error("Unconfirmed delivery");
        if (fail === 502) {
          live.receipts.release(threadId, messageId, reserved.key);
          throw Object.assign(new Error("Refused"), { refused: true });
        }
        live.receipts.accept(threadId, messageId, reserved.key, receipt, { ...scope, t3MessageId: messageId });
        calls.push({ key, model, effort, text: input.text, history: [...transcript, text].join("\n") });
        transcript.push(text, reply(input.text));
        const data = { rootNodeId: "root", providerInstanceId: engine, status: "running" };
        const turn = { ...scope, messageId, t3MessageId: messageId, runId, attemptId: "attempt", attemptOrdinal: 1 };
        live.onProjection({ run: { ...data, threadId: key, id: runId, activeAttemptId: turn.attemptId, userMessageId: messageId },
          attempt: { ...data, id: turn.attemptId, runId, attemptOrdinal: 1 }, items: [] }, turn);
        onEvent({ ...turn, type: "done", text: reply(input.text) });
        if (fail === "accepted") throw new Error("Lost reply");
        return receipt;
      },
    };
  }
  const options = { root, lookup: () => ({ ...bot, cwd: root }), record: { store },
    restoreAccounts() {}, context: () => "", pin() {}, started() {}, settled() {}, publish() {}, sent() {}, ...configure?.(store) };
  const startHost = () => ({ instances, providers: instances, openT3, close() {},
    prepare(instructions, text) { return { text: instructions + text }; } });
  const start = () => createApp(options, { openTools: () => ({ bind() {}, close() {} }), startHost });
  let app = start();
  t.after(() => app?.close());
  async function request(path, body, method = "POST") {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), { method, headers: {} });
    const res = { writeHead(status) { this.status = status; }, end(data) { this.body = JSON.parse(data); } };
    await app.handle(req, res, new URL("http://localhost/api/bots/" + id + path), "desktop");
    return res;
  }
  return { bot, store, calls, request, path: () => store.activePath(threadId), send: text => app.start(id, text),
    edit: (row, text) => request("/messages/" + row.id + "/edit", { text }),
    failNext(mode) { failure = mode; },
    replayAnswer() {
      const { live, scope, runId } = parent;
      const threadId = scope.t3ThreadId;
      const input = live.receipts.accepted(scope).get(runId);
      const run = { id: runId, threadId, status: "completed", rootNodeId: "root", userMessageId: input.messageId };
      const item = { threadId, runId, nodeId: "root", rootNodeId: "root", status: "completed" };
      const projection = threadProjection(threadId);
      projection.update([{ kind: "snapshot", snapshotSequence: 1, projection: {
        thread: { id: threadId }, runs: [run], attempts: [], nodes: [], providerTurns: [], turnItems: [
          { ...item, ordinal: 1, type: "user_message", id: "user", messageId: input.messageId, text: calls.at(-1).text },
          { ...item, ordinal: 2, type: "assistant_message", id: "reply", messageId: "reply", text: reply(calls.at(-1).text) },
        ],
      } }]);
      replay = { threadId, projection };
    },
    helper() {
      const { live, scope, runId } = parent;
      const native = scope.t3ThreadId;
      const projection = threadProjection(native);
      const run = { id: runId, threadId: native, rootNodeId: "root", status: "completed" };
      const task = { id: "child", runId, threadId: native, parentNodeId: "root", origin: "provider_native",
        driver, providerInstanceId: engine, childThreadId: "helper", startedAt: new Date().toISOString() };
      let sequence = 1;
      projection.update([{ kind: "snapshot", snapshotSequence: sequence, projection: {
        thread: { id: native }, runs: [run], attempts: [], nodes: [], providerTurns: [], turnItems: [],
      } }]);
      live.onThread(scope, projection);
      replay = { threadId: native, projection };
      return (status, result) => projection.update([{ kind: "event", sequence: ++sequence,
        event: { threadId: native, type: "subagent.updated", payload: { ...task, status, result } } }]);
    },
    async restart() { await app.close(); app = start(); },
    async reopenChat(screenOnly = false) {
      await app.close();
      app = undefined;
      const chat = await createChat({ ...options, bot, screenOnly, host: startHost(), emit() {}, bind() {}, imported() {} });
      t.after(() => chat.close());
      return chat;
    } };
}

for (const [name, engine, driver] of [["claude", "claudeAgent", "claudeAgent"], ["codex", "codex", "codex"],
  ["antigravity", "gemini", "acpRegistry"], ["grok", "grokAgent", "acpRegistry"], ["muse", "muse", "muse"]]) {
  test(name + " answers from the kept branch and resumes it after restart", async t => {
    const f = fixture(t, name, engine, driver);
    await f.send("Keep cobalt");
    await f.send("Monday");
    await f.send("Do something else");
    const original = f.path()[2];
    const result = await f.edit(original, "Friday");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(f.path().map(row => row.text), ["Keep cobalt", "Answer to Keep cobalt", "Friday", "Answer to Friday"]);
    const edit = f.calls.at(-1);
    assert.equal(edit.text, "Friday");
    assert.doesNotMatch(edit.history, /Monday|Do something else/);
    assert.match(edit.history, /Answer to Keep cobalt/);
    assert.equal((await f.edit(original, "Friday")).status, 409);
    assert.equal(f.calls.length, 4);
    await f.restart();
    assert.equal((await f.edit(original, "Friday")).status, 409);
    assert.equal(f.calls.length, 4);
    await f.send("Continue");
    assert.match(f.calls.at(-1).history, /Friday/);
    assert.doesNotMatch(f.calls.at(-1).history, /Monday|Do something else/);
    assert.equal((await f.request("/active-branch", { messageId: original.id })).status, 200);
    await f.restart();
    await f.send("Check the original");
    assert.match(f.calls.at(-1).history, /Do something else/);
    assert.doesNotMatch(f.calls.at(-1).history, /Friday|Continue/);
  });
}

test("an edit before the page reopens waits for a helper and keeps its result", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Start a helper");
  const helper = f.helper();
  helper("running");
  await f.send("Later");
  const prompt = f.path().at(-2);
  await f.restart();
  const edit = () => f.edit(prompt, "Changed");
  assert.equal((await edit()).status, 409);
  assert.equal(f.calls.length, 2);
  helper("completed", "Checked the figures");
  assert.equal(f.path().find(row => row.helper)?.helper.result, "Checked the figures");
  assert.equal((await edit()).status, 200);
  await f.restart();
  await f.send("Continue");
  assert.deepEqual(f.path().filter(row => row.helper).map(row => row.helper.result), ["Checked the figures"]);
  assert.equal(f.calls.filter(call => call.text === "Changed").length, 1);
});

test("an unfinished native helper blocks editing and arrows after its parent finishes, but a pane does not", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Original");
  const [original] = f.path();
  assert.equal((await f.edit(original, "Edited")).status, 200);
  const [edited] = f.path();
  const arrow = () => f.request("/active-branch", { messageId: original.id });
  const helper = f.helper();
  helper("running");
  assert.equal(f.path().at(-1).helper.state, "working");
  for (const request of [() => f.edit(edited, "New"), arrow]) {
    const denied = await request();
    assert.equal(denied.status, 409);
    assert.equal(denied.body.error, "The chat has changed");
  }
  helper("completed");
  assert.equal(f.path().at(-1).helper.state, "done");
  const pane = f.store.appendMessage(f.bot.threadId, { role: "bot", kind: "launch", text: "Session: pane" });
  assert.equal((await f.edit(edited, "New")).status, 200);
  assert.equal((await arrow()).status, 200);
  assert.equal(f.store.row(f.bot.threadId, pane.id).text, pane.text);
});

for (const status of [409, 502]) test("a refused edit restores the prior chat and engine after a " + status, async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Base");
  const [original] = f.path();
  // Exercise a previous edit as well as the first, unnamed engine binding.
  if (status === 502) assert.equal((await f.edit(original, "Previous edit")).status, 200);
  await f.send("Later question");
  const before = f.path().map(row => row.id);
  const key = f.calls.at(-1).key;
  const prompt = f.path()[0];
  f.failNext(status);
  assert.equal((await f.edit(prompt, "Refused text")).status, status);
  assert.deepEqual(f.path().map(row => row.id), before);
  assert.ok(!f.store.messagesFor(f.bot.threadId).some(row => row.text === "Refused text"));
  if (status === 502) await f.restart();
  await f.send("Continue");
  await f.restart();
  f.store.threads.delete(f.bot.threadId);
  assert.deepEqual(f.path().slice(0, before.length).map(row => row.id), before);
  await f.send("After restart");
  for (const call of f.calls.slice(-2)) {
    assert.equal(call.key, key);
    assert.match(call.history, /Later question/);
    assert.doesNotMatch(call.history, /Refused text/);
  }
});

test("an edit with a pending receipt keeps its engine thread without resending", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Base");
  const [original] = f.path();
  f.failNext("pending");
  assert.equal((await f.edit(original, "Unconfirmed")).status, 502);
  const chat = await f.reopenChat();
  const screen = await chat.screen();
  assert.notEqual(screen.t3ThreadId, f.calls[0].key);
  assert.equal(screen.rows()[0].text, "Unconfirmed");
  assert.equal(f.calls.length, 1);
});

test("a restart after acceptance repairs the edit once without resending it", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Keep");
  await f.send("Original");
  const original = f.path().at(-2);
  await f.send("Discarded");
  const write = t.mock.method(f.store, "branchMessage", () => { throw new Error("Interrupted write"); });
  assert.equal((await f.edit(original, "Replacement")).status, 502);
  write.mock.restore();
  const accepted = f.calls.at(-1);
  assert.equal(accepted.text, "Replacement");
  f.replayAnswer();
  for (const next of ["Continue", "Again"]) {
    await f.restart();
    f.store.threads.delete(f.bot.threadId);
    await f.send(next);
    assert.equal(f.calls.at(-1).key, accepted.key);
    const rows = f.path().map(row => row.text);
    assert.deepEqual(rows.slice(0, 4), ["Keep", "Answer to Keep", "Replacement", "Answer to Replacement"]);
    assert.equal(rows.filter(text => text === "Answer to Replacement").length, 1);
    assert.ok(!f.path().some(row => row.text === "Discarded"));
    assert.equal(f.store.messageVersions(f.bot.threadId).get(original.parentId).length, 2);
  }
  assert.equal(f.calls.filter(call => call.text === "Replacement").length, 1);
  assert.equal((await f.request("/active-branch", { messageId: original.id })).status, 200);
  assert.equal(f.path().at(-1).text, "Answer to Discarded");
});

test("an accepted edit keeps the new chat when the delivery response is lost", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Base");
  const [original] = f.path();
  f.failNext("accepted");
  assert.equal((await f.edit(original, "Accepted edit")).status, 200);
  assert.equal(f.path()[0].text, "Accepted edit");
  await f.restart();
  await f.send("Continue");
  assert.equal(f.calls.at(-1).key, f.calls[1].key);
  assert.match(f.calls.at(-1).history, /Accepted edit/);
  assert.equal(f.calls.filter(call => call.text === "Accepted edit").length, 1);
});

test("regeneration drops the replaced answer and simultaneous edits send once", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("First");
  const [row] = f.path();
  const statuses = await Promise.all([f.edit(row, row.text), f.edit(row, row.text)]);
  assert.deepEqual(statuses.map(r => r.status).sort(), [200, 409]);
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(f.calls[1].history, /Answer to First/);
  const latest = f.path()[0];
  assert.equal((await f.edit(latest, "Changed")).status, 200);
  assert.doesNotMatch(f.calls.at(-1).history, /First/);
  const changed = await f.request("", { modelSelection: { instanceId: "codex", model: "second", effort: "high" } }, "PATCH");
  assert.equal(changed.status, 200);
  await f.send("Next");
  assert.equal(f.calls.at(-1).model, "second");
  assert.equal(f.calls.at(-1).effort, "high");
});

test("the page gets both version IDs while peer questions only see the selected path", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Original");
  const [original] = f.path();
  assert.equal((await f.edit(original, "Edited")).status, 200);
  const [edited] = f.path();
  const chat = await f.reopenChat();
  const versions = [original.id, edited.id];
  const current = await chat.screen();
  assert.deepEqual(current.links.get("saved-" + edited.id)?.versions, versions);
  assert.deepEqual(current.rows().map(row => row.text), ["Edited", "Answer to Edited"]);
  await chat.switchBranch(original.id);
  f.store.threads.delete(f.bot.threadId);
  const previous = await chat.screen();
  assert.equal(f.store.threads.has(f.bot.threadId), false);
  assert.deepEqual(previous.links.get("saved-" + original.id)?.versions, versions);
  assert.deepEqual(previous.rows().map(row => row.text), ["Original", "Answer to Original"]);
});

test("opening a cold edited chat keeps the transcript cold and links both versions in insertion order", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  const { threadId } = f.bot;
  await f.send("Context");
  await f.send("Original");
  const original = f.path().at(-2);
  assert.equal((await f.edit(original, "Edited")).status, 200);
  const [edited, answer] = f.path().slice(-2);
  withMessageTransaction(() => {
    let parentId = answer.id;
    for (let i = 0; i < 20_000; i++) {
      const id = "later-" + i;
      insertMessage(threadId, { id, parentId, at: answer.at + i + 1, role: i % 2 ? "bot" : "user", kind: "text", text: "Later " + i });
      parentId = id;
    }
    setActiveLeaf(threadId, parentId);
  });
  f.store.threads.delete(threadId);
  const chat = await f.reopenChat();
  assert.equal(f.store.threads.has(threadId), false);
  const screen = await chat.screen();
  assert.deepEqual(screen.links.get("saved-" + edited.id)?.versions, [original.id, edited.id]);
  assert.equal(f.store.threads.has(threadId), false);
});

function taskServices(store, memoryLookup) {
  const { tasks } = chatLifecycle({
    store, taskPacketForWrite: id => store.taskPacket(id), persistTaskPacket: (packet, options) => store.writeTaskPacket(packet, options),
    notOwnerChats: () => new Set(), closeMergedAsks: () => ({ ids: [], shown: p => p, notes: () => [] }),
    closing() {}, stampShownAsks() {}, saveLandedCloses() {},
    notes: memoryLookup && { memoryLookup, owner: () => "Owner", sync: () => [], window: () => 128_000,
      accountNotices: { forTurn: () => ({ text: "", commit() {} }) } },
  });
  return { tasks };
}

test("editing keeps the bot's full memory block even when it was updated after the prompt", async t => {
  const f = fixture(t, "codex", "codex", "codex", () => ({
    context: ({ id }, ...options) => memorySystemPrompt(id, false, true, ...options),
  }));
  await f.send("Original request");
  const [original] = f.path();
  writeMemoryFile(f.bot.id, "- Send weekly updates in Spanish.");
  const memory = memorySystemPrompt(f.bot.id);
  assert.match(memory, /weekly updates in Spanish/);
  assert.equal((await f.edit(original, "Corrected request")).status, 200);
  assert.ok(f.calls.at(-1).history.includes(memory), "the edit should receive the normal memory block");
  await f.restart();
  await f.send("Continue");
  assert.ok(f.calls.at(-1).history.includes(memory));
});

test("an edit can retrieve a matching note saved before the conversation", async t => {
  const lookup = createMemoryLookup({ dataDir: root, notesPath: () => undefined, clock: () => 0 });
  const f = fixture(t, "codex", "codex", "codex", store => taskServices(store, lookup));
  const dir = ensureWorkspace(f.bot.id);
  writeFileSync(join(dir, "memory", "routing.md"), "- COBALT WALRUS: invoice goes to the north office");
  await lookup.refresh(f.bot.id);
  await f.send("Check the spelling");
  assert.doesNotMatch(f.calls.at(-1).history, /north office/);
  assert.equal((await f.edit(f.path()[0], "cobalt walrus")).status, 200);
  assert.match(f.calls.at(-1).history, /invoice goes to the north office/);
});

test("editing and returning to the original version preserve the task goal, plan, asks and blockers", async t => {
  const f = fixture(t, "codex", "codex", "codex", taskServices);
  const { threadId } = f.bot;
  await f.send("Export the documnt");
  const [original] = f.path();
  const progress = {
    goal: "Publish the guide",
    plan: [{ step: "Review the PDF", status: "active" }],
    asks: [{ id: "A1", ask: "Add the index", status: "building", at: 1, changedAt: 2 }],
    blockers: [{ kind: "login", note: "Sign in to publish" }],
  };
  f.store.writeTaskPacket({ ...f.store.taskPacket(threadId), ...progress });
  const check = () => {
    const { goal, plan, asks, blockers } = f.store.taskPacket(threadId);
    assert.deepEqual({ goal, plan, asks, blockers }, progress);
  };
  check();
  assert.equal((await f.edit(original, "Export the document")).status, 200);
  check();
  assert.equal((await f.request("/active-branch", { messageId: original.id })).status, 200);
  await f.restart();
  await f.send("Continue");
  check();
});

test("a version on an older page still has its arrows and can return to the first prompt", async t => {
  const f = fixture(t, "codex", "codex", "codex");
  await f.send("Original");
  const [original] = f.path();
  assert.equal((await f.edit(original, "Edited")).status, 200);
  const [edited] = f.path();
  // Both versions now precede the current engine session.
  for (const messageId of [original.id, edited.id]) {
    assert.equal((await f.request("/active-branch", { messageId })).status, 200);
  }
  for (let i = 0; i < 400; i++) f.store.appendMessage(f.bot.threadId, { kind: "text", role: "bot", text: "Later " + i });
  const chat = await f.reopenChat(true);
  const current = await chat.screen();
  assert.equal(chat.paged(), true);
  assert.equal(chat.snapshot().bots[0].messages.length, 128);
  const frame = { kind: "snapshot", projection: {} };
  current.saved.prepend(frame);
  const rows = frame.projection.messages;
  let cursor = frame.historyCursor;
  const links = new Map();
  current.channels = new Map([["reader", { link(entries) { for (const [id, link] of entries) links.set(id, link); }, rewind() {}, close() {} }]]);
  while (cursor) {
    const page = await current.saved.page(new URLSearchParams({ cursor }));
    assert.ok(page.messages.length && rows.length < 402);
    rows.unshift(...page.messages);
    cursor = page.nextCursor;
    assert.equal(!!cursor, page.hasMoreHistory);
  }
  assert.deepEqual(rows.map(row => row.id), f.path().map(row => "saved-" + row.id));
  assert.equal(rows[0].text, "Edited");
  const key = "saved-" + edited.id;
  assert.deepEqual(links.get(key)?.versions, [original.id, edited.id]);
  assert.deepEqual(current.links.get(key)?.versions, [original.id, edited.id]);
  await chat.expand();
  await chat.switchBranch(original.id);
  assert.deepEqual(f.path().map(row => row.text), ["Original", "Answer to Original"]);
});
