import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

import { connectActivities } from "../live/connect-activities.mjs";
import { contextMessage, createContext } from "../live/context.mjs";
import { activeSnapshot, scopeFor } from "../live/route.mjs";
import { startServer } from "./host.mjs";
import { observe } from "./projection.mjs";
import { scratch } from "./release.mjs";
import { session } from "./session.mjs";
import { subscribe } from "./subscribe.mjs";

const prompt = "Check approval.";
const hash = text => createHash("sha256").update(text).digest("hex");
const prepare = createContext({
  loadBot: ({ botId, ownerId }) => ({ id: botId, ownerId, name: "Sample", title: "Guide", description: "Be brief." }),
  loadMembership: scope => ({ ...scope, allowed: true, groupName: "Trial" }),
  loadMemory: scope => [{ ...scope, text: 'Quoted "note"\n' + prompt }, { ...scope, text: "Second note" }],
});

async function contextual(text, groupId) {
  return contextMessage(await prepare({ threadId: "trial", botId: "bot", actorId: "owner", ownerId: "owner", groupId, text }));
}

async function inputs(root) {
  const trace = await readFile(join(root, "fixture.ndjson"), "utf8");
  assert.doesNotMatch(trace, /Sample|Quoted|Second note|Check approval|Now reply/);
  return trace.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.inputHash)
    .map(({ method, contextual, inputHash, requestHash }) => [method, contextual, inputHash, requestHash]);
}

