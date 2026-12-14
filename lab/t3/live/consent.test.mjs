import assert from "node:assert/strict";
import test from "node:test";

import { threadProjection } from "../runtime/projection.mjs";
import { createConsent } from "./consent.mjs";

const scope = { threadId: "thread", runId: "run", attemptId: "try-1", requesterId: "phone" };
const allow = { requestId: "ask", behavior: "allow" };
const deny = { ...allow, behavior: "deny" };

function fixture(owner = scope, attemptOrdinal = 1) {
  const { threadId, runId, attemptId } = owner;
  const projection = threadProjection(threadId);
  const rootNodeId = "root-" + attemptOrdinal;
  const providerTurnId = "provider-" + attemptOrdinal;
  const run = { id: runId, threadId, activeAttemptId: attemptId, rootNodeId, status: "waiting" };
  const attempt = { id: attemptId, runId, attemptOrdinal, rootNodeId, providerTurnId, status: "running" };
  const item = {
    threadId, runId, providerTurnId, id: "item", nodeId: "child", ordinal: 1,
    type: "approval_request", requestKind: "command", status: "waiting", requestId: "ask",
    prompt: "Inspect the sample?", reason: "Check the fixture", title: null,
    nativeItemRef: { nativeId: "different" },
  };
  let sequence = 0;
  function read(...items) {
    projection.update([{ kind: "snapshot", snapshotSequence: ++sequence, projection: {
      thread: { id: threadId }, runs: [run], attempts: [attempt], providerTurns: [],
      nodes: [{ id: "child", rootNodeId }], turnItems: items,
    } }]);
    return projection.read(runId);
  }
  return { run, attempt, item, read };
}

function setup(dispatch) {
  const events = [];
  const commands = [];
  const consent = createConsent({
    publish(event, owner) { events.push({ event, owner }); },
    command(payload) {
      commands.push(payload);
      return dispatch?.(payload);
    },
  });
  return { ...consent, events, commands };
}

test("only the requesting device can answer a projected approval, once", async () => {
  const { read, item } = fixture();
  const { observe, respond, events, commands } = setup(() => {
    observe(read({ ...item, status: "completed" }), scope);
    return 4;
  });
  observe(read(item), scope);
  const other = { ...scope, requesterId: "desktop" };
  observe(read(item), other);
  assert.equal(await respond(other, allow), "unavailable");
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].owner, scope);
  const opened = events[0].event;
  assert.equal(opened.type, "request.opened");
  assert.equal(opened.requestType, "permission");
  assert.equal(opened.tool, "command");
  assert.match(opened.summary, /Inspect the sample/);
  assert.equal(opened.requestId, "ask");
  assert.equal(opened.threadId, scope.threadId);
  assert.equal(opened.turnId, scope.runId);
  assert.equal(opened.itemId, item.id);
  assert.equal(commands.length, 0);
  assert.equal(await respond(scope, allow), "allowed-once");
  observe(read(item), scope);
  assert.equal(await respond(scope, allow), "unavailable");
  assert.deepEqual(commands, [{
    type: "runtime-request.respond", commandId: commands[0].commandId,
    threadId: "thread", requestId: "ask", decision: "accept",
  }]);
  assert.ok(commands[0].commandId);
  assert.equal(events.length, 2);
  assert.equal(events[1].event.type, "request.resolved");
  assert.equal(events[1].event.source, "user");
  assert.equal(events[1].event.behavior, "allow");
});

test("identical IDs on separate threads route independently, including a one-time decline", async () => {
  const other = { ...scope, threadId: "second", requesterId: "desktop" };
  const { observe, respond, events, commands } = setup(payload => {
    const owner = payload.threadId === scope.threadId ? scope : other;
    const { read, item } = fixture(owner);
    observe(read({ ...item, status: payload.decision === "accept" ? "completed" : "cancelled" }), owner);
    return 10;
  });
  for (const owner of [scope, other]) {
    const { read, item } = fixture(owner);
    observe(read(item), owner);
  }
  for (const field of Object.keys(scope)) {
    assert.equal(await respond({ ...scope, [field]: "foreign" }, allow), "unavailable");
    assert.equal(await respond({ ...scope, [field]: "" }, allow), "unavailable");
  }
  assert.equal(await respond(scope, { ...allow, requestId: "other" }), "unavailable");
  assert.equal(await respond(other, deny), "rejected");
  assert.equal(await respond(other, allow), "unavailable");
  assert.equal(await respond(scope, allow), "allowed-once");
  assert.deepEqual(commands.map(c => [c.threadId, c.requestId, c.decision]),
    [["second", "ask", "decline"], ["thread", "ask", "accept"]]);
  assert.notEqual(commands[0].commandId, commands[1].commandId);
  assert.deepEqual(events.slice(2).map(({ event, owner }) => [owner.requesterId, event.behavior, event.source]),
    [["desktop", "deny", "user"], ["phone", "allow", "user"]]);
});

