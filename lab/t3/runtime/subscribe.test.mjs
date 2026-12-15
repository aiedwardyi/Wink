import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { createResume, resumeThread } from "../live/resume.mjs";
import { subscribe } from "./subscribe.mjs";

async function connect(t) {
  const sent = [];
  const errors = [];
  let socket;
  const request = Promise.withResolvers();
  class Socket {
    constructor() {
      socket = this;
      queueMicrotask(() => this.onopen());
    }
    send(value) {
      const packet = JSON.parse(value);
      sent.push(packet);
      if (packet._tag === "Request") request.resolve(packet);
    }
    close() { this.onclose(); }
    chunk(...values) {
      this.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values }) });
    }
  }
  const { fetch, WebSocket } = globalThis;
  globalThis.fetch = async () => Response.json({ ticket: "synthetic" });
  globalThis.WebSocket = Socket;
  try {
    const streams = await subscribe({ origin: "http://127.0.0.1:5090", readToken: "fixture" },
      error => errors.push(error));
    t.after(() => streams.close());
    return { streams, socket, sent, errors, requested: request.promise };
  } finally {
    Object.assign(globalThis, { fetch, WebSocket });
  }
}

const marker = { kind: "synchronized" };

test("a warm reconnect requests replay and accepts the idle completion marker without a snapshot", async t => {
  const trial = fixture(t);
  const first = await start(t, trial);
  first.socket.chunk(snapshot(), marker);
  const { projection } = await first.ready;
  first.streams.close();
  const { ready, socket, sent } = await start(t, trial, 7);
  socket.chunk(marker);
  assert.equal((await ready).projection, projection);
  assert.deepEqual(sent[1], { _tag: "Ack", requestId: "1" });
});

const binding = { threadId: "wink", projectId: "project", t3ThreadId: "native" };
const createdAt = new Date(0).toISOString();
const run = { threadId: "native", id: "run", userMessageId: "message", status: "running",
  activeAttemptId: "attempt", rootNodeId: "node" };
const attempt = { id: "attempt", runId: "run", rootNodeId: "node", status: "running", attemptOrdinal: 1 };

function item(text) {
  return { id: "answer", type: "assistant_message", threadId: "native", runId: "run", ordinal: 1,
    nodeId: "node", messageId: "reply", text };
}

function snapshot(snapshotSequence = 7, text = "A") {
  return { kind: "snapshot", snapshotSequence, projection: {
    thread: { id: "native", projectId: "project", createdAt, archivedAt: null, deletedAt: null },
    runs: [run], attempts: [attempt], turnItems: [item(text)], nodes: [], providerTurns: [],
  } };
}

function event(sequence, text) {
  return { kind: "event", sequence, event: { threadId: "native", type: "turn-item.updated", payload: item(text) } };
}

function fixture(t) {
  mkdirSync(resolve(".omb-scratch"), { recursive: true });
  const root = mkdtempSync(resolve(".omb-scratch/T3-RESUME-1214.stream-"));
  let registry = createResume({ root });
  registry.bind(binding);
  t.after(() => {
    registry.close();
    rmSync(root, { recursive: true });
  });
  const changes = [];
  function resume(streams, timestamp = createdAt) {
    return resumeThread({
      ...binding, registry, streams,
      async validate(mapping) {
        assert.deepEqual(mapping, binding);
        return { threadId: "native", projectId: "project", createdAt: timestamp, latestRunId: "run" };
      },
      onChange({ projection }) { changes.push(projection.read("run").items[0].text); },
    });
  }
  function restart() {
    registry.close();
    registry = createResume({ root });
  }
  return { changes, resume, restart };
}

async function start(t, trial, afterSequence) {
  const client = await connect(t);
  const ready = trial.resume(client.streams);
  const request = await Promise.race([client.requested, ready]);
  const payload = { threadId: "native", requestCompletionMarker: true };
  if (afterSequence !== undefined) payload.afterSequence = afterSequence;
  assert.equal(request.tag, "orchestration.subscribeThread");
  assert.deepEqual(request.payload, payload);
  return { ...client, ready };
}

test("browser reload reuses the watch, disconnect replays only unseen events on the same run", async t => {
  const trial = fixture(t);
  const first = await start(t, trial);
  first.socket.chunk(snapshot());
  assert.deepEqual(trial.changes, []);
  first.socket.chunk(marker);
  const { projection } = await first.ready;
  first.socket.chunk(event(10, "AB"));
  assert.equal(projection.read("run").items[0].text, "AB");
  await assert.rejects(trial.resume(first.streams), /already watched/);
  assert.equal(first.sent.filter(packet => packet._tag === "Request").length, 1);
  first.socket.close();
  assert.match(first.errors[0].message, /disconnected/);
  first.socket.chunk(event(30, "late"));

  const next = await start(t, trial, 10);
  next.socket.chunk(event(10, "duplicate"), event(14, "ABC"));
  assert.equal(projection.read("run").items[0].text, "AB");
  next.socket.chunk(marker);
  assert.equal((await next.ready).projection, projection);
  next.socket.chunk(event(13, "late"));
  next.socket.chunk(event(15, "ABCD"));
  assert.deepEqual(trial.changes, ["A", "AB", "ABC", "ABCD"]);
  assert.ok(next.sent.every(packet => packet._tag === "Ack" || packet.tag === "orchestration.subscribeThread"));
});

