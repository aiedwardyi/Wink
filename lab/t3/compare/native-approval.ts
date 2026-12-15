import { withActiveTurn } from "../runtime/active-turn.mjs";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const valid = (value: unknown): value is string =>
  typeof value === "string" && !!value && value === value.trim() && !/[\u0000-\u001f]/.test(value);
const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const transportId = (id: unknown): id is number | string => valid(id) || sequence(id);
const kinds = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission", "user_input"]);
const decisions = new Set(["accept", "acceptForSession", "decline", "cancel"]);
const commandId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function button(data: string | Buffer, threadId: string) {
  const raw = data.toString();
  const packet = JSON.parse(raw);
  // The native client stringifies once. Reject ambiguous duplicate JSON fields.
  if (JSON.stringify(packet) !== raw || packet?._tag !== "Request" || packet.tag !== "orchestration.dispatchCommand" ||
      !transportId(packet.id) || !Array.isArray(packet.headers) || packet.headers.length !== 0) return;
  const { payload, traceId, spanId, sampled } = packet;
  const traced = valid(traceId) && /^[a-f0-9]{32}$/i.test(traceId) &&
    valid(spanId) && /^[a-f0-9]{16}$/i.test(spanId) && typeof sampled === "boolean";
  if (Object.keys(packet).length !== (traced ? 8 : 5) || !record(payload) || Object.keys(payload).length !== 5 ||
      payload.type !== "runtime-request.respond" || payload.threadId !== threadId ||
      !valid(payload.commandId) || !commandId.test(payload.commandId) || !valid(payload.requestId) ||
      (payload.answers === undefined ? !valid(payload.decision) || !decisions.has(payload.decision) :
        !record(payload.answers))) return;
  return { requestId: payload.requestId, decision: payload.decision, answers: payload.answers, command: payload.commandId };
}

// One non-empty answer for each asked question, and nothing else.
export function answered(questions: unknown, answers: unknown) {
  if (!Array.isArray(questions) || !questions.length || !record(answers) ||
      Object.keys(answers).length !== questions.length) return false;
  return questions.every(question => {
    if (!record(question) || !valid(question.id) || !Object.hasOwn(answers, question.id)) return false;
    const texts = [answers[question.id]].flat();
    return texts.length > 0 && texts.every(text => typeof text === "string" && !!text.trim());
  });
}

function projection() {
  return {
    runs: new Map<string, Row>(), attempts: new Map<string, Row>(), providerTurns: new Map<string, Row>(),
    nodes: new Map<string, Row>(), runtimeRequests: new Map<string, Row>(), turnItems: new Map<string, Row>(),
  };
}

type Projection = ReturnType<typeof projection>;
const updates = new Map<string, keyof Projection>([
  ["run.created", "runs"], ["run.updated", "runs"],
  ["run-attempt.created", "attempts"], ["run-attempt.updated", "attempts"],
  ["provider-turn.updated", "providerTurns"], ["node.updated", "nodes"],
  ["runtime-request.updated", "runtimeRequests"], ["turn-item.updated", "turnItems"],
]);

