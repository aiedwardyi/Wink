import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { history } from "./history.ts";
import { screenFiles } from "./screen-files.mjs";
import { screenSocket } from "./screen-socket.mjs";
import { screenHistory } from "./screen-history.mjs";
import { botSelection, nativeTurns } from "./screen-turns.mjs";
import { offered } from "./screen-commands.mjs";
import { catalog } from "../../lab/t3/live/models.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";

test("saved messages precede native turns and page only in their own chat", () => {
  const rows = Array.from({ length: 15000 }, (_, i) => ({
    id: String(i), at: i, kind: "text", role: i % 2 ? "bot" : "user", text: "row " + i,
  }));
  const history = screenHistory("one", rows);
  const frame = { kind: "snapshot", snapshotSequence: 8, projection: { messages: [{ text: "latest" }] } };
  history.prepend(frame);
  assert.deepEqual(frame.projection.messages.slice(-2).map(row => row.text), ["row 14999", "latest"]);
  const query = new URLSearchParams({ cursor: frame.historyCursor });
  assert.equal(screenHistory("two", rows).page(query), undefined);
  assert.equal(history.page(query).messages.at(-1).text, "row 14935");
  const more = { kind: "snapshot", hasMoreHistory: true, projection: {} };
  history.prepend(more);
  assert.deepEqual(more.projection, {});
});

test("a picture from another PC shows as a picture and comes from Wink's store", async () => {
  const rows = [{ id: "a", at: 1, kind: "text", role: "user", text: 'look\n\n<attached-image path="D:\\other pc\\11-22.png" />' }];
  const media = { picture: name => name === "11-22.png" ? { mime: "image/png", bytes: Buffer.from("image") } : null };
  const { request, receive, replies, frames, screen } = fixture(tmpdir(), { saved: screenHistory("native", rows), media });
  await request("orchestration.subscribeThread", { threadId: "native" });
  receive({ kind: "snapshot", snapshotSequence: 1, projection: { thread: { id: "native" } } });
  const { projection } = replies[0].values[0];
  assert.equal(projection.messages[0].text, "look");
  const [{ id, mimeType }] = projection.messages[0].attachments;
  assert.equal(mimeType, "image/png");
  const asked = () => frames.filter(frame => frame.tag === "assets.createUrl").length;
  await request("assets.createUrl", { resource: { _tag: "attachment", attachmentId: id } }, "2");
  assert.equal(asked(), 0);
  let body;
  await screen.files.serve({ method: "GET" }, { writeHead() {}, end(bytes) { body = bytes; } }, replies[1].exit.value.relativeUrl);
  assert.equal(String(body), "image");
});

function engines(route) {
  const effort = { optionDescriptors: [{ id: "effort", type: "select", options: ["low", "high"].map(id => ({ id, label: id })) }] };
  const engine = (instanceId, driver, slug) => ({ instanceId, driver, enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: [{ slug, name: slug, isCustom: false, capabilities: effort }] });
  return { route,
    instances: catalog([engine("codex", "codex", "gpt"), engine("claudeAgent", "claudeAgent", "sonnet")]),
    providers: catalog([engine("codex", "codex", "gpt"), engine("claudeAgent", "claudeAgent", "opus"),
      engine("claude_2", "claudeAgent", "sonnet")]) };
}

test("a message runs on the bot's own model and effort, on the account that has it", () => {
  const host = engines(({ engine, model }) => engine === "claudeAgent" && model === "sonnet" ? "claude_2" : engine);
  assert.deepEqual(botSelection(host, { instanceId: "claudeAgent", model: "sonnet", effort: "high" }),
    { instanceId: "claude_2", model: "sonnet", options: [{ id: "effort", value: "high" }] });
  // An effort this model never had must not stop the message.
  assert.deepEqual(botSelection(host, { instanceId: "codex", model: "gpt", effort: "max" }), { instanceId: "codex", model: "gpt" });
});