test("a restarted bridge requires a full snapshot and rejects rollback or recreation of the T3 thread", async t => {
  const trial = fixture(t);
  const first = await start(t, trial);
  first.socket.chunk(snapshot(), marker);
  const original = await first.ready;
  first.socket.chunk(event(18, "AB"));
  first.streams.close();
  trial.restart();
  const recreated = snapshot(25);
  recreated.projection.thread.createdAt = new Date(1).toISOString();
  for (const frames of [[marker], [snapshot(17), marker], [recreated, marker]]) {
    const client = await start(t, trial);
    client.socket.chunk(...frames);
    await assert.rejects(client.ready, /history/);
  }
  const next = await start(t, trial);
  next.socket.chunk(snapshot(21, "ABC"), marker);
  const restored = await next.ready;
  assert.notEqual(restored.projection, original.projection);
  assert.equal(restored.t3ThreadId, original.t3ThreadId);
  assert.equal(restored.projection.read("run").run.id, "run");
  assert.deepEqual(trial.changes, ["A", "AB", "ABC"]);
});

test("a replacement T3 process must expose the same creation time even when its IDs match", async t => {
  const trial = fixture(t);
  const first = await start(t, trial);
  first.socket.chunk(snapshot(), marker);
  await first.ready;
  first.streams.close();
  trial.restart();
  const replacement = await connect(t);
  await assert.rejects(trial.resume(replacement.streams, new Date(1).toISOString()), /mismatch/);
  assert.deepEqual(replacement.sent, []);
  assert.deepEqual(trial.changes, ["A"]);
});

test("a pruned replay falls back to a snapshot, a cut replay never publishes partial data", async t => {
  const trial = fixture(t);
  const first = await start(t, trial);
  first.socket.chunk(snapshot(), marker);
  await first.ready;
  first.streams.close();
  const fallback = await start(t, trial, 7);
  fallback.socket.chunk(snapshot(20, "AB"), marker);
  const { projection } = await fallback.ready;
  fallback.streams.close();
  const partial = await start(t, trial, 20);
  partial.socket.chunk(event(23, "unconfirmed"));
  partial.socket.close();
  await assert.rejects(partial.ready, /disconnected/);
  assert.equal(projection.read("run").items[0].text, "AB");
  const fresh = await start(t, trial);
  fresh.socket.chunk(snapshot(21, "ABC"), marker);
  await fresh.ready;
  assert.deepEqual(trial.changes, ["A", "AB", "ABC"]);
});

test("partial or foreign history fails before publication, including late live updates", async t => {
  const trial = fixture(t);
  for (const change of [
    frame => { frame.hasMoreHistory = true; },
    frame => { frame.snapshotSequence = -1; },
    frame => { frame.projection.thread.id = "other"; },
    frame => { frame.projection.thread.projectId = "other"; },
    frame => { frame.projection.thread.deletedAt = createdAt; },
    frame => { frame.projection.attempts = []; },
    frame => { frame.projection.runs = []; },
    frame => { frame.projection.turnItems[0].textOmitted = true; },
    frame => { frame.projection.runs.push(run); },
    frame => { frame.projection.turnItems[0].threadId = "other"; },
    frame => { delete frame.projection.nodes; },
  ]) {
    const client = await start(t, trial);
    const frame = snapshot();
    change(frame);
    client.socket.chunk(frame, marker);
    await assert.rejects(client.ready, /history/);
  }
  const client = await start(t, trial);
  client.socket.chunk(snapshot(), marker);
  const { projection } = await client.ready;
  const foreign = event(10, "wrong");
  foreign.event.threadId = "other";
  client.socket.chunk(event(9, "partial"), foreign);
  assert.match(client.errors[0].message, /history/);
  assert.equal(projection.read("run").items[0].text, "A");
  assert.deepEqual(trial.changes, ["A"]);
});

test("the scripted watch still requests a snapshot with no recovery options", async t => {
  const { socket, streams, sent, errors } = await connect(t);
  const ready = streams.watch("native", () => {});
  assert.deepEqual(sent[0].payload, { threadId: "native" });
  socket.chunk(snapshot());
  const projection = await ready;
  socket.chunk(event(8, "AB"));
  assert.equal(projection.read("run").items[0].text, "AB");
  socket.close();
  assert.equal(errors.length, 1);
});
