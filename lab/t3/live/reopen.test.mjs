import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { openT3 } from "../runtime.mjs";
import { startServer } from "../runtime/host.mjs";
import { scratch } from "../runtime/release.mjs";
import { session } from "../runtime/session.mjs";
import { bindLive } from "./bind.mjs";
import { catalog } from "./models.mjs";

const provider = { instanceId: "codex", model: "gpt-5.4", effort: "medium" };
const instances = catalog([{
  instanceId: provider.instanceId, driver: "codex", enabled: true, installed: true,
  status: "ready", auth: { status: "unknown" },
  models: ["gpt-5.4", "gpt-5.5"].map(slug => ({
    slug, name: slug, isCustom: false, capabilities: { optionDescriptors: [
      { type: "select", id: "reasoningEffort", options: [{ id: "medium" }] },
    ] },
  })),
}]);

async function connect(host, root, store, browser = false) {
  const events = [];
  const resumed = [];
  const binding = bindLive({ root: store, instances, onResume(projection, scope) {
    resumed.push({ projection, scope });
  } });
  const changes = new EventEmitter();
  let adapter;
  try {
    adapter = await openT3({
      root, browser,
      live: {
        ...binding, provider,
        startServer() {
          // The test owns the host and its browser grant across client lifetimes.
          return { ...host, access: browser ? host.access : undefined, close() {} };
        },
      },
      onEvent(event) {
        events.push(event);
        changes.emit("change");
      },
    });
  } catch (error) {
    binding.close();
    throw error;
  }
  async function receive(messageId, type) {
    const signal = AbortSignal.timeout(15000);
    for (;;) {
      const event = events.find(item => item.type === "error" || (item.messageId === messageId && item.type === type));
      if (event) {
        assert.equal(event.type, type, event.text);
        return event;
      }
      await once(changes, "change", { signal });
    }
  }
  async function close() {
    try { await adapter.close(); } finally { binding.close(); }
  }
  return { adapter, binding, events, resumed, receive, close };
}

function checkpoint(store, threadId) {
  const db = new DatabaseSync(join(store, "resume.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT createdAt, sequence FROM threads WHERE threadId = ?").get(threadId);
  } finally {
    db.close();
  }
}