test("a missing model or engine says what to do instead of using another engine", () => {
  const signIn = new Refusal(409, "Sign in again");
  const host = engines(({ engine }) => { if (engine !== "codex") throw signIn; return engine; });
  assert.throws(() => botSelection(host, { instanceId: "claudeAgent", model: "retired" }), /Pick another one at the top/);
  assert.throws(() => botSelection(host, { instanceId: "codex", model: "retired" }), /Pick another one at the top/);
  assert.throws(() => botSelection(engines(({ engine }) => engine), { instanceId: "gemini", model: "neon" }), /isn't connected/);
  host.instances = [];
  assert.throws(() => botSelection(host, { instanceId: "claudeAgent", model: "sonnet" }), /Sign in again/);
});

test("a file keeps Wink's own copy under the engine's new name for it, also after a restart and an edit", async t => {
  const folder = await mkdtemp(join(tmpdir(), "chat-files-"));
  const engine = createServer((req, res) => { req.resume().once("end", () => res.end()); });
  await new Promise(done => engine.listen(0, "127.0.0.1", done));
  let store = history(folder);
  t.after(async () => {
    store.close();
    await new Promise(done => engine.close(done));
    await rm(folder, { recursive: true, force: true });
  });
  const open = () => screenFiles({ t3ThreadId: "native", uploads: store.uploads, host: { origin: "http://127.0.0.1:" + engine.address().port },
    media: { save: ({ name }, bytes) => "<" + name + " " + bytes + ">" } });
  let files = open();
  const link = { relativeUrl: "/api/attachments/upload/token", attachmentId: "pending-one", expiresAt: Date.now() + 60000 };
  files.rewrite(link, { name: "a.png" });
  await files.serve(Object.assign(Readable.from([Buffer.from("first")]), { method: "POST", headers: {} }), { writeHead() {}, end() {} }, link.relativeUrl);
  store.close();
  store = history(folder);
  files = open();
  assert.ok(files.attached([{ id: "pending-one" }]));
  assert.ok(!files.attached([{ id: "pending-other" }]));

  const published = [];
  const native = nativeTurns(store, row => published.push(row.text));
  native.track({ messageId: "message", attachments: [{ id: "pending-one" }] });
  const run = { id: "run", status: "running", rootNodeId: "root", userMessageId: "message" };
  const item = { type: "user_message", id: "item", messageId: "message", threadId: "native", runId: "run", rootNodeId: "root",
    text: "look", attachments: [{ id: "native-one" }], createdAt: "2026-12-15T00:00:00Z" };
  native.observe([{ kind: "event", event: { type: "turn-item.updated", payload: item } }], { run: () => run, read: () => ({ run, items: [item] }) });
  assert.deepEqual(published, ["look\n\n<a.png first>"]);

  files.remember([item]);
  const dataUrl = "data:image/png;base64," + Buffer.from("second").toString("base64");
  files.persisted([{ name: "b.png", mimeType: "image/png", dataUrl }], [{ id: "native-two" }]);
  native.track({ runId: "run", attachments: [{ id: "native-one" }, { id: "native-two" }] });
  assert.equal(store.attached("message"), "<a.png first>\n<b.png second>");
  native.track({ runId: "run" });
  assert.equal(store.attached("message"), "<a.png first>\n<b.png second>");
});

test("a helper streams its own commands and replies but cannot issue commands or upload", async () => {
  const { frames, request, receive, replies } = fixture(tmpdir(), { readOnly: true });
  await request("orchestration.subscribeThread", { threadId: "native" });
  receive({ kind: "event", event: { threadId: "native", type: "turn-item.updated", payload: { text: "step" } } });
  assert.equal(replies[0].values[0].event.payload.text, "step");
  for (const [tag, type] of [["orchestration.dispatchCommand", "message.dispatch"], ["orchestration.dispatchCommand", "thread.stop"],
    ["orchestration.dispatchCommand", "thread.visit"], ["attachments.createUploadUrl"], ["assets.persistChatAttachments"]]) {
    await request(tag, { threadId: "native", type }, type ?? tag);
    assert.equal(frames.length, 1);
    assert.equal(replies.at(-1).exit._tag, "Failure");
  }
});

function fixture(cwd, extra, query = "") {
  const frames = [], replies = [], signals = [];
  const res = Object.assign(new EventEmitter(), { writeHead() {}, end() {}, write(line) {
    if (line.startsWith("data:")) replies.push(JSON.parse(line.slice(5)));
    else signals.push(line.trim());
  } });
  const socket = { send(data) { frames.push(JSON.parse(data)); }, close() { this.closed = true; }, closed: false };
  function rpc(ackWindow) { return Object.assign(socket, { ackWindow }); }
  const screen = { host: { origin: "http://127.0.0.1:8799", providers: [{ instanceId: "one" }], access: { rpc } },
    t3ThreadId: "native", projectId: "project", current: () => ({ cwd }), ...extra };
  const channel = screenSocket(screen, res, "?orchestrationProtocol=2" + query, () => {});
  function request(tag, payload = {}, id = "1") {
    return channel.receive([JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] })]);
  }
  function receive(value) {
    socket.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [value] }) });
  }
  return { frames, replies, signals, request, receive, socket, screen, channel, res };
}