function approval(rows: Projection, threadId: string, id: string) {
  const request = rows.runtimeRequests.get(id);
  const item = rows.turnItems.get(id);
  const node = rows.nodes.get(id);
  const type = request?.kind === "user_input" ? "user_input_request" : "approval_request";
  if (!request || !item || !node || !valid(request.kind) || !kinds.has(request.kind) ||
      item.type !== type || node.kind !== type ||
      request.status !== "pending" || request.resolvedAt !== null || request.decision !== undefined ||
      !record(request.responseCapability) || request.responseCapability.type !== "live" ||
      !valid(request.responseCapability.providerSessionId) || request.nodeId !== node.id ||
      item.nodeId !== node.id || (type === "approval_request" && item.requestKind !== request.kind) ||
      item.threadId !== threadId ||
      node.threadId !== threadId || !valid(item.runId) || node.runId !== item.runId ||
      item.status !== "waiting" || node.status !== "waiting" || item.completedAt != null || node.completedAt != null) return;

  const run = rows.runs.get(item.runId);
  const attempt: Row | undefined = withActiveTurn(run, rows.attempts.get(item.runId), rows.providerTurns);
  if (!run || !attempt || run.threadId !== threadId || run.activeAttemptId !== attempt.id ||
      (run.status !== "running" && run.status !== "waiting") || attempt.status !== "running" ||
      run.completedAt != null || attempt.completedAt != null || !valid(run.rootNodeId) ||
      run.rootNodeId !== attempt.rootNodeId || node.rootNodeId !== run.rootNodeId ||
      !valid(run.providerInstanceId) || run.providerInstanceId !== attempt.providerInstanceId ||
      !valid(run.providerThreadId) || run.providerThreadId !== attempt.providerThreadId ||
      node.providerThreadId !== run.providerThreadId || item.providerThreadId !== run.providerThreadId ||
      (attempt.startedModes !== undefined && (!record(attempt.startedModes) ||
        attempt.startedModes.runtimeMode !== "approval-required"))) return;

  if (!valid(attempt.providerTurnId) || item.providerTurnId !== attempt.providerTurnId ||
      node.providerTurnId !== attempt.providerTurnId || request.providerTurnId !== attempt.providerTurnId) return;
  const turn = rows.providerTurns.get(attempt.providerTurnId);
  if (!turn || turn.runAttemptId !== attempt.id || turn.nodeId !== run.rootNodeId ||
      turn.providerThreadId !== run.providerThreadId || turn.status !== "running" || turn.completedAt != null) return;
  return JSON.stringify([run.id, attempt.id, attempt.attemptOrdinal, run.rootNodeId, run.providerInstanceId,
    run.providerThreadId, turn.id, node.id, item.id, request.kind, request.responseCapability.providerSessionId,
    item.prompt, item.reason, item.appName, item.pushHooks, item.options, item.questions]);
}

