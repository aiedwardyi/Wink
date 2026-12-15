import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { openChat, threadId } from "../chat/chat.ts";
import { createConnection } from "../chat/connect.ts";
import { bindLive } from "../live/bind.mjs";
import { catalog } from "../live/models.mjs";
import { openT3 } from "../runtime.mjs";
import { scratch } from "../runtime/release.mjs";

const selection = { instanceId: "codex", model: "example" };
const instances = catalog([{ instanceId: "codex", driver: "codex", enabled: true, installed: true,
  status: "ready", auth: { status: "authenticated" }, supportedRuntimeModes: ["approval-required"],
  models: [{ slug: "example", name: "Example", isCustom: false, capabilities: null }] }]);

async function trial(t) {
  const root = mkdtempSync(join(scratch, "connection-order-"));
  const state = join(root, "state");
  mkdirSync(state);
  const binding = bindLive({ root: state, instances });
  const page = "author";
  const native = "test-thread";
  const projectId = "test-project";
  const runtimeMode = "approval-required";
  const createdAt = new Date().toISOString();
  const thread = { id: native, projectId, runtimeMode, createdAt, archivedAt: null, deletedAt: null };
  const run = { threadId: native, id: "run:1", rootNodeId: "root", activeAttemptId: "attempt",
    userMessageId: "native1", providerInstanceId: "codex", status: "running" };
  const attempt = { id: "attempt", runId: run.id, rootNodeId: "root", attemptOrdinal: 1,
    providerInstanceId: "codex", status: "running" };
  const queued = { threadId: native, id: "run:2", userMessageId: "native2",
    providerInstanceId: "codex", status: "queued", activeAttemptId: null };
  const item = text => ({ id: "answer", type: "assistant_message", threadId: native, runId: run.id,
    nodeId: "root", messageId: "answer1", ordinal: 1, status: "running", text });
  let view, subscription, publish, sequence = 0, sends = 0, closed = 0, connection, down = false;
  const original = globalThis.WebSocket;
  t.after(async () => {
    try { await view?.close(); await connection?.close(); }
    finally {
      globalThis.WebSocket = original;
      binding.close();
      assert.equal(dirname(root), scratch);
      for (const file of ["drafts.sqlite", "state/receipts/receipts.sqlite", "state/resume.sqlite"]) {
        const path = join(root, file);
        if (existsSync(path)) unlinkSync(path);
      }
      for (const path of [join(state, "receipts"), state, root]) rmdirSync(path);
    }
  });

  function event(type, payload) {
    return { kind: "event", sequence: ++sequence, event: { threadId: native, type, payload } };
  }
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor() {
      if (down) throw new Error("Engine unreachable");
      subscription = this;
      queueMicrotask(() => this.onopen());
    }
    close() {}
    send(raw) {
      const { _tag, id, payload } = JSON.parse(raw);
      if (_tag === "Ack") return;
      assert.equal(payload.threadId, native);
      assert.equal(payload.requestCompletionMarker, true);
      publish = (...values) => this.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: id, values }) });
      publish({ kind: "snapshot", snapshotSequence: sequence, projection: {
        thread, runs: [], attempts: [], nodes: [], providerTurns: [], turnItems: [],
      } }, { kind: "synchronized" });
    }
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/rpc")) return Response.json({ ticket: "test" });
    const { id, method, params } = JSON.parse(options.body);
    if (method !== "tools/call") return Response.json({ id, result: {} });
    const reply = structuredContent => Response.json({ id, result: { structuredContent } });
    switch (params.name) {
      case "t3_project_list": return reply({ projects: [{ id: projectId, workspaceRoot: root }] });
      case "t3_thread_launch": return reply({ threadId: native, projectId, modelSelection: selection });
      case "t3_thread_read": return reply({ thread: { threadId: native, projectId, runtimeMode,
        createdAt, latestRunId: null, archived: false, providerInstanceId: "codex", model: selection.model } });
      case "t3_thread_configure": return reply({ threadId: native, runtimeMode, modelSelection: selection });
      case "t3_thread_send":
        sends++;
        return reply({ threadId: native, messageId: "native" + sends, runId: "run:" + sends,
          delivery: sends === 1 ? "started" : "queued" });
      default: assert.fail(params.name);
    }
  });
  let ordering, flushed;
  function control(use) {
    const socket = {
      readyState: 1,
      close() {},
      send(raw) {
        const { id, payload } = JSON.parse(raw);
        const interrupt = payload.type === "run.interrupt";
        if (interrupt) assert.equal(payload.holdQueue, true);
        else assert.equal(payload.type, "queued-run.cancel");
        const frames = interrupt ? [event("turn-item.updated", item("partial")),
          event("run-attempt.updated", { ...attempt, status: "interrupted" }),
          event("run.updated", { ...run, status: "interrupted" })] : [];
        if (sends > 1) frames.push(event("run.updated", { ...queued, queueHeld: true,
          status: interrupt ? "queued" : "cancelled" }));
        const ack = JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { sequence } } });
        if (ordering === "stream-first") publish(...frames);
        else flushed = setImmediate().then(() => publish(...frames));
        queueMicrotask(() => socket.onmessage({ data: ack }));
      },
    };
    queueMicrotask(() => socket.onopen());
    return use(socket);
  }

  connection = createConnection({
    root, instances, selection, session: { sessionId: "test", ownerId: "owner", actorId: "owner" },
    clientIdForPage: id => id === page ? "client" : undefined,
    loadBot: ({ botId, ownerId }) => ({ id: botId, ownerId, name: "Example" }),
    loadMemory: () => [], loadMembership: scope => ({ ...scope, allowed: true }), command: assert.fail,
    openRuntime: ({ onEvent, live }) => openT3({ root, onEvent, live: { ...binding, ...live,
      provider: selection, startServer: () => ({ origin: "http://127.0.0.1:1", cwd: root,
        closed: new Promise(() => {}), control, close() { closed++; } }) } }),
  });
  view = await openChat(connection.openRuntime, root, () => {}, connection.chatOptions);
  const snapshot = () => view.snapshot(page);
  await view.send({ threadId, sendId: "one", text: "first" }, page);
  publish(event("run.created", run), event("run-attempt.created", attempt), event("turn-item.updated", item("part")));
  assert.equal(snapshot().bots[0].trialMessage, "one");
  function draft() {
    const db = new DatabaseSync(join(root, "drafts.sqlite"), { readOnly: true });
    try { return JSON.parse(db.prepare("SELECT body FROM drafts WHERE sendId='two'").get().body); }
    finally { db.close(); }
  }
  return {
    async queue() {
      await view.send({ threadId, sendId: "two", text: "held", deliver: "after" }, page);
      publish(event("run.created", queued));
      assert.equal(snapshot().queued[threadId].length, 1);
      assert.equal(draft(), "held");
    },
    async stop(order) {
      ordering = order;
      const result = await view.stop("one", {}, false, page);
      await flushed;
      const row = snapshot().bots[0].messages.at(-1);
      assert.equal(result.stopped, true);
      assert.equal(row.stopped, true);
      t.diagnostic(JSON.stringify({ order, sends, saved: row.text, returned: result.returned.map(r => r.text) }));
      return { saved: row.text, returned: result.returned.map(r => r.text) };
    },
    async disconnect() {
      down = true;
      subscription.onclose();
      // The reply ends once the connection could not be opened again.
      for (let i = 0; i < 200 && !snapshot().bots[0].messages.some(row => row.text === "part"); i++) await setImmediate();
      const beforeClose = snapshot();
      await view.close();
      assert.equal(closed, 1);
      const observed = {
        sends, queued: beforeClose.queued[threadId].length,
        transcript: beforeClose.bots[0].messages.map(row => row.text ?? row.kind), body: draft(),
      };
      t.diagnostic(JSON.stringify(observed));
      return observed;
    },
  };
}

for (const [order, queued] of [["stream-first", false], ["ack-first", true], ["ack-first", false]]) {
  test("Stop preserves the final partial, " + order + ", queued=" + queued, async t => {
    const sample = await trial(t);
    if (queued) await sample.queue();
    const { saved, returned } = await sample.stop(order);
    assert.deepEqual(returned, queued ? ["held"] : []);
    assert.equal(saved, "partial");
  });
}

test("a lost subscription cannot prove pickup of a queued input", async t => {
  const sample = await trial(t);
  await sample.queue();
  const { transcript, body, queued, sends } = await sample.disconnect();
  assert.deepEqual({ promoted: transcript.includes("held"), body }, { promoted: false, body: "held" });
  assert.equal(queued, 1);
  assert.equal(sends, 2);
  assert.ok(transcript.includes("part"));
});
