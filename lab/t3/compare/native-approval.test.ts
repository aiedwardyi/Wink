import assert from "node:assert/strict";
import test from "node:test";
import { createNativeApproval } from "./native-approval.ts";
import { shellScope } from "./shell-scope.ts";

const threadId = "trial";
const provider = { providerInstanceId: "fixture", providerThreadId: "provider" };
const run = { ...provider, id: "run", threadId, activeAttemptId: "attempt", rootNodeId: "root", status: "waiting" };
const attempt = { ...provider, id: "attempt", runId: run.id, rootNodeId: "root", attemptOrdinal: 1,
  providerTurnId: "turn", status: "running", startedModes: { runtimeMode: "approval-required", interactionMode: "default" } };
const turn = { id: "turn", providerThreadId: "provider", nodeId: "root", runAttemptId: "attempt", status: "running" };
const thread = { id: threadId, runtimeMode: "approval-required", archivedAt: null, deletedAt: null };
const commandId = "8e88e718-5433-4e8e-b4db-7b32efcddc60";

function prompt(id = "ask", owner = attempt, kind = "command") {
  const common = { threadId, runId: owner.runId, providerThreadId: owner.providerThreadId,
    providerTurnId: owner.providerTurnId, status: "waiting", completedAt: null };
  const node = { ...common, id: "node-" + id, kind: "approval_request", rootNodeId: owner.rootNodeId, runtimeRequestId: id };
  const request = { id, nodeId: node.id, providerTurnId: owner.providerTurnId, kind, status: "pending",
    responseCapability: { type: "live", providerSessionId: "session" }, resolvedAt: null };
  const item = { ...common, id: "item-" + id, nodeId: node.id, type: "approval_request",
    requestId: id, requestKind: kind, prompt: "Inspect fixture?" };
  return { request, node, item };
}

const { request, node, item } = prompt();

test("the pinned server links a pending approval through the unique running provider turn", () => {
  const row = { ...attempt, providerTurnId: null };
  assert.equal(observed(snapshot({ attempts: [row] })).permits(answer()), true);
  for (const turns of [[], [{...turn, runAttemptId: "other"}], [turn, {...turn, id:"duplicate"}],
    [{...turn,nodeId:"other"}], [{...turn,status:"completed"}], [{...turn,providerThreadId:"other"}]]) {
    assert.equal(observed(snapshot({attempts:[row],providerTurns:turns})).permits(answer()), false);
  }
  assert.equal(observed(snapshot({attempts:[{...attempt,providerTurnId:"conflict"}]})).permits(answer()), false);
});
const projection = { thread, runs: [run], attempts: [attempt], providerTurns: [turn], nodes: [node],
  runtimeRequests: [request], turnItems: [item], visibleTurnItems: [] };
const snapshot = (patch = {}, snapshotSequence = 1) =>
  ({ kind: "snapshot", snapshotSequence, projection: { ...projection, ...patch } });
const event = (sequence: number, type: string, payload: object) =>
  ({ kind: "event", sequence, event: { threadId, id: "event-" + sequence, type, payload } });
const chunk = (...values: object[]) => JSON.stringify({ _tag: "Chunk", requestId: "1", values });
const answer = (fields = {}, envelope = {}) => JSON.stringify({ _tag: "Request", id: "2", headers: [],
  tag: "orchestration.dispatchCommand", payload: { type: "runtime-request.respond", threadId, commandId,
    requestId: "ask", decision: "accept", ...fields }, ...envelope });

test("numeric transport IDs from the pinned browser don't change the approval identity", () => {
  const guard = createNativeApproval(threadId);
  const packet = (id: number) => JSON.stringify({ _tag:"Chunk", requestId:id, values:[snapshot()] });
  guard.observe(packet(123));
  for (const id of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, true]) {
    assert.equal(guard.permits(answer({}, {id})), false);
  }
  assert.equal(guard.permits(answer({requestId:42},{id:124})), false);
  assert.equal(guard.permits(answer({}, {id:124})), true);
  assert.equal(guard.permits(answer({}, {id:125})), false);
  const closed = createNativeApproval(threadId);
  closed.observe(packet(123));
  closed.observe(JSON.stringify({_tag:"Exit",requestId:123}));
  assert.equal(closed.permits(answer({}, {id:124})), false);
});

function observed(...values: object[]) {
  const guard = createNativeApproval(threadId);
  guard.observe(chunk(...values));
  return guard;
}