for (const [tag, payload] of [
  ["orchestration.subscribeThread", { threadId: "other" }],
  ["orchestration.dispatchCommand", { threadId: "other", type: "thread.stop", commandId: "cmd" }],
  ["server.getSettings"], ["server.updateSettings"], ["terminal.open"], ["terminal.write"],
  ["auth.createPairingLink"], ["server.listAccounts"], ["projects.writeFile"],
  ["assets.createUrl", { resource: { _tag: "attachment", attachmentId: "other" } }],
  ["assets.createUrl", { resource: { _tag: "workspace-file", threadId: "native", path: "../outside" } }],
  ["orchestration.dispatchCommand", { threadId: "native", commandId: "cmd", type: "thread.runtime-mode.set", runtimeMode: "full-access" }],
]) {
  test("denies " + tag + " " + JSON.stringify(payload ?? {}), async () => {
    const { request, frames, replies } = fixture(tmpdir());
    await request(tag, payload);
    assert.equal(frames.length, 0);
    assert.equal(replies[0].exit._tag, "Failure");
  });
}

test("the native shell sees one thread and one project", async () => {
  const { request, replies, receive, frames } = fixture();
  await request("orchestration.subscribeShell", { afterSequence: 12, knownProjectIdentities: "other", omitOlderSettled: true });
  const { payload } = frames[0];
  assert.equal(payload.omitOlderSettled, false);
  assert.equal(payload.afterSequence, undefined);
  assert.equal(payload.knownProjectIdentities, undefined);
  receive({ kind: "snapshot", snapshot: { threads: [{ id: "native" }, { id: "other" }],
    projects: [{ id: "project" }, { id: "other" }] } });
  assert.deepEqual(replies[0].values[0].snapshot, { threads: [{ id: "native" }], projects: [{ id: "project" }] });
});

for (const [tag, payload] of [
  ["orchestration.subscribePromptSuggestion", { threadId: "native" }],
  ["orchestration.subscribeCommandOutput", { threadId: "native", itemId: "item" }],
  ["subscribeServerConfig"], ["subscribeServerLifecycle"],
]) {
  test(tag + " passes null through and keeps the stream open", async () => {
    const { request, frames, replies, receive, socket } = fixture();
    await request(tag, payload);
    assert.equal(frames[0]?.tag, tag);
    receive(null);
    assert.deepEqual(replies, [{ _tag: "Chunk", requestId: "1", values: [null] }]);
    assert.equal(socket.closed, false);
  });
}

test("the access menu offers only Ask and Auto, respecting provider limits", async () => {
  const { request, replies, receive } = fixture();
  await request("subscribeServerConfig");
  const modes = ["approval-required", "full-access"];
  for (const supportedRuntimeModes of [undefined, [...modes, "auto", "auto-accept-edits"], ["approval-required"]]) {
    receive({ type: "snapshot", config: { settings: {}, sparseSettings: {}, providers: [{ instanceId: "one", supportedRuntimeModes }] } });
    const { settings, sparseSettings, providers } = replies.at(-1).values[0].config;
    // The composer hides a mode matching the client default.
    for (const config of [settings, sparseSettings]) {
      assert.ok(config.defaultRuntimeMode && !modes.includes(config.defaultRuntimeMode));
    }
    assert.deepEqual(providers[0].supportedRuntimeModes,
      supportedRuntimeModes?.length === 1 ? ["approval-required"] : modes);
  }
});

test("engines without a logo in the page carry the color its stylesheet finds them by", async () => {
  const { request, replies, receive } = fixture();
  await request("subscribeServerConfig");
  const ids = ["codex", "claudeAgent", "grokAgent", "gemini"];
  receive({ type: "snapshot", config: { providers: ids.map(instanceId => ({ instanceId, accentColor: "#123456" })) } });
  const colors = replies.at(-1).values[0].config.providers.flatMap(p => p.accentColor ?? []);
  const styles = readFileSync(new URL("../../src/components/T3Screen.css", import.meta.url), "utf8");
  assert.deepEqual([...styles.matchAll(/data-provider-accent-color="(.+?)"/g)].map(match => match[1]), colors);
  assert.equal(colors.length, 2);
});

