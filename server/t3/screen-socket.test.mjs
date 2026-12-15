import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { screenSocket } from "./screen-socket.mjs";
import { screenHistory } from "./screen-history.mjs";
import { routeSelection } from "./screen-turns.mjs";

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

test("native picks go through the bot's account router with model options intact", () => {
  const host = {
    providers: [{ instanceId: "first", driverKind: "claudeAgent" }],
    route({ engine, model }) {
      assert.deepEqual({ engine, model }, { engine: "claudeAgent", model: "chosen" });
      return "second";
    },
  };
  const pick = { instanceId: "first", model: "chosen", options: [{ id: "effort", value: "medium" }] };
  assert.deepEqual(routeSelection(host, pick), { ...pick, instanceId: "second" });
});

function fixture(cwd, extra) {
  const frames = [], replies = [];
  const res = Object.assign(new EventEmitter(), { end() {}, write(line) { replies.push(JSON.parse(line.slice(5))); } });
  const socket = { send(data) { frames.push(JSON.parse(data)); }, close() { this.closed = true; }, closed: false };
  const screen = { host: { origin: "http://127.0.0.1:8799", providers: [{ instanceId: "one" }], access: { rpc: () => socket } },
    t3ThreadId: "native", projectId: "project", current: () => ({ cwd }), ...extra };
  const channel = screenSocket(screen, res, "?orchestrationProtocol=2", () => {});
  function request(tag, payload = {}, id = "1") {
    return channel.receive([JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] })]);
  }
  function receive(value) {
    socket.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [value] }) });
  }
  return { frames, replies, request, receive, socket, screen };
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

test("configuration does not expose accounts, endpoints or settings", async () => {
  const { request, replies, receive } = fixture();
  await request("subscribeServerConfig");
  receive({ type: "snapshot", config: { providers: [], settings: { private: "hidden" },
    directEndpoints: ["hidden"], secretReferences: ["hidden"], remoteOpenTargets: ["hidden"] } });
  assert.doesNotMatch(JSON.stringify(replies), /hidden/);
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