test("switching an open Auto chat to Ask permits a fresh supervised request", () => {
  const guard = observed(snapshot({ thread: { ...thread, runtimeMode: "full-access" },
    runtimeRequests: [], turnItems: [], nodes: [] }));
  assert.equal(guard.permits(answer()), false);
  guard.observe(chunk(event(2, "thread.runtime-mode-updated", { runtimeMode: "approval-required" }),
    event(3, "node.updated", node), event(4, "turn-item.updated", item), event(5, "runtime-request.updated", request)));
  assert.equal(guard.permits(answer()), true);
  const old = observed(snapshot(), event(2, "thread.runtime-mode-updated", { runtimeMode: "full-access" }),
    event(3, "thread.runtime-mode-updated", { runtimeMode: "approval-required" }));
  assert.equal(old.permits(answer()), false);
});

test("a native button responds once on the authenticated thread stream", () => {
  const scope = shellScope(threadId);
  scope.request({ _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId } });
  for (const decision of ["accept", "decline", "cancel"]) {
    const guard = createNativeApproval(threadId);
    assert.equal(guard.permits(answer()), false);
    const tool = { ...item, output: { threadId: "printed", childThreadId: "helper" } };
    const frame = scope.response(Buffer.from(chunk(snapshot({ turnItems: [tool] }), { kind: "synchronized" })));
    assert.deepEqual(JSON.parse(frame.toString()).values[0].projection.turnItems[0].output,
      { threadId: "printed", childThreadId: null });
    guard.observe(frame);
    assert.equal(guard.permits(answer({ threadId: "helper" })), false);
    assert.equal(createNativeApproval(threadId).permits(answer()), false);
    assert.equal(guard.permits(Buffer.from(answer({ decision }, {
      traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: false,
    }))), true);
    guard.observe(chunk(event(2, "runtime-request.updated", request), snapshot({}, 3)));
    assert.equal(guard.permits(answer({ decision: "decline" })), false);
  }
});

test("only the exact dispatch and offered one-time decisions pass", () => {
  const guard = observed(snapshot({ turnItems: [{ ...item, options: [{ decision: "decline", label: "Decline" }] }] }));
  for (const fields of [{ decision: "acceptForSession" }, { decision: "acceptAlways" }, { decision: "allow" },
    { decision: "cancel" }, { decision: undefined }, { decision: ["decline"] }, { threadId: "foreign" },
    { requestId: "foreign" }, { type: "thread.stop" }, { commandId: "" }, { commandId: null },
    { feedback: "reason" }, { answers: {} }, { attachmentsByQuestionId: {} }, { createdBy: "user" },
    { creationSource: "web" }, { runId: run.id }]) {
    assert.equal(guard.permits(answer({ decision: "decline", ...fields })), false);
  }
  for (const envelope of [{ tag: "server.setSettings" }, { _tag: "Ack" }, { id: null }, { id: {} },
    { headers: [["x", "y"]] }, { extra: 1 }, { payload: [] }, { traceId: "bad" }]) {
    assert.equal(guard.permits(answer({ decision: "decline" }, envelope)), false);
  }
  for (const bad of ["{", "null", "[]", answer(), answer({ decision: "decline" }).replace(
    '"decision":', '"decision":"acceptAlways","decision":')]) assert.equal(guard.permits(bad), false);
  assert.equal(guard.permits(answer({ decision: "decline" })), true);
});

test("live events need all matching approval records, independent of arrival order", () => {
  for (const kind of ["command", "file-change", "file-read", "permission", "mcp-elicitation"]) {
    const ask = prompt("ask", attempt, kind);
    const guard = observed(snapshot({ runs: [], attempts: [], nodes: [], providerTurns: [], runtimeRequests: [], turnItems: [] }),
      event(2, "run.created", run), event(3, "run-attempt.created", attempt), event(4, "provider-turn.updated", turn),
      event(5, "node.updated", ask.node), event(6, "runtime-request.updated", ask.request));
    assert.equal(guard.permits(answer()), false);
    guard.observe(chunk(event(7, "turn-item.updated", ask.item)));
    assert.equal(guard.permits(answer()), true);
  }
});

test("bounded snapshots restore only the local approval row", () => {
  const row = { sourceThreadId: threadId, sourceItemId: item.id, visibility: "local", item, position: 0 };
  for (const sourceThreadId of [threadId, "other"]) {
    const guard = observed({ ...snapshot({ turnItems: [], visibleTurnItems: [{ ...row, sourceThreadId }] }),
      turnItemsOmitLocalVisible: true });
    assert.equal(guard.permits(answer()), sourceThreadId === threadId);
  }
});