test("configuration does not expose accounts, endpoints or settings", async () => {
  const { request, replies, receive } = fixture();
  await request("subscribeServerConfig");
  receive({ type: "snapshot", config: { providers: [], settings: { private: "hidden" },
    directEndpoints: ["hidden"], secretReferences: ["hidden"], remoteOpenTargets: ["hidden"] } });
  assert.doesNotMatch(JSON.stringify(replies), /hidden/);
});

test("models cannot appear as mentions", async () => {
  const { request, replies, receive } = fixture();
  await request("subscribeServerConfig");
  receive({ type: "snapshot", config: { providers: [{ models: [{ slug: "old" }] }] } });
  assert.equal(replies[0].values[0].config.providers[0].models[0].isLegacy, true);
});

test("the slash menu keeps compaction and omits commands with no handler in chat", async () => {
  const { request, replies, receive } = fixture();
  await request("subscribeServerConfig");
  const commands = ["model", "compact", "usage-limits", "settings"].map(name => ({ name }));
  receive({ type: "snapshot", config: { providers: [{ slashCommands: commands }] } });
  assert.deepEqual(replies[0].values[0].config.providers[0].slashCommands, [{ name: "compact" }]);
});

test("skills come from the active folder or the provider without exposing other workspaces", async () => {
  const { request, replies, receive } = fixture("home");
  await request("subscribeServerConfig");
  const skill = name => ({ name, path: "/private/" + name, enabled: true });
  receive({ type: "snapshot", config: { providers: [
    { skills: [skill("global"), { ...skill("disabled"), enabled: false }] },
    { skills: [], workspaceSnapshots: [{ cwd: "home", skills: [skill("local")] }, { cwd: "other", skills: [skill("foreign")] }] },
  ] } });
  const providers = replies[0].values[0].config.providers;
  assert.deepEqual(providers.map(p => (p.workspaceSnapshots?.[0] ?? p).skills.map(s => s.name)), [["global"], ["local"]]);
  assert.doesNotMatch(JSON.stringify(providers), /foreign|private/);
});

test("a skill refresh can fetch only the current engine's own folder catalog", async () => {
  const { request, replies, frames, socket } = fixture("home", { instance: () => "codex" });
  const query = { cwd: "home", instanceId: "codex", workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true };
  for (const change of [{ cwd: "other" }, { instanceId: "other" }, { reloadSecrets: true }, { refreshModels: true }]) {
    await request("server.refreshProviders", { ...query, ...change });
    assert.equal(replies.at(-1).exit._tag, "Failure");
  }
  await request("server.refreshProviders", query);
  assert.equal(frames.length, 1);
  const catalog = { cwd: "home", skills: [{ name: "design", enabled: true, path: "/private/design" }],
    slashCommands: [{ name: "compact" }, { name: "settings" }], models: [{ slug: "m" }] };
  const providers = [{ instanceId: "codex", workspaceSnapshots: [catalog, { ...catalog, cwd: "foreign" }] }];
  socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { providers } } }) });
  const result = replies.at(-1).exit.value.providers[0];
  assert.doesNotMatch(JSON.stringify(result), /foreign|private|settings/);
  assert.equal(result.workspaceSnapshots[0].skills[0].name, "design");
  assert.equal(result.workspaceSnapshots[0].models[0].isLegacy, true);
});

test("opens text only in the bound project", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "screen-"));
  await writeFile(join(cwd, "note.txt"), "hello");
  const { request, replies } = fixture(cwd);
  await request("projects.readFile", { cwd, relativePath: "note.txt" });
  assert.equal(replies[0].exit.value?.contents, "hello");
  await request("projects.readFile", { cwd, relativePath: "../note.txt" });
  assert.equal(replies[1].exit._tag, "Failure");
});

test("the page lists every connected engine, on opening and after each change", async () => {
  const { request, replies, receive, frames } = fixture();
  await request("subscribeServerConfig", { sparseSettings: true, providerStatusDeltas: true, checkStampDeltas: true });
  // Changes then arrive as full lists, so an engine that joins later is never half known.
  assert.deepEqual(frames[0].payload, { sparseSettings: true });
  const provider = (instanceId, driver, enabled = true) => ({ instanceId, driver, enabled, auth: { status: "authenticated", email: "hidden" } });
  const all = [provider("codex", "codex"), provider("claude_2", "claudeAgent"), provider("cursor", "cursor", false)];
  receive({ type: "snapshot", config: { settings: { private: "hidden" }, providers: all.slice(0, 1) } });
  receive({ type: "providerStatuses", payload: { providers: all } });
  const [{ config }] = replies[0].values;
  assert.deepEqual(config.settings.providerInstances, { codex: { driver: "codex", enabled: true } });
  const [settings, statuses] = replies[1].values;
  assert.deepEqual(settings, { version: 1, type: "settingsPatched", payload: { set: { providerInstances: {
    codex: { driver: "codex", enabled: true }, claude_2: { driver: "claudeAgent", enabled: true } } } } });
  assert.deepEqual(statuses.payload.providers.map(row => row.instanceId), ["codex", "claude_2"]);
  assert.doesNotMatch(JSON.stringify(replies), /hidden/);
});