export function createNativeApproval(threadId: string) {
  let rows = projection();
  let stream: string | number | undefined;
  let cursor = -1;
  let closed = !valid(threadId);
  let supervised = false;
  const latest = new Map<string, { ordinal: number; id: string }>();
  const owners = { nodes: new Map<string, string>(), turnItems: new Map<string, string>() };
  const pending = new Map<string, string>();
  const retired = new Set<string>();
  const commands = new Set<string>();

  function close() {
    closed = true;
    rows = projection();
    latest.clear();
    owners.nodes.clear();
    owners.turnItems.clear();
    pending.clear();
    retired.clear();
    commands.clear();
  }

  function setMode(mode: unknown) {
    if (mode !== "approval-required" && mode !== "full-access") throw new Error("Invalid approval mode");
    supervised = mode === "approval-required";
    reconcile();
  }

  function reconcile() {
    // The response names only the request. Never transfer it to a different owner.
    for (const [id, owner] of pending) {
      if (supervised && approval(rows, threadId, id) === owner) continue;
      pending.delete(id);
      retired.add(id);
    }
    for (const id of rows.runtimeRequests.keys()) {
      if (!supervised) retired.add(id);
      if (retired.has(id)) {
        rows.runtimeRequests.delete(id);
        rows.nodes.delete(id);
        rows.turnItems.delete(id);
      } else if (!pending.has(id)) {
        const owner = approval(rows, threadId, id);
        if (owner) pending.set(id, owner);
      }
    }
  }

  function put(table: keyof Projection, row: Row, snapshot: boolean) {
    if (!valid(row.id)) throw new Error("Missing record id");
    let key = row.id;
    if (table === "attempts") {
      if (!valid(row.runId) || !sequence(row.attemptOrdinal) || !row.attemptOrdinal) throw new Error("Invalid attempt");
      key = row.runId;
      const previous = latest.get(key);
      if (previous && previous.ordinal > row.attemptOrdinal) return;
      if (previous?.ordinal === row.attemptOrdinal && previous.id !== row.id) throw new Error("Ambiguous attempt");
      latest.set(key, { ordinal: row.attemptOrdinal, id: row.id });
    } else if (table === "nodes" || table === "turnItems") {
      const node = table === "nodes";
      const requestId = node ? row.runtimeRequestId : row.requestId;
      const owner = owners[table].get(row.id);
      const isRequest = ["approval_request", "user_input_request"].includes(String(node ? row.kind : row.type));
      if (owner && (!isRequest || owner !== requestId)) throw new Error("Replaced approval record");
      if (!isRequest) return;
      if (!valid(requestId)) throw new Error("Missing approval id");
      owners[table].set(row.id, requestId);
      key = requestId;
      const prior = rows[table].get(key);
      if (prior && prior.id !== row.id) retired.add(key);
      if (row.status !== "waiting") retired.add(key);
    } else if (table === "runtimeRequests" && (row.status !== "pending" || !valid(row.kind) || !kinds.has(row.kind))) {
      retired.add(key);
    }
    if (snapshot && table !== "attempts" && rows[table].has(key)) throw new Error("Duplicate approval data");
    rows[table].set(key, row);
  }

  function refresh(value: Row, id: string | number) {
    const data = value.projection;
    if (!record(data) || !record(data.thread) || data.thread.id !== threadId ||
        data.thread.archivedAt != null ||
        data.thread.deletedAt != null || !sequence(value.snapshotSequence) || value.snapshotSequence < cursor) {
      throw new Error("Invalid approval snapshot");
    }
    rows = projection();
    stream = id;
    cursor = value.snapshotSequence;
    for (const table of Object.keys(rows) as (keyof Projection)[]) {
      const records = data[table];
      if (!Array.isArray(records)) throw new Error("Missing approval records");
      for (const row of records) put(table, row, true);
    }
    if (value.turnItemsOmitLocalVisible === true) {
      if (!Array.isArray(data.visibleTurnItems)) throw new Error("Invalid compact snapshot");
      for (const row of data.visibleTurnItems) {
        if (row.visibility === "local" && row.sourceThreadId === threadId && row.sourceItemId === row.item.id) {
          put("turnItems", row.item, true);
        }
      }
    }
    setMode(data.thread.runtimeMode);
  }

  function observe(frame: string | Buffer) {
    if (closed) return;
    try {
      const packet = JSON.parse(frame.toString());
      if (packet._tag === "Exit" && packet.requestId === stream) return close();
      if (packet._tag !== "Chunk") return;
      if (!transportId(packet.requestId) || !Array.isArray(packet.values)) return close();
      for (const value of packet.values) {
        if (value.kind === "snapshot" && value.projection !== undefined) {
          refresh(value, packet.requestId);
          continue;
        }
        if (packet.requestId !== stream || value.kind === "synchronized") continue;
        if (!sequence(value.sequence)) return close();
        if (value.sequence <= cursor) continue;
        cursor = value.sequence;
        if (value.kind === "text-delta") continue;
        if (value.kind !== "event" || value.event.threadId !== threadId) return close();
        const { type, payload } = value.event;
        if (type === "thread.deleted" || type === "thread.archived" || type === "thread.provider-switched") return close();
        if (type === "thread.runtime-mode-updated") {
          setMode(payload.runtimeMode);
          continue;
        }
        const table = updates.get(type);
        if (!table) continue;
        put(table, payload, false);
        reconcile();
      }
    } catch {
      close();
    }
  }

  function permits(data: string | Buffer) {
    if (closed) return false;
    try {
      const reply = button(data, threadId);
      if (!reply || commands.has(reply.command) || retired.has(reply.requestId) || !pending.has(reply.requestId)) return false;
      const { type, options, questions } = rows.turnItems.get(reply.requestId)!;
      if (type === "user_input_request" ? !answered(questions, reply.answers) : reply.answers !== undefined ||
          (options !== undefined && (!Array.isArray(options) ||
            !options.some(option => option?.decision === reply.decision)))) return false;
      pending.delete(reply.requestId);
      retired.add(reply.requestId);
      commands.add(reply.command);
      return true;
    } catch {
      return false;
    }
  }

  return { observe, permits, close };
}