test("incomplete, ambiguous, foreign, inactive or non-approval projections grant nothing", () => {
  for (const patch of [{ thread: { ...thread, id: "other" } }, { runs: [{ ...run, threadId: "other" }] },
    { attempts: [{ ...attempt, runId: "other" }] }, { attempts: [{ ...attempt, attemptOrdinal: 0 }] },
    { attempts: [{ ...attempt, startedModes: { runtimeMode: "full-access" } }] },
    { attempts: [attempt, { ...attempt, id: "new", attemptOrdinal: 2 }] },
    { attempts: [attempt, { ...attempt, id: "conflict" }] }, { runs: [{ ...run, activeAttemptId: null }] },
    { nodes: [{ ...node, rootNodeId: "old" }] }, { nodes: [] }, { turnItems: [] }, { runtimeRequests: [] },
    { providerTurns: [{ ...turn, runAttemptId: "old" }] }, { turnItems: [{ ...item, threadId: "other" }] },
    { turnItems: [{ ...item, providerTurnId: "old" }] }, { turnItems: [{ ...item, requestKind: "permission" }] },
    { turnItems: [{ ...item, nodeId: "other" }] }, { turnItems: [{ ...item, type: "user_input_request" }] },
    { turnItems: [item, { ...item, id: "duplicate" }] }, { runtimeRequests: [request, request] },
    { runtimeRequests: [{ ...request, responseCapability: { type: "not_resumable" } }] },
    { runtimeRequests: [{ ...request, responseCapability: { type: "message" } }] },
    { runtimeRequests: [{ ...request, status: "resolved" }] }]) {
    assert.equal(observed(snapshot(patch)).permits(answer()), false, JSON.stringify(patch));
  }
  for (const kind of ["user_input", "dynamic_tool_call", "auth_refresh", "unknown"]) {
    const ask = prompt("ask", attempt, kind);
    assert.equal(observed(snapshot({ runtimeRequests: [ask.request], turnItems: [ask.item] })).permits(answer()), false);
  }
});

test("withdrawals, supersession and refresh retire old addresses even after late updates", () => {
  for (const update of [event(2, "runtime-request.updated", { ...request, status: "cancelled" }),
    event(2, "turn-item.updated", { ...item, status: "completed" }),
    event(2, "node.updated", { ...node, status: "cancelled" }),
    event(2, "provider-turn.updated", { ...turn, status: "interrupted" }),
    event(2, "run-attempt.updated", { ...attempt, status: "superseded" }),
    event(2, "run-attempt.created", { ...attempt, id: "next", attemptOrdinal: 2 }),
    event(2, "run.updated", { ...run, activeAttemptId: "next" }),
    event(2, "run.updated", { ...run, status: "failed" }),
    event(2, "thread.deleted", { ...thread, deletedAt: "removed" }),
    snapshot({ runtimeRequests: [], nodes: [], turnItems: [] }, 2)]) {
    const guard = observed(snapshot(), update);
    assert.equal(guard.permits(answer()), false, JSON.stringify(update));
    guard.observe(chunk(snapshot({}, 1), event(3, "runtime-request.updated", request)));
    assert.equal(guard.permits(answer()), false);
  }
});

test("a restart can admit a fresh request without rebinding the old one", () => {
  const next = { ...attempt, id: "next", rootNodeId: "new-root", attemptOrdinal: 2, providerTurnId: "new-turn" };
  const fresh = prompt("fresh", next);
  const guard = observed(snapshot(), event(2, "run.updated", { ...run, activeAttemptId: next.id, rootNodeId: next.rootNodeId }),
    event(3, "run-attempt.created", next),
    event(4, "provider-turn.updated", { ...turn, id: next.providerTurnId, nodeId: next.rootNodeId, runAttemptId: next.id }),
    event(5, "turn-item.updated", fresh.item), event(6, "node.updated", fresh.node),
    event(7, "runtime-request.updated", fresh.request));
  assert.equal(guard.permits(answer()), false);
  assert.equal(guard.permits(answer({ requestId: "fresh" })), true);
});

test("refresh cannot roll back the latest attempt or reuse a replaced record", () => {
  const newer = { ...attempt, id: "next", attemptOrdinal: 2, status: "pending" };
  const guard = observed(snapshot({ attempts: [newer], runtimeRequests: [], turnItems: [], nodes: [] }),
    snapshot({}, 3));
  assert.equal(guard.permits(answer()), false);
  for (const update of [event(2, "turn-item.updated", { ...item, type: "user_input_request" }),
    event(2, "turn-item.updated", { ...item, requestId: "different" }),
    event(2, "node.updated", { ...node, runtimeRequestId: null, kind: "tool_call" }),
    event(2, "turn-item.updated", { ...item, prompt: "Changed" })]) {
    assert.equal(observed(snapshot(), update).permits(answer()), false, JSON.stringify(update));
  }
});