test("foreign roots, questions, duplicate IDs and non-waiting items cannot open permissions", () => {
  const { read, item } = fixture();
  const { observe, events } = setup();
  const snapshot = read(item);
  const row = snapshot.items[0];
  const changes = [
    { type: "user_input_request" }, { requestKind: "unknown" }, { rootNodeId: "old" },
    { threadId: "other" }, { runId: "old" }, { providerTurnId: "other" }, { requestId: "" },
    { status: "pending" }, { status: "completed" }, { status: "failed" }, { status: "cancelled" },
  ];
  const items = changes.map((change, i) => ({ ...row, id: "row-" + i, requestId: "ask-" + i, ...change }));
  observe({ ...snapshot, items: [...items, row, { ...row, id: "collision" }] }, scope);
  assert.deepEqual(events, []);
});

test("a removed, replaced or externally settled prompt cannot be answered or replayed", async () => {
  const { read, item } = fixture();
  for (const change of [null, { id: "other" }, { prompt: "Changed" }, { status: "completed" },
    { status: "interrupted" }, { status: "cancelled" }, { options: [{ decision: "acceptAlways" }] }]) {
    const { observe, respond, events, commands } = setup();
    observe(read(item), scope);
    observe(change ? read({ ...item, ...change }) : read(), scope);
    observe(read(item), scope);
    assert.equal(await respond(scope, allow), "unavailable");
    assert.equal(commands.length, 0);
    assert.equal(events.length, 2);
    assert.equal(events[1].event.source, "unavailable");
    assert.equal(events[1].event.behavior, "deny");
  }
});

test("Stop closes outstanding asks and makes late snapshots inert even before the first prompt", async () => {
  for (const phase of ["before", "waiting", "sending"]) {
    const { read, item } = fixture();
    const receipt = Promise.withResolvers();
    const { observe, respond, finish, commands, events } = setup(() => receipt.promise);
    if (phase !== "before") observe(read(item), scope);
    const sending = phase === "sending" && respond(scope, allow);
    finish(scope);
    finish(scope);
    observe(read(item), scope);
    assert.equal(events.length, phase === "before" ? 0 : 2);
    if (sending) assert.equal(await sending, "unavailable");
    receipt.resolve(7);
    assert.equal(await respond(scope, allow), "unavailable");
    assert.equal(commands.length, sending ? 1 : 0);
    assert.ok(events.every(({ event }) => event.behavior !== "allow"));
  }
});

test("terminal runs and attempts invalidate a waiting request even if the item lags", async () => {
  for (const status of ["cancelled", "completed", "failed", "interrupted", "rolled_back", "superseded"]) {
    const { read, item, run, attempt } = fixture();
    const { observe, respond, events, commands } = setup();
    observe(read(item), scope);
    if (status === "superseded") attempt.status = status;
    else run.status = status;
    observe(read(item), scope);
    assert.equal(await respond(scope, deny), "unavailable");
    assert.equal(commands.length, 0);
    assert.equal(events[1].event.source, "unavailable");
  }
});

test("a pending replacement invalidates the prior attempt and late snapshots cannot take it back", async () => {
  const { observe, respond, finish, events, commands } = setup();
  const old = fixture();
  const next = { ...scope, attemptId: "try-2" };
  const { read, item, attempt } = fixture(next, 2);
  observe(old.read(old.item), scope);
  attempt.status = "pending";
  observe(read(), next);
  assert.equal(await respond(scope, allow), "unavailable");
  assert.equal(commands.length, 0);
  attempt.status = "running";
  observe(read({ ...item, requestId: "next" }), next);
  observe(old.read({ ...old.item, requestId: "late" }), scope);
  finish(scope);
  assert.deepEqual(events.map(({ event }) => event.requestId), ["ask", "ask", "next"]);
  assert.equal(await respond(next, allow), "unavailable");
  assert.equal(await respond(scope, { ...allow, requestId: "next" }), "unavailable");
  finish(next);
  assert.equal(events.length, 4);
});

