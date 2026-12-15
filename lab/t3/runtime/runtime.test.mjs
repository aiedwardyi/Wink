import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { openT3 } from "../runtime.mjs";

const scratch = resolve(".omb-scratch");
mkdirSync(scratch, { recursive: true });
const fresh = () => mkdtemp(join(scratch, "trial-"));

test("rejects relative, repository and populated roots without modifying them", async () => {
  const root = await fresh();
  await writeFile(join(root, "sentinel"), "unchanged");
  for (const path of [".", process.cwd(), root]) {
    await assert.rejects(openT3({ root: path, onEvent() {} }), /absolute|empty|workspace/);
  }
  assert.deepEqual(await readdir(root), ["sentinel"]);
});

async function fixture(t) {
  const root = await fresh();
  const events = [];
  const server = await openT3({ root, onEvent: event => events.push(event) });
  t.after(() => server.close());
  async function received(messageId, type) {
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      const event = events.find(e => e.messageId === messageId && (e.type === type || e.type === "error"));
      if (event) {
        assert.equal(event.type, type, event.text);
        return event;
      }
      await delay(20);
    }
    assert.fail(JSON.stringify({ messageId, type, events }));
  }
  const trace = async () => (await readFile(join(root, "fixture.ndjson"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { root, server, events, received, trace };
}

function request(messageId, text, mode = "queue") {
  return { threadId: "../opaque/한 글", messageId, text, engine: "codex", model: "gpt-5.4", mode };
}

test("T3 owns the run, replay, queue, steering, Stop and shutdown", { timeout: 90000 }, async (t) => {
  const { server, root, events, received } = await fixture(t);
  const one = request("a / 1", "first");
  const { threadId } = one;
  await assert.rejects(server.send({ ...one, engine: "unknown" }), /engine/);
  await assert.rejects(server.send({ ...one, mode: "auto" }), /mode/);
  await assert.rejects(server.send({ ...one, mode: "steer" }), /steer/i);
  const start = await server.send(one);
  assert.equal(start.delivery, "started");
  const done = await received(one.messageId, "done");
  assert.ok(done.attemptId);
  assert.deepEqual(done, { threadId, messageId: one.messageId, runId: start.runId,
    attemptId: done.attemptId, attemptOrdinal: 1, type: "done", text: "reply first" });
  assert.equal(events.filter(e => e.type === "delta").map(e => e.text).join(""), done.text);
  assert.deepEqual(await server.send(one), start);
  await assert.rejects(server.send({ ...one, text: "changed" }), /messageId/);

  const held = await server.send(request("b", "hold"));
  await received("b", "delta");
  const queued = await server.send(request("c", "follow"));
  assert.equal(queued.delivery, "queued");
  assert.notEqual(queued.runId, held.runId);
  const cancelled = await server.send(request("drop", "unused"));
  assert.equal(cancelled.delivery, "queued");
  await server.stop({ threadId, runId: cancelled.runId });
  assert.equal((await received("drop", "interrupted")).runId, cancelled.runId);
  assert.ok(!events.some(e => e.messageId === "b" && e.type === "interrupted"));
  await assert.rejects(server.stop({ threadId: "other", runId: held.runId }));
  await assert.rejects(server.stop({ threadId, runId: start.runId }));
  await server.stop({ threadId, runId: held.runId });
  assert.equal((await received("b", "interrupted")).runId, held.runId);
  assert.equal((await received("c", "done")).text, "reply follow");
  const active = await server.send(request("d", "hold"));
  await received("d", "delta");
  const steer = await server.send(request("e", "update", "steer"));
  assert.equal(steer.delivery, "steered");
  assert.equal(steer.runId, active.runId);
  const answer = await received("e", "done");
  assert.equal(answer.runId, steer.runId);
  assert.equal(answer.text, "reply update");
  assert.deepEqual(await server.send(request("e", "update", "steer")), steer);
  await assert.rejects(server.send(request("late", "late", "steer")), /steer/i);
  assert.equal(events.filter(e => e.runId === steer.runId && e.type === "done").length, 1);
  assert.equal(events.filter(e => e.messageId === one.messageId && e.type === "done").length, 1);

  await server.close();
  await assert.rejects(server.send(one), /closed/);
  const trace = await readFile(join(root, "fixture.ndjson"), "utf8");
  assert.match(trace, /turn\/steer/);
  assert.match(trace, /turn\/interrupt/);
  assert.equal(trace.match(/turn\/start/g).length, 4);
});

test("T3 reports waiting and provider errors and never targets another thread", { timeout: 60000 }, async t => {
  const { server, received, events } = await fixture(t);
  const ask = request("ask", "question");
  const waiting = await server.send(ask);
  assert.equal((await received("ask", "waiting")).text, "Continue?");
  const other = { ...request("other", "hold"), threadId: "another" };
  const held = await server.send(other);
  await received("other", "delta");
  await assert.rejects(server.stop({ threadId: other.threadId, runId: waiting.runId }));
  await server.stop({ threadId: ask.threadId, runId: waiting.runId });
  await received("ask", "interrupted");
  assert.equal(events.filter(e => e.type === "waiting").length, 1);
  await server.stop({ threadId: other.threadId, runId: held.runId });
  await received("other", "interrupted");
  await server.send(request("fail", "failure"));
  assert.match((await received("fail", "error")).text, /scripted failure/i);
  assert.equal(events.filter(e => e.type === "done").length, 0);
});

test("T3 changes Codex model, switches to local ACP and returns to Codex", { timeout: 60000 }, async t => {
  const { server, received, trace } = await fixture(t);
  await assert.rejects(server.send({ ...request("bad", "no"), model: "unavailable" }), /model/);
  await server.send(request("one", "warm"));
  await received("one", "done");
  await server.send({ ...request("two", "next"), model: "gpt-5.5" });
  await received("two", "done");
  const native = (await trace()).filter(record => record.method === "turn/start");
  assert.deepEqual(native.map(row => row.model), ["gpt-5.4", "gpt-5.5"]);
  assert.equal(native[0].threadId, native[1].threadId);
  const acp = { ...request("three", "acp turn"), engine: "acp", model: "scripted" };
  await server.send(acp);
  assert.equal((await received("three", "done")).text, "ACP reply");
  await server.send(request("four", "return"));
  assert.match((await received("four", "done")).text, /return$/);
  const records = await trace();
  assert.ok(records.some(row => row.method === "session/prompt"));
  assert.ok(records.some(row => row.method === "thread/inject_items"));
});

test("ACP steering keeps the run and answers only the new message after restart", { timeout: 60000 }, async t => {
  const { root, server, received, events, trace } = await fixture(t);
  const acp = { ...request("old", "trial-park"), engine: "acp", model: "scripted" };
  const first = await server.send(acp);
  await received("old", "delta");
  const steer = await server.send({ ...acp, messageId: "new", text: "trial-continue", mode: "steer" });
  assert.equal(steer.runId, first.runId);
  assert.ok(["steered", "restarted"].includes(steer.delivery));
  assert.equal((await received("new", "done")).text, "ACP reply");
  assert.deepEqual(events.filter(e => e.type === "done").map(e => e.messageId), ["new"]);
  await server.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(root, "t3/userdata/statev2.sqlite"), { readOnly: true });
  try {
    const attempts = db.prepare("SELECT payload_json FROM orchestration_v2_projection_run_attempts ORDER BY attempt_ordinal")
      .all().map(row => JSON.parse(row.payload_json));
    assert.deepEqual(attempts.map(a => [a.runId, a.status, a.reason]), [
      [first.runId, "superseded", "initial"], [first.runId, "completed", "steering_restart"],
    ]);
  } finally {
    db.close();
  }
  const records = await trace();
  assert.ok(records.some(row => row.method === "session/cancel"));
  assert.equal(records.filter(row => row.method === "session/prompt").length, 2);
});