test("two approvals remain independent after a failed command, replay or refresh", () => {
  const other = prompt("second");
  const guard = observed(snapshot({ nodes: [node, other.node], turnItems: [item, other.item],
    runtimeRequests: [request, other.request] }));
  assert.equal(guard.permits(answer()), true);
  guard.observe(JSON.stringify({ _tag: "Exit", requestId: "2", exit: { _tag: "Failure" } }));
  const fresh = { commandId: "7777d771-5433-4e8e-b4db-7b32efcddc60" };
  assert.equal(guard.permits(answer(fresh, { id: "3" })), false);
  assert.equal(guard.permits(answer({ requestId: "second" }, { id: "4" })), false);
  guard.observe(chunk(snapshot({ nodes: [other.node], turnItems: [other.item], runtimeRequests: [other.request] }, 4)));
  assert.equal(guard.permits(answer({ ...fresh, requestId: "second" }, { id: "5" })), true);
});

test("other RPCs cannot mint approvals, and stream failure or close revokes them", () => {
  const guard = observed(snapshot());
  guard.observe(JSON.stringify({ _tag: "Chunk", requestId: "9", values: [{ kind: "snapshot", snapshot: { threads: [] } }] }));
  guard.observe(JSON.stringify({ _tag: "Exit", requestId: "9", exit: { _tag: "Failure" } }));
  assert.equal(guard.permits(answer()), true);
  for (const frame of ["{", chunk({}), chunk(event(2, "run.updated", {})),
    JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Failure" } })]) {
    const failed = observed(snapshot());
    failed.observe(frame);
    assert.equal(failed.permits(answer()), false);
  }
  const closed = observed(snapshot());
  closed.close();
  closed.observe(chunk(snapshot({}, 2)));
  assert.equal(closed.permits(answer()), false);
});

function question(id = "input") {
  const asked = prompt(id);
  return { request: { ...asked.request, kind: "user_input" }, node: { ...asked.node, kind: "user_input_request" },
    item: { ...asked.item, type: "user_input_request", requestKind: undefined, prompt: undefined,
      questions: [{ id: "choice", header: "Confirm", question: "Continue?" }] } };
}

test("one exact answer passes for the pending question on this thread", () => {
  const asked = question();
  const both = { nodes: [node, asked.node], runtimeRequests: [request, asked.request], turnItems: [item, asked.item] };
  const reply = (answers: unknown, fields = {}) => answer({ requestId: "input", decision: undefined, answers, ...fields });
  const guard = observed(snapshot(both));
  for (const bad of [reply({}), reply({ choice: "" }), reply({ choice: [] }), reply({ choice: 1 }), reply(["Yes"]),
    reply({ choice: "Yes", other: "No" }), reply({ other: "Yes" }), reply({ choice: "Yes" }, { threadId: "foreign" }),
    reply({ choice: "Yes" }, { decision: "accept" }), answer({ requestId: "input" }),
    answer({ decision: undefined, answers: { choice: "Yes" } })]) {
    assert.equal(guard.permits(bad), false);
  }
  assert.equal(guard.permits(reply({ choice: "Yes" })), true);
  assert.equal(guard.permits(reply({ choice: "Yes" })), false);
  assert.equal(guard.permits(reply({ choice: "Yes" }, { commandId: "9e88e718-5433-4e8e-b4db-7b32efcddc60" })), false);
  const answered = observed(snapshot({ ...both, runtimeRequests: [request, { ...asked.request, status: "resolved" }] }));
  assert.equal(answered.permits(reply({ choice: "Yes" })), false);
  assert.equal(observed(snapshot({ ...both, turnItems: [item, { ...asked.item, type: "approval_request" }] }))
    .permits(reply({ choice: "Yes" })), false);
});

test("a session approval passes once where T3 offers it", () => {
  const offered = [{ decision: "accept", label: "Approve" }, { decision: "acceptForSession", label: "Always allow this session" }];
  for (const guard of [observed(snapshot()), observed(snapshot({ turnItems: [{ ...item, options: offered }] }))]) {
    for (const fields of [{ decision: "acceptAlways" }, { decision: "acceptForSession", threadId: "foreign" }]) {
      assert.equal(guard.permits(answer(fields)), false);
    }
    assert.equal(guard.permits(answer({ decision: "acceptForSession" })), true);
    assert.equal(guard.permits(answer({ decision: "acceptForSession" })), false);
  }
});