test("the engine counts a confirmation the way the page means it, or it waits for one that never comes", async () => {
  const { socket, channel, frames } = fixture(tmpdir(), {}, "&ackWindow=4");
  assert.equal(socket.ackWindow, "4");
  await channel.receive([JSON.stringify({ _tag: "Ack", requestId: "1" })]);
  assert.deepEqual(frames, [{ _tag: "Ack", requestId: "1" }]);
});

test("an update the page does not need is confirmed to the engine, which would otherwise stop sending", async () => {
  const { request, replies, receive, frames } = fixture();
  await request("subscribeServerConfig");
  receive({ type: "keybindingsUpdated", payload: {} });
  assert.equal(replies.length, 0);
  assert.deepEqual(frames.at(-1), { _tag: "Ack", requestId: "1" });
});

for (const payload of [
  { type: "runtime-request.respond", requestId: "question", answers: { choice: "Yes" } },
  { type: "runtime-request.respond", requestId: "approval", decision: "accept", feedback: "go" },
  { type: "thread.user-input.dismiss", requestId: "question" },
  { type: "message.dispatch", messageId: "m", text: "/clear", attachments: [], freshContext: true },
  { type: "message.dispatch", messageId: "m", text: "why", attachments: [], context: { version: 1, records: [] } },
  { type: "provider.switch", modelSelection: { instanceId: "one", model: "m" } },
]) {
  test("a chat opened again can send " + payload.type + " " + JSON.stringify(payload.answers ?? payload.text ?? ""), async () => {
    const { request, frames, replies } = fixture();
    await request("orchestration.dispatchCommand", { threadId: "native", commandId: "cmd", ...payload });
    assert.deepEqual(replies, []);
    assert.equal(frames[0]?.payload.type, payload.type);
  });
}

test("only sending, editing or choosing a model waits for the engine list", async () => {
  const checking = Promise.withResolvers();
  const ready = [];
  const { screen, request, frames } = fixture(undefined, { prepare(payload) { ready.push(payload.type); } });
  screen.host.checking = checking.promise;
  const immediate = ["thread.visit", "thread.stop", "run.interrupt", "runtime-request.respond", "thread.user-input.dismiss"];
  const waiting = ["message.dispatch", "queued-run.edit", "thread.model-selection.set"];
  const pending = [...immediate, ...waiting].map((type, index) => request("orchestration.dispatchCommand", {
    threadId: "native", commandId: "cmd" + index, type,
    ...(type === "thread.model-selection.set" && { modelSelection: { instanceId: "one", model: "m" } }),
  }, String(index)));
  const before = ready.slice();
  checking.resolve();
  await Promise.all(pending);
  assert.deepEqual(before, immediate);
  assert.deepEqual(frames.map(frame => frame.payload.type), [...immediate, ...waiting]);
});

test("closing the page during preparation still delivers its message once", async () => {
  const ready = Promise.withResolvers(), preparing = Promise.withResolvers();
  const f = fixture(tmpdir(), { prepare() { preparing.resolve(); return ready.promise; } });
  const send = f.request("orchestration.dispatchCommand", { threadId: "native", commandId: "c",
    type: "message.dispatch", messageId: "m", text: "send once", attachments: [] });
  await preparing.promise;
  f.res.emit("close");
  ready.resolve();
  await send;
  assert.deepEqual(f.frames.map(frame => frame.payload.messageId), ["m"]);
  assert.equal(f.socket.closed, false);
  f.socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { sequence: 1 } } }) });
  assert.equal(f.socket.closed, true);
  assert.deepEqual(f.replies, []);
});