test("a cold client reuses the pinned T3 thread, accepted runs and latest selection", { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(scratch, "reopen-host-"));
  const store = await mkdtemp(join(scratch, "reopen-store-"));
  t.diagnostic(root);
  t.diagnostic(store);
  const host = await startServer(root, { browser: true });
  let client, tools;
  async function open(browser) {
    await client?.close();
    client = await connect(host, root, store, browser);
    return client;
  }
  try {
    tools = await session(host);
    const first = await open(true);
    const threadId = "conversation";
    const input = { threadId, messageId: "one", text: "first", engine: provider.instanceId,
      model: provider.model, effort: provider.effort, mode: "queue" };
    const accepted = await first.adapter.send(input);
    const done = await first.receive("one", "done");
    assert.equal(done.runId, accepted.runId);
    const route = first.adapter.scope(threadId);
    const other = first.adapter.inner.threadId;
    assert.notEqual(other, route.t3ThreadId);
    const held = { ...input, messageId: "two", text: "hold", model: "gpt-5.5" };
    const active = await first.adapter.send(held);
    const partial = await first.receive("two", "delta");
    assert.equal(partial.runId, active.runId);
    assert.notEqual(active.runId, accepted.runId);
    const scope = first.adapter.scope(threadId, active.runId);
    const next = await open(false);
    const native = { threadId: route.t3ThreadId };
    const read = async () => (await tools.call("t3_thread_read", { ...native, limit: 1 })).thread;
    const thread = await read();
    assert.equal(thread.latestRunId, active.runId);
    assert.equal(thread.runCount, 2);
    assert.equal(thread.model, held.model);
    const saved = checkpoint(store, threadId);
    assert.equal(saved.createdAt, thread.createdAt);
    assert.ok(saved.sequence > 0);
    const config = await tools.call("t3_thread_configure", native);
    assert.equal(config.threadId, route.t3ThreadId);
    assert.equal(config.runtimeMode, "approval-required");
    assert.deepEqual(config.modelSelection, next.binding.select({ ...provider, model: held.model }));

    assert.deepEqual(await next.adapter.resume(threadId), route);
    assert.deepEqual(next.adapter.scope(threadId, active.runId), scope);
    assert.equal(next.resumed.length, 1);
    const [{ projection, scope: restored }] = next.resumed;
    assert.deepEqual(restored, route);
    assert.equal(projection.read(accepted.runId).attempt.id, done.attemptId);
    assert.equal(projection.read(active.runId).run.userMessageId, scope.t3MessageId);
    assert.deepEqual(await next.adapter.send(input), accepted);
    assert.deepEqual(await next.adapter.send(held), active);
    assert.deepEqual(next.events, []);
    assert.equal((await read()).runCount, 2);

    assert.throws(() => next.binding.resume.registry.bind({ ...route, threadId: "other" }), /Conflicting/);
    const wrong = { ...input, threadId: "wrong" };
    next.binding.resume.registry.bind({ ...route, threadId: wrong.threadId, t3ThreadId: other });
    const { receipts } = next.binding;
    receipts.accept(wrong.threadId, wrong.messageId, receipts.reserve(wrong).key, active,
      { ...scope, threadId: wrong.threadId });
    await assert.rejects(next.adapter.send(wrong), /receipt scope/);
    assert.equal(next.adapter.scope(wrong.threadId), undefined);
    assert.equal(next.resumed.length, 1);

    const steer = { ...held, mode: "steer", messageId: "three", text: "continue" };
    await assert.rejects(next.adapter.send({ ...steer, model: input.model }), /selection/);
    assert.deepEqual(await next.adapter.send(steer), { runId: active.runId, delivery: "steered" });
    assert.equal((await next.receive("three", "done")).text, "reply continue");
    const last = await next.adapter.send({ ...input, messageId: "four", text: "again" });
    assert.notEqual(last.runId, active.runId);
    assert.notEqual(last.runId, accepted.runId);
    assert.equal((await next.receive("four", "done")).text, "reply again");
    assert.deepEqual(next.adapter.scope(threadId), route);
    const final = await read();
    assert.equal(final.runCount, 3);
    assert.equal(final.latestRunId, last.runId);
    assert.equal(final.createdAt, saved.createdAt);
    assert.ok(checkpoint(store, threadId).sequence > saved.sequence);
    const trace = (await readFile(join(root, "fixture.ndjson"), "utf8")).trim().split("\n").map(JSON.parse);
    const starts = trace.filter(row => row.method === "turn/start");
    assert.deepEqual(starts.map(row => row.model), [input.model, held.model, input.model]);
    assert.equal(new Set(starts.map(row => row.threadId)).size, 1);
    assert.equal(trace.filter(row => row.method === "turn/steer").length, 1);

    const raced = await open(false);
    const { resume } = raced.binding;
    const { resumeThread } = resume;
    resume.resumeThread = async args => {
      const modelSelection = raced.binding.select({ ...provider, model: held.model });
      const result = await tools.call("t3_thread_configure", { ...native, modelSelection });
      assert.ok(Number.isSafeInteger(result.sequence) && result.sequence > 0);
      return resumeThread(args);
    };
    await assert.rejects(raced.adapter.resume(threadId), /selection/);
    assert.equal(raced.adapter.scope(threadId), undefined);
    assert.deepEqual(raced.resumed, []);

    const fresh = await open(false);
    assert.deepEqual(await fresh.adapter.resume(threadId), route);
    assert.deepEqual(await fresh.adapter.send(held), active);
    assert.deepEqual(fresh.events, []);
    assert.equal((await read()).runCount, 3);
  } finally {
    try {
      await client?.close();
    } finally {
      try { await tools?.close(); } finally { await host.close(); }
    }
  }
});
