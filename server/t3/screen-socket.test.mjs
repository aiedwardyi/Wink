import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { screenSocket } from "./screen-socket.mjs";
import { routeSelection } from "./screen-turns.mjs";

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

function fixture(cwd) {
  const frames = [], replies = [];
  const res = Object.assign(new EventEmitter(), { end() {}, write(line) { replies.push(JSON.parse(line.slice(5))); } });
  const socket = { send(data) { frames.push(JSON.parse(data)); }, close() { this.closed = true; }, closed: false };
  const screen = { host: { origin: "http://127.0.0.1:8799", providers: [], access: { rpc: () => socket } },
    t3ThreadId: "native", projectId: "project", current: () => ({ cwd }) };
  const channel = screenSocket(screen, res, "?orchestrationProtocol=2", () => {});
  function request(tag, payload = {}) {
    return channel.receive([JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })]);
  }
  function receive(value) {
    socket.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [value] }) });
  }
  return { frames, replies, request, receive, socket };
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
  const { request, replies, receive } = fixture();
  await request("orchestration.subscribeShell");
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