test("a retry during preparation joins the same delivery and receives its answer", async () => {
  const ready = Promise.withResolvers(), preparing = Promise.withResolvers();
  const f = fixture(tmpdir(), { prepare() { preparing.resolve(); return ready.promise; } });
  const payload = { threadId: "native", commandId: "c", type: "message.dispatch", messageId: "m", text: "one", attachments: [] };
  const send = f.request("orchestration.dispatchCommand", payload);
  await preparing.promise;
  f.res.emit("close");
  const socket = { send(data) { f.frames.push(JSON.parse(data)); }, close() {} };
  f.screen.host.access.rpc = () => socket;
  const again = screenSocket(f.screen, f.res, "?orchestrationProtocol=2", () => {});
  const retry = again.receive([JSON.stringify({ _tag: "Request", id: "2", tag: "orchestration.dispatchCommand", payload, headers: [] })]);
  ready.resolve();
  await send;
  const exit = { _tag: "Success", value: { sequence: 5 } };
  f.socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit }) });
  await retry;
  assert.deepEqual(f.frames.map(row => row.id), ["1"]);
  assert.deepEqual(f.replies, [{ _tag: "Exit", requestId: "2", exit }]);
});

test("reopening after Stop receives the refusal instead of starting the same command", async () => {
  const ready = Promise.withResolvers(), preparing = Promise.withResolvers();
  let attempts = 0;
  const f = fixture(tmpdir(), { prepare() {
    if (++attempts === 1) { preparing.resolve(); return ready.promise; }
  } });
  const payload = { threadId: "native", commandId: "c", type: "message.dispatch", messageId: "m", text: "stop", attachments: [] };
  const send = f.request("orchestration.dispatchCommand", payload);
  await preparing.promise;
  f.res.emit("close");
  ready.reject(Object.assign(new Refusal(409, "Stopped"), { stopped: true }));
  await send;
  const again = screenSocket(f.screen, f.res, "?orchestrationProtocol=2", () => {});
  await again.receive([JSON.stringify({ _tag: "Request", id: "2", tag: "orchestration.dispatchCommand", payload, headers: [] })]);
  assert.equal(attempts, 1);
  assert.deepEqual(f.frames, []);
  assert.equal(f.replies.at(-1).requestId, "2");
  assert.equal(f.replies.at(-1).exit.cause[0]._tag, "Interrupt");
});

test("a Stop receipt stays final when the stream closes before its acknowledgment", async () => {
  let attempts = 0;
  const f = fixture(tmpdir(), { prepare() {
    if (++attempts === 1) throw Object.assign(new Refusal(409, "Stopped"), { stopped: true });
  } });
  const payload = { threadId: "native", commandId: "c", type: "message.dispatch", messageId: "m", text: "one", attachments: [] };
  await f.request("orchestration.dispatchCommand", payload);
  f.res.emit("close");
  for (const id of ["2", "3"]) {
    const next = screenSocket(f.screen, f.res, "?orchestrationProtocol=2", () => {});
    await next.receive([JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", payload, headers: [] })]);
    assert.equal(attempts, 1);
    assert.equal(f.replies.at(-1).exit.cause[0]._tag, "Interrupt");
    if (id === "3") await next.receive([JSON.stringify({ _tag: "Received", requestId: id })]);
    next.close();
  }
  assert.equal(f.screen.deliveries.size, 0);
  assert.deepEqual(f.frames, []);
});

test("a refusal says why", async () => {
  const { request, frames, replies } = fixture(tmpdir(), { prepare() { throw new Refusal(409, "Pick another model"); } });
  await request("orchestration.dispatchCommand", { threadId: "native", commandId: "cmd", type: "message.dispatch", messageId: "m", text: "hi", attachments: [] });
  assert.equal(frames.length, 0);
  assert.equal(replies[0].exit.cause[0].defect, "Pick another model");
});

test("a file from this chat can be sent again, and one from another chat cannot", async () => {
  const { request, receive, frames, replies } = fixture();
  await request("orchestration.subscribeThread", { threadId: "native" });
  receive({ kind: "snapshot", snapshotSequence: 1, projection: { thread: { id: "native" }, turnItems: [],
    messages: [{ threadId: "native", attachments: [{ id: "waiting" }] }] } });
  const send = (id, file) => request("orchestration.dispatchCommand", { threadId: "native", commandId: "cmd", type: "message.dispatch",
    messageId: "m", text: "hi", attachments: [{ type: "file", id: file, name: "a.txt", mimeType: "text/plain", sizeBytes: 1, origin: "paste" }] }, id);
  await send("2", "waiting");
  assert.equal(frames.at(-1).payload.attachments[0].origin, "paste");
  await send("3", "other");
  assert.match(replies.at(-1).exit.cause[0].defect, /Attach it again/);
  await request("orchestration.dispatchCommand", { threadId: "native", commandId: "cmd", type: "runtime-request.respond",
    requestId: "question", answers: {}, attachmentsByQuestionId: { one: [{ id: "other" }] } }, "4");
  assert.match(replies.at(-1).exit.cause[0].defect, /Attach it again/);
});

test("an edit waits for the desktop send to be acknowledged before replacing the page", async () => {
  const { socket, channel, request, signals, replies } = fixture();
  socket.onopen();
  await request("orchestration.dispatchCommand", { threadId: "native", commandId: "cmd", type: "message.dispatch",
    messageId: "m", text: "hi", attachments: [] });
  channel.rewind();
  assert.deepEqual(signals, [":open"]);
  socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { sequence: 1 } } }) });
  assert.equal(replies[0].exit._tag, "Success");
  assert.deepEqual(signals, [":open", ":rewind"]);
});