test("the provider strips one valid context and scopes steer approvals", { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(scratch, "fixture-protocol-"));
  const file = join(import.meta.dirname, "codex.mjs");
  const child = spawn(process.execPath, ["--permission", "--allow-fs-read=" + file,
    "--allow-fs-write=" + join(root, "fixture.ndjson"), file], {
    cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
    env: { SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, CODEX_HOME: root, TMP: root, TEMP: root },
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    assert.equal((await closed)[0], 0);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = packet => child.stdin.write(JSON.stringify(packet) + "\n");
  async function next(method) {
    const packet = JSON.parse((await lines.next()).value);
    assert.equal(packet.method, method);
    return packet;
  }
  const threadId = "trial";
  const expected = [];
  async function start(raw, text = raw) {
    expected.push(["turn/start", text !== raw, hash(raw), hash(text)]);
    send({ id: 1, method: "turn/start", params: { threadId, input: [{ type: "text", text: raw }] } });
    const { turn } = (await next()).result;
    assert.equal((await next("turn/started")).params.turn.id, turn.id);
    return turn.id;
  }
  const wrapped = await contextual(prompt);
  const marker = contextMessage({ instructions: "", text: prompt });
  const plain = contextMessage({ instructions: "You are Sample, a personal bot in Wink.", text: wrapped });
  for (const raw of [marker, "User text" + marker, "Before " + wrapped, plain, wrapped.replace("a personal bot", "a friend"),
    wrapped.replace('"Second note"', "unquoted"), wrapped.replace("Wink memory", "Wink room memory"),
    wrapped.replace("Sample,", "Sample ,")]) {
    const text = raw === plain ? wrapped : raw;
    await start(raw, text);
    await next("item/started");
    assert.equal((await next("item/agentMessage/delta")).params.delta, "reply ");
    assert.equal((await next("item/agentMessage/delta")).params.delta, text);
    await next("item/completed");
    await next("turn/completed");
  }

  const turnId = await start(await contextual("hold"), "hold");
  await next("item/started");
  await next("item/agentMessage/delta");
  const steer = await contextual(prompt, "room");
  expected.push(["turn/steer", true, hash(steer), hash(prompt)]);
  send({ id: 2, method: "turn/steer", params: { threadId, expectedTurnId: turnId,
    clientUserMessageId: "steer", input: [{ type: "text", text: steer }] } });
  await next("item/completed");
  assert.equal((await next()).result.turnId, turnId);
  const { item } = (await next("item/started")).params;
  assert.equal(item.type, "commandExecution");
  assert.equal(item.status, "inProgress");
  const ask = await next("item/commandExecution/requestApproval");
  assert.equal(ask.params.threadId, threadId);
  assert.equal(ask.params.turnId, turnId);
  assert.equal(ask.params.itemId, item.id);
  assert.equal(ask.params.command, item.command);
  assert.ok(Number.isSafeInteger(ask.params.startedAtMs));
  send({ id: "unknown", result: { decision: "accept" } });
  send({ id: ask.id, error: { code: -1, message: "Unavailable" } });
  send({ id: ask.id, result: { decision: "accept" } });
  const done = (await next("item/completed")).params.item;
  assert.equal(done.id, item.id);
  assert.equal(done.status, "declined");
  assert.equal((await next("item/started")).params.item.phase, "final_answer");
  assert.equal((await next("item/agentMessage/delta")).params.delta, "Declined.");
  await next("item/completed");
  assert.equal((await next("turn/completed")).params.turn.id, turnId);
  const stopped = await start(prompt);
  await next("item/started");
  const pending = await next("item/commandExecution/requestApproval");
  send({ id: 3, method: "turn/interrupt", params: { threadId, turnId: stopped } });
  assert.equal((await next()).id, 3);
  assert.equal((await next("turn/completed")).params.turn.status, "interrupted");
  send({ id: pending.id, result: { decision: "accept" } });
  send({ id: 4, method: "skills/list" });
  assert.equal((await next()).id, 4);
  assert.deepEqual(await inputs(root), expected);
});

async function respond(socket, payload, projection, scope) {
  const signal = AbortSignal.timeout(15000);
  try {
    socket.binaryType = "arraybuffer";
    await once(socket, "open", { signal });
    const { run, attempt, items } = projection.read(scope.runId);
    assert.equal(payload.type, "runtime-request.respond");
    assert.equal(payload.threadId, scope.t3ThreadId);
    assert.equal(run.threadId, payload.threadId);
    assert.equal(run.activeAttemptId, scope.attemptId);
    assert.equal(attempt.id, scope.attemptId);
    assert.equal(attempt.status, "running");
    assert.equal(attempt.startedModes.runtimeMode, "approval-required");
    const pending = items.filter(item => item.type === "approval_request" && item.status === "waiting");
    assert.equal(pending.length, 1);
    const [ask] = pending;
    assert.equal(ask.requestId, payload.requestId);
    assert.ok(ask.nativeItemRef?.nativeId);
    assert.equal(ask.nativeItemRef.driver, "codex");
    assert.equal(ask.rootNodeId, attempt.rootNodeId);
    assert.ok(ask.providerTurnId);
    const command = items.find(item => item.type === "command_execution" && item.status === "running");
    assert.equal(command.providerTurnId, ask.providerTurnId);
    assert.equal(command.rootNodeId, ask.rootNodeId);
    assert.deepEqual(command.nativeItemRef, ask.nativeItemRef);
    const id = payload.commandId;
    const response = once(socket, "message", { signal });
    socket.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", payload, headers: [] }));
    const [{ data }] = await response;
    const frame = JSON.parse(Buffer.from(data).toString());
    assert.equal(frame.requestId, id);
    assert.equal(frame._tag, "Exit");
    assert.equal(frame.exit._tag, "Success");
    const { sequence } = frame.exit.value;
    assert.ok(Number.isSafeInteger(sequence));
    await projection.through(sequence);
    return sequence;
  } finally {
    socket.close();
  }
}

test("guarded T3 projects a scoped command, one decision and one final answer", { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(scratch, "fixture-approval-"));
  const server = await startServer(root);
  let tools, streams, current;
  t.after(async () => {
    streams?.close();
    try { await tools?.close(); } finally { await server.close(); }
  });
  tools = await session(server);
  const { projects } = await tools.call("t3_project_list", {});
  const projectId = projects.find(project => project.workspaceRoot === server.cwd).id;
  const { threadId } = await tools.call("t3_thread_launch", {
    projectId, clientRequestId: randomUUID(), title: "Trial", generateTitle: false,
    runtimeMode: "approval-required", workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  });
  const thread = { scope: { threadId: "trial", projectId, t3ThreadId: threadId } };
  const requests = [];
  const activity = [];
  const activities = connectActivities({
    command: (payload, scope) => server.control(socket => respond(socket, payload, thread.projection, scope)),
  });

  function publish({ event }, page) {
    if (page === undefined) return activity.push(event);
    requests.push(event);
    if (event.type === "request.opened") current.opened.resolve({ event, page });
  }

  function update() {
    if (!current) return;
    const { state, opened, finished, replies } = current;
    const snapshot = thread.projection.read(state.runId);
    if (!snapshot) return;
    replies.push(...observe(state, snapshot));
    const active = activeSnapshot(state, snapshot);
    if (active) activities.observe(active, { ...scopeFor(thread, state), botId: "bot", turnId: state.runId,
      provider: "t3", providerInstanceId: "codex", requesterId: state.requesterId }, publish);
    if (state.finished) {
      opened.reject(new Error("Turn ended without approval"));
      finished.resolve(snapshot);
    }
  }

  streams = await subscribe(server, error => {
    current?.opened.reject(error);
    current?.finished.reject(error);
  });
  thread.projection = await streams.watch(threadId, update);
  const wrapped = await contextual(prompt);
  for (const [behavior, message, answer] of [["deny", wrapped, "Declined."], ["allow", prompt, "Approved."]]) {
    const { runId, messageId, delivery } = await tools.call("t3_thread_send", {
      threadId, message, mode: "queue", clientRequestId: randomUUID(),
    });
    const state = { runId, threadId, messageId, delivery, winkId: behavior, requesterId: "desk", instanceId: "codex" };
    current = { state, opened: Promise.withResolvers(), finished: Promise.withResolvers(), replies: [] };
    update();
    const { event, page } = await current.opened.promise;
    assert.equal(event.tool, "command");
    assert.equal(event.turnId, runId);
    assert.equal(event.threadId, "trial");
    assert.equal(page, "desk");
    assert.deepEqual(current.replies.map(row => row.type), ["waiting"]);
    const decision = { requestId: event.requestId, behavior };
    assert.equal(await activities.respond("phone", decision), "unavailable");
    assert.equal(await activities.respond(page, decision), behavior === "allow" ? "allowed-once" : "rejected");
    const { run, attempt, items } = await current.finished.promise;
    assert.equal(run.status, "completed");
    assert.equal(attempt.id, state.attemptId);
    assert.equal(await activities.respond(page, decision), "unavailable");
    const approvals = items.filter(row => row.type === "approval_request");
    assert.deepEqual(approvals.map(row => row.requestId), [event.requestId]);
    assert.equal(approvals[0].status, behavior === "deny" ? "cancelled" : "completed");
    const commands = items.filter(row => row.type === "command_execution");
    assert.equal(commands.length, 1);
    assert.equal(commands[0].providerTurnId, approvals[0].providerTurnId);
    assert.equal(commands[0].status, approvals[0].status);
    assert.equal(commands[0].toolNonExecutionKind, behavior === "deny" ? "declined" : undefined);
    const messages = items.filter(row => row.type === "assistant_message");
    assert.deepEqual(messages.map(row => [row.phase, row.text, row.providerTurnId]),
      [["final_answer", answer, commands[0].providerTurnId]]);
    const progress = activity.filter(row => row.turnId === runId);
    assert.deepEqual(progress.map(row => row.type), ["item.started", "item.completed"]);
    assert.equal(progress[0].itemId, progress[1].itemId);
    assert.equal(progress[0].threadId, "trial");
    assert.equal(progress[0].itemType, "tool");
    assert.equal(progress[1].ok, behavior === "allow");
    assert.deepEqual(current.replies.filter(row => row.type === "done").map(row => row.text), [answer]);
    assert.equal(current.replies.filter(row => row.type === "delta").map(row => row.text).join(""), answer);
    activities.finish(runId);
    current = undefined;
  }
  assert.deepEqual(requests.map(event => [event.type, event.behavior]), [
    ["request.opened", undefined], ["request.resolved", "deny"],
    ["request.opened", undefined], ["request.resolved", "allow"],
  ]);
  assert.deepEqual(await inputs(root), [
    ["turn/start", true, hash(wrapped), hash(prompt)],
    ["turn/start", false, hash(prompt), hash(prompt)],
  ]);
});