test("a mode change neither answers nor broadens a waiting or in-flight prompt", async () => {
  const { read, item, attempt } = fixture();
  attempt.startedModes = { runtimeMode: "approval-required", interactionMode: "default" };
  const receipt = Promise.withResolvers();
  const { observe, respond, events, commands, finish } = setup(() => receipt.promise);
  observe(read(item), { ...scope, approval: "ask" });
  const changed = { ...scope, approval: "auto" };
  observe(read(item), changed);
  finish({ ...scope, requesterId: "foreign" });
  for (const invalid of [{ ...allow, always: true }, { ...allow, source: "auto" },
    { ...allow, behavior: "acceptForSession" }, { ...allow, behavior: "answer" },
    { ...allow, behavior: "acceptAlways" }, { ...allow, decision: "acceptAlways" }]) {
    assert.equal(await respond(scope, invalid), "unavailable");
  }
  assert.equal(commands.length, 0);
  const result = respond(scope, deny);
  observe(read(item), changed);
  assert.equal(await respond(changed, allow), "unavailable");
  observe(read({ ...item, status: "cancelled" }), changed);
  assert.equal(events.length, 1);
  receipt.resolve(8);
  assert.equal(await result, "rejected");
  assert.equal(commands.length, 1);
  assert.equal(commands[0].decision, "decline");
  assert.equal(events[1].event.behavior, "deny");
});

test("wider provider options never substitute for a missing one-time grant", async () => {
  const { read, item } = fixture();
  item.options = [{ decision: "acceptForSession", label: "Session" }, { decision: "decline", label: "No" }];
  const { observe, respond, commands } = setup(() => {
    observe(read({ ...item, status: "cancelled" }), scope);
    return 5;
  });
  observe(read(item), scope);
  assert.equal(await respond(scope, allow), "unavailable");
  assert.equal(await respond(scope, deny), "rejected");
  assert.deepEqual(commands.map(c => c.decision), ["decline"]);
});

test("a lost, refused or unconfirmed response fails closed without a retry", async () => {
  for (const outcome of ["refused", "missing", "cancelled", "receipt-only"]) {
    const { read, item } = fixture();
    const { observe, respond, commands, events } = setup(() => {
      if (outcome === "refused") throw new Error("stale request");
      if (outcome !== "receipt-only") {
        observe(read({ ...item, status: outcome === "cancelled" ? "cancelled" : "completed" }), scope);
      }
      return outcome === "missing" ? undefined : 2;
    });
    observe(read(item), scope);
    assert.equal(await respond(scope, allow), "unavailable");
    assert.equal(await respond(scope, allow), "unavailable");
    assert.equal(commands.length, 1);
    assert.equal(events.length, 2);
    assert.equal(events[1].event.source, "unavailable");
    assert.equal(events[1].event.behavior, "deny");
  }
});

test("two prompts in one run settle independently through sequenced projection updates", async () => {
  const { run, attempt, item } = fixture();
  const second = { ...item, requestId: "other", id: "item-2", requestKind: "file-change", ordinal: 2 };
  const projection = threadProjection(scope.threadId);
  const { observe, respond, commands, events } = setup(async payload => {
    const row = payload.requestId === item.requestId ? item : second;
    const sequence = commands.length + 1;
    const status = payload.decision === "accept" ? "completed" : "cancelled";
    projection.update([{ kind: "event", sequence, event: {
      type: "turn-item.updated", threadId: scope.threadId, payload: { ...row, status },
    } }]);
    await projection.through(sequence);
    observe(projection.read(scope.runId), scope);
    return sequence;
  });
  attempt.providerTurnId = null;
  projection.update([{ kind: "snapshot", snapshotSequence: 1, projection: {
    thread: { id: scope.threadId }, runs: [run], attempts: [attempt], providerTurns: [],
    nodes: [{ id: "child", rootNodeId: run.rootNodeId }], turnItems: [item, second],
  } }]);
  observe(projection.read(scope.runId), scope);
  assert.equal(await respond(scope, { ...deny, requestId: second.requestId }), "rejected");
  assert.equal(await respond(scope, allow), "allowed-once");
  assert.deepEqual(events.map(({ event }) => [event.requestId, event.behavior]),
    [["ask", undefined], ["other", undefined], ["other", "deny"], ["ask", "allow"]]);
});