test("a refresh from another PC keeps the connection and waits for the answer to a message on its way", async () => {
  const send = { threadId: "native", commandId: "cmd", type: "message.dispatch", messageId: "m", text: "hi", attachments: [] };
  const fixed = fixture(tmpdir(), { prepare() { fixed.channel.refresh(); } });
  fixed.socket.onopen();
  await fixed.request("orchestration.dispatchCommand", send);
  assert.equal(fixed.frames.length, 1);
  assert.deepEqual(fixed.signals, [":open"]);
  fixed.socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: { sequence: 1 } } }) });
  assert.equal(fixed.replies[0].exit._tag, "Success");
  assert.deepEqual(fixed.signals, [":open", ":renew"]);
  const refused = fixture(tmpdir(), { prepare() { refused.channel.refresh(); throw new Refusal(409, "Pick another model"); } });
  refused.socket.onopen();
  await refused.request("orchestration.dispatchCommand", send);
  assert.equal(refused.replies[0].exit.cause[0].defect, "Pick another model");
  assert.deepEqual(refused.signals, [":open", ":renew"]);
  // A page that is still connecting gets everything once it asks.
  const idle = fixture();
  idle.channel.refresh();
  assert.deepEqual(idle.signals, []);
  idle.socket.onopen();
  idle.channel.refresh();
  idle.channel.refresh();
  assert.deepEqual(idle.signals, [":open", ":renew", ":renew"]);
  for (const { socket } of [fixed, refused, idle]) assert.equal(socket.closed, false);
});

test("the page can check its connection, so it keeps a working one", async () => {
  const { request, frames, replies } = fixture();
  await request("server.probe");
  assert.equal(frames[0].tag, "server.probe");
  assert.deepEqual(replies, []);
});

test("find in chat reaches this chat only", async () => {
  for (const tag of ["orchestration.searchThread", "orchestration.searchThreadStream"]) {
    const { request, frames, replies } = fixture();
    await request(tag, { threadId: "native", query: "report" });
    assert.equal(frames.at(-1).payload.query, "report");
    await request(tag, { threadId: "other", query: "report" }, "2");
    assert.equal(frames.length, 1);
    assert.equal(replies.at(-1).exit._tag, "Failure");
  }
});

test("find counts the whole saved chat and steps beyond the loaded page", async () => {
  const rows = Array.from({ length: 1600 }, (_, i) => ({
    id: String(i), at: i, kind: "text", role: i % 2 ? "bot" : "user", text: i % 20 ? "other" : "Book",
  }));
  for (const stream of [false, true]) {
    const saved = screenHistory("native", rows);
    const { request, receive, socket, replies } = fixture(tmpdir(), { saved });
    const query = { threadId: "native", query: "book", start: { entryId: "saved-1580", occurrence: 0 }, offset: 1 };
    await request("orchestration.searchThread" + (stream ? "Stream" : ""), query);
    const empty = { snapshotSequence: 2, totalMatches: 0, activeIndex: 0, navigation: [], match: null };
    if (stream) receive(empty);
    else socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: empty } }) });
    const result = stream ? replies[0].values[0] : replies[0].exit.value;
    assert.equal(result.totalMatches, 80);
    assert.equal(result.activeIndex, 0);
    assert.deepEqual(result.match, { entryId: "saved-0", runId: "saved-run-0", occurrence: 0 });
    assert.ok(result.navigation.length <= 17);
    assert.ok(result.navigation.some(entry => entry.entryId === "saved-20" && entry.startIndex === 1));
    const frame = { kind: "snapshot", snapshotSequence: 2, projection: {} };
    saved.prepend(frame);
    assert.ok(!frame.projection.messages.some(row => row.id === result.match.entryId));
    let cursor = frame.historyCursor, page;
    while (cursor) {
      page = saved.page(new URLSearchParams({ cursor }));
      cursor = page.nextCursor;
    }
    assert.equal(page.messages[0].id, result.match.entryId);
  }
});

test("find joins saved hits and engine replies without counting a local message twice", async () => {
  const rows = [
    { id: "old", at: 1, kind: "text", role: "user", text: "Book BOOK" },
    { id: "hidden", at: 2, kind: "text", role: "bot", text: "Book", summarized: true },
    { id: "new", at: 3, kind: "text", role: "bot", text: "Book" },
  ];
  const saved = screenHistory("native", rows.slice(0, 2), rows);
  const { request, receive, replies } = fixture(tmpdir(), { saved });
  const match = { entryId: "answer", runId: "run", occurrence: 0 };
  const engine = { snapshotSequence: 3, activeIndex: 0, totalMatches: 1, match,
    navigation: [{ entryId: "answer", runId: "run", count: 1, startIndex: 0 }] };
  await request("orchestration.searchThreadStream", { threadId: "native", query: "book", start: match });
  receive({ ...engine, complete: false });
  receive(engine);
  const result = replies.at(-1).values[0];
  assert.equal(result.totalMatches, 3);
  assert.equal(result.activeIndex, 2);
  assert.deepEqual(result.match, match);
  assert.deepEqual(result.navigation.map(row => [row.entryId, row.count, row.startIndex]),
    [["saved-old", 2, 0], ["answer", 1, 2]]);
  await request("orchestration.searchThread", { threadId: "other", query: "book" }, "2");
  assert.equal(replies.at(-1).exit._tag, "Failure");
});

test("a picture added to a waiting message is copied and can be sent", async () => {
  const kept = new Map();
  const { request, frames, socket, screen } = fixture(tmpdir(), { media: { save: ({ name }, bytes) => "<" + name + " " + bytes + ">" },
    uploads: { keep: (id, tag) => kept.set(id, tag), known: id => kept.has(id), sent() {} } });
  const dataUrl = "data:image/png;base64," + Buffer.from("image").toString("base64");
  await request("assets.persistChatAttachments", { threadId: "native", messageId: "message",
    attachments: [{ type: "image", name: "a.png", mimeType: "image/png", sizeBytes: 5, dataUrl }] });
  assert.equal(frames.length, 1);
  socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1",
    exit: { _tag: "Success", value: { attachments: [{ type: "image", id: "native-one", name: "a.png" }] } } }) });
  assert.deepEqual([...kept], [["native-one", "<a.png image>"]]);
  assert.ok(screen.files.attached([{ id: "native-one" }]));
});

test("the page does not offer to go back to an earlier message", async () => {
  const { request, socket, replies } = fixture();
  await request("server.getConfig");
  socket.onmessage({ data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success", value: {
    providers: [{ instanceId: "codex", driver: "codex", enabled: true, supportsConversationRollback: true }] } } }) });
  assert.equal(replies[0].exit.value.providers[0].supportsConversationRollback, false);
});

test("the page does not offer what it cannot open", () => {
  const capabilities = { sideChats: true, voiceTranscription: true, cloudVoiceTranscription: true, freshContext: true };
  assert.deepEqual(offered({ environmentId: "one", capabilities }), { environmentId: "one", capabilities: { freshContext: true } });
  assert.equal(offered(undefined), undefined);
});

test("a dropped phone page cannot write a late refusal or a late open", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { channel, request, replies, socket } = fixture(tmpdir(), {
    async prepare() { entered.resolve(); await release.promise; throw new Refusal(409, "Chat changed"); },
  });
  const sent = request("orchestration.dispatchCommand", { threadId: "native", commandId: "cmd",
    type: "message.dispatch", messageId: "m", text: "hi", attachments: [] });
  await entered.promise;
  channel.close();
  release.resolve();
  await sent;
  assert.deepEqual(replies, []);
  socket.onopen();
});

test("a page transport error closes only its own connection", () => {
  const { res, socket } = fixture();
  res.emit("error", new Error("Disconnected"));
  assert.equal(socket.closed, true);
});