test("a runtime request ID shared by different runs in one thread is ambiguous", async () => {
  const { observe, respond, commands } = setup();
  const other = { ...scope, runId: "other-run", attemptId: "other-attempt" };
  for (const owner of [scope, other]) {
    const { read, item } = fixture(owner);
    observe(read(item), owner);
  }
  assert.equal(await respond(scope, allow), "unavailable");
  assert.equal(await respond(other, allow), "unavailable");
  assert.equal(commands.length, 0);
});

test("a new active ID retires stale prompts before its attempt row arrives", async () => {
  const { observe, respond, commands, events } = setup();
  const old = fixture();
  observe(old.read(old.item), scope);
  const next = { ...scope, attemptId: "try-2" };
  const { run, read, item } = fixture(next, 2);
  observe({ run, items: [] }, next);
  assert.equal(await respond(scope, allow), "unavailable");
  assert.deepEqual(commands, []);
  observe(read({ ...item, requestId: "next" }), next);
  assert.deepEqual(events.map(({ event }) => event.requestId), ["ask", "ask", "next"]);
});

function asked(options) {
  const { read, item } = fixture();
  const question = { ...item, type: "user_input_request", requestKind: undefined, prompt: undefined, reason: undefined,
    questions: [{ id: "choice", header: "Confirm", question: "Continue?", options }, { id: "second", header: "Pick" }] };
  return { read, item, question };
}
const reply = { requestId: "ask", behavior: "answer", message: "Yes" };

test("a waiting question opens as Wink's question and takes one answer for every id", async () => {
  const { read, question } = asked(["A", "B", "C", "D", "E", "F"].map(label => ({ label, description: label + "." })));
  const { observe, respond, events, commands } = setup(() => {
    observe(read({ ...question, status: "completed" }), scope);
    return 4;
  });
  observe(read(question), scope);
  const opened = events[0].event;
  assert.deepEqual([opened.type, opened.requestType, opened.tool, opened.summary, opened.choices],
    ["request.opened", "question", undefined, "Continue? · Pick", ["A", "B", "C", "D", "E"]]);
  assert.equal(await respond(scope, reply), "answered");
  assert.deepEqual(commands, [{ type: "runtime-request.respond", commandId: commands[0].commandId,
    threadId: "thread", requestId: "ask", answers: { choice: "Yes", second: "Yes" } }]);
  assert.deepEqual([events[1].event.type, events[1].event.behavior, events[1].event.source],
    ["request.resolved", "answer", "user"]);
  observe(read(question), scope);
  assert.equal(await respond(scope, reply), "unavailable");
  assert.equal(commands.length, 1);
});

test("dismissing a question answers it with the dismissal text", async () => {
  const { read, question } = asked();
  const { observe, respond, events, commands } = setup(() => {
    observe(read({ ...question, status: "completed" }), scope);
    return 4;
  });
  observe(read(question), scope);
  assert.equal(events[0].event.choices.length, 0);
  assert.equal(await respond(scope, { ...reply, behavior: "deny", message: "Dismissed by user." }), "rejected");
  assert.deepEqual(commands[0].answers, { choice: "Dismissed by user.", second: "Dismissed by user." });
  assert.deepEqual([events[1].event.behavior, events[1].event.source], ["deny", "user"]);
});

test("a question takes only one written answer, and an approval never takes one", async () => {
  const { read, item, question } = asked();
  const { observe, respond, commands } = setup();
  observe(read(question, { ...item, id: "approval", requestId: "approval" }), scope);
  for (const bad of [{ requestId: "ask", behavior: "allow" }, { requestId: "ask", behavior: "answer" },
    { ...reply, message: "  " }, { ...reply, message: 1 }, { ...reply, extra: true }, { ...reply, requestId: "other" },
    { requestId: "approval", behavior: "answer", message: "Yes" }, { requestId: "approval", behavior: "allow", message: "Yes" }]) {
    assert.equal(await respond(scope, bad), "unavailable", JSON.stringify(bad));
  }
  assert.equal(await respond({ ...scope, requesterId: "desktop" }, reply), "unavailable");
  observe(read({ ...question, status: "completed" }, { ...item, id: "approval", requestId: "approval" }), scope);
  assert.equal(await respond(scope, reply), "unavailable");
  assert.equal(commands.length, 0);
});

test("questions Wink cannot show never open", () => {
  const { read, question } = asked();
  for (const questions of [undefined, [], [{ header: "No id" }], [{ id: "blank" }], [{ id: "bad", question: "Pick", options: [{}] }]]) {
    const { observe, events } = setup();
    observe(read({ ...question, questions }), scope);
    assert.deepEqual(events, [], JSON.stringify(questions));
  }
});
