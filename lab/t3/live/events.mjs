import { createHash, randomUUID } from "node:crypto";

import { redactRoomMemory, StreamSecretMasker } from "../../../shared/redact.ts";

const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
const tools = new Map([
  ["command_execution", { title: "shell", verb: "Bash" }],
  ["file_change", { title: "edit", verb: "Edit" }],
  ["file_search", { title: "file_search", verb: "Grep" }],
  ["web_search", { title: "web_search", verb: "WebSearch" }],
  ["dynamic_tool", { title: "tool" }],
  ["todo_list", { title: "Plan" }],
  ["proposed_plan", { title: "Proposed plan" }],
]);
export const isToolItem = item => tools.has(item.type);

const id = value => typeof value === "string" && value.trim().length > 0;
const label = value => redactRoomMemory(value.replace(/[\p{Cc}\p{Cf}]/gu, " ")).trim().slice(0, 120);

function valid(scope) {
  return scope && [scope.threadId, scope.t3ThreadId, scope.botId, scope.runId, scope.attemptId,
    scope.turnId, scope.provider, scope.requesterId].every(id) && (scope.groupId == null || id(scope.groupId)) &&
    Number.isSafeInteger(scope.attemptOrdinal) && scope.attemptOrdinal > 0;
}

function matches({ run, attempt, items }, scope) {
  return run?.threadId === scope.t3ThreadId && run.id === scope.runId && id(run.rootNodeId) &&
    attempt?.id === scope.attemptId && attempt.id === run.activeAttemptId && attempt.runId === run.id &&
    attempt.attemptOrdinal === scope.attemptOrdinal && attempt.rootNodeId === run.rootNodeId &&
    id(run.providerInstanceId) && attempt.providerInstanceId === run.providerInstanceId &&
    Array.isArray(items);
}

function belongs(item, run, attempt) {
  return id(item?.id) && item.threadId === run.threadId && item.runId === run.id &&
    item.rootNodeId === run.rootNodeId && (!item.providerTurnId || !attempt.providerTurnId ||
      item.providerTurnId === attempt.providerTurnId);
}

function helper(item) {
  if (item.type === "subagent") return id(item.subagentId) && item.nodeId === item.subagentId;
  if (item.type !== "notification") return false;
  const source = item.source;
  return source?.kind === "subagent" || source?.kind === "delegated_task" ||
    (source?.kind === "background_task" && source.work === "subagent");
}

function progress(item) {
  if (item.type !== "todo_list" || !Array.isArray(item.steps)) return;
  const total = item.steps.length;
  const completed = item.steps.filter(step => step.status === "completed").length;
  return `${completed} of ${total} steps complete`;
}

// Only successful file edits supply paths. Shell commands and opaque tools
// leave discovery to the existing scan of the bot's output folders.
function toolWrites(item) {
  if (item.type === "file_change") {
    if (!item.changes?.length) return [item.fileName].filter(id);
    return item.changes.filter(change => change.operation !== "delete").map(change => change.path).filter(id);
  }
  if (item.type === "dynamic_tool" && /^(?:write|edit|multiedit|notebookedit|write_file|edit_file|replace)(?:\s|$)/i.test(item.toolName)) {
    const input = item.input;
    return [input?.file_path ?? input?.notebook_path ?? input?.path ?? input?.filePath].filter(id);
  }
}

export function createEvents({ publish, onHelper, onConsent }) {
  if (![publish, onHelper, onConsent].every(fn => typeof fn === "function")) {
    throw new TypeError("Missing T3 activity callback");
  }
  const routes = new Map();
  const threads = new Map();
  const runs = new Map();

  function emit(state, row, fields, time) {
    const { scope, providerInstanceId } = state;
    publish({
      eventId: randomUUID(), threadId: scope.threadId, turnId: scope.turnId,
      provider: scope.provider, providerInstanceId, itemId: row.itemId,
      createdAt: Number.isFinite(Date.parse(time)) ? time : new Date().toISOString(), ...fields,
    }, scope);
  }

  function tool(state, row, item, done, summary) {
    if (!row.open) {
      row.open = true;
      const name = item.type === "dynamic_tool" && id(item.toolName) ? label(item.toolName) : "";
      emit(state, row, {
        type: "item.started", itemType: "tool", ...tools.get(item.type),
        ...(name ? { title: name } : {}), ...(summary ? { summary } : {}),
      }, item.startedAt ?? item.updatedAt);
    } else if (!done) {
      emit(state, row, {
        type: "item.updated", itemType: "tool",
        ...(summary ? { raw: { source: "t3.todo_list", payload: { summary } } } : {}),
      }, item.updatedAt);
    }
    if (!done) return;
    row.open = false;
    const durationMs = Date.parse(item.completedAt) - Date.parse(item.startedAt);
    const ok = item.status === "completed" && !item.toolNonExecutionKind &&
      !item.outputIndicatesFailure && (item.exitCode == null || item.exitCode === 0);
    const writes = ok && toolWrites(item);
    emit(state, row, {
      type: "item.completed", itemType: "tool", ok, ...(writes?.length && { writes }), ...(summary ? { summary } : {}),
      ...(durationMs >= 0 ? { durationMs } : {}),
    }, item.completedAt ?? item.updatedAt);
  }

  function reasoning(state, row, item, done) {
    if (typeof item.text !== "string" || item.textOmitted) return;
    const prior = row.text ?? "";
    if (item.text.startsWith(prior) && (row.text === undefined || item.text.length > prior.length)) {
      row.masker ??= new StreamSecretMasker();
      const delta = row.masker.push(item.text.slice(prior.length));
      row.text = item.text;
      emit(state, row, { type: "content.delta", streamKind: "reasoning_text", delta }, item.updatedAt);
    }
    if (done) {
      const tail = row.masker?.flush();
      if (tail) emit(state, row, { type: "content.delta", streamKind: "reasoning_text", delta: tail }, item.updatedAt);
      emit(state, row, { type: "item.updated", itemType: "reasoning", tokens: null }, item.updatedAt);
      delete row.masker;
      delete row.text;
    }
  }

  function cleanup(state) {
    if (state.requests.size) onConsent(null, state.scope);
    for (const row of state.rows.values()) {
      if (row.open) emit(state, row, { type: "item.completed", itemType: "tool", ok: false });
    }
    state.rows.clear();
  }

  function activity(state, item, ending) {
    const done = terminal.has(item.status);
    if (!done && (ending || !["running", "waiting", "pending"].includes(item.status))) return;
    const isHelper = helper(item);
    const isTool = tools.has(item.type);
    const commentary = item.type === "assistant_message" && item.phase === "commentary" &&
      item.delivery !== "async" && item.status === "completed" && id(item.text);
    if (!isHelper && !isTool && !commentary && item.type !== "reasoning") return;
    if (item.status === "pending" && !isHelper) return;

    const { scope, rows } = state;
    let row = rows.get(item.id);
    const time = Date.parse(item.updatedAt);
    if (!Number.isFinite(time) || row?.done || (row && (row.type !== item.type || time < row.time))) return;
    if (!row) {
      const key = [scope.t3ThreadId, scope.runId, scope.attemptId, item.id];
      row = { type: item.type, itemId: createHash("sha256").update(JSON.stringify(key)).digest("hex") };
      rows.set(item.id, row);
    }
    const summary = progress(item);
    // A provider can post several updates within the same millisecond.
    if (item.type !== "reasoning") {
      if (row.time !== time) row.seen = new Set();
      const change = JSON.stringify([item.status, summary, isHelper && item.progress]);
      if (row.seen.has(change)) return;
      row.seen.add(change);
    }
    row.time = time;
    row.done = done;
    if (isHelper) onHelper(item, scope);
    else if (isTool) tool(state, row, item, done, summary);
    else if (commentary) {
      emit(state, row, {
        type: "item.completed", itemType: "assistant_text", phase: "commentary",
        text: redactRoomMemory(item.text),
      }, item.completedAt ?? item.updatedAt);
    } else reasoning(state, row, item, done);
  }

  function consent(state, run, attempt, items) {
    const current = new Map();
    let changed = false;
    for (const item of items) {
      if (item.type !== "approval_request" && item.type !== "user_input_request") continue;
      if (!id(item.requestId) || (item.status !== "waiting" && !terminal.has(item.status))) continue;
      const prior = state.requests.get(item.requestId);
      const time = Date.parse(item.updatedAt);
      if (!Number.isFinite(time) || prior?.closed) continue;
      if (prior && (prior.id !== item.id || time < prior.time)) return;
      const closed = item.status !== "waiting";
      if (!prior || prior.time !== time || closed) changed = true;
      current.set(item.requestId, item);
    }
    // A full projection that drops a waiting request also retires its ID.
    for (const [key, prior] of state.requests) {
      if (!prior.closed && !current.has(key)) {
        prior.closed = true;
        changed = true;
      }
    }
    if (!changed) return;
    for (const [key, item] of current) {
      state.requests.set(key, { id: item.id, time: Date.parse(item.updatedAt), closed: item.status !== "waiting" });
    }
    onConsent({ run, attempt, items: [...current.values()] }, state.scope);
  }

  function binding(scope) {
    const route = JSON.stringify([scope.threadId, scope.botId, scope.groupId ?? null]);
    if (routes.has(scope.t3ThreadId) && routes.get(scope.t3ThreadId) !== route) return;
    if (threads.has(scope.threadId) && threads.get(scope.threadId) !== scope.t3ThreadId) return;
    const key = JSON.stringify([scope.t3ThreadId, scope.runId]);
    const state = runs.get(key);
    if (state?.closed || (state && state.scope.requesterId !== scope.requesterId)) return;
    if (state && scope.attemptOrdinal < state.scope.attemptOrdinal) return;
    if (state && scope.attemptOrdinal === state.scope.attemptOrdinal &&
        (scope.attemptId !== state.scope.attemptId || scope.turnId !== state.scope.turnId ||
          scope.provider !== state.scope.provider)) return;
    return { key, route, state };
  }

  function finish(scope) {
    if (!valid(scope)) return;
    const target = binding(scope);
    if (!target || (target.state && target.state.scope.attemptOrdinal !== scope.attemptOrdinal)) return;
    runs.set(target.key, { closed: true });
    if (target.state) cleanup(target.state);
  }

  function observe(snapshot, scope) {
    if (!snapshot || !valid(scope) || !matches(snapshot, scope)) return;
    const { run, attempt } = snapshot;
    const ending = terminal.has(run.status) || run.status === "rolled_back";
    if (attempt.status === "superseded") return;
    if (ending) {
      if (run.status !== "rolled_back" && run.status !== attempt.status) return;
    } else if (!["starting", "running", "waiting"].includes(run.status) ||
        !["pending", "running"].includes(attempt.status)) return;

    const target = binding(scope);
    if (!target) return;
    let { state } = target;
    if (!state || scope.attemptOrdinal > state.scope.attemptOrdinal) {
      if (state && scope.attemptId === state.scope.attemptId) return;
      if (state) cleanup(state);
      state = {
        scope: Object.freeze({ ...scope }), root: run.rootNodeId,
        providerInstanceId: run.providerInstanceId, rows: new Map(), requests: new Map(),
      };
      routes.set(scope.t3ThreadId, target.route);
      threads.set(scope.threadId, scope.t3ThreadId);
      runs.set(target.key, state);
    }
    if (attempt.status === "pending" && !ending) return;
    if (state.root !== run.rootNodeId || state.providerInstanceId !== run.providerInstanceId) return;
    const items = snapshot.items.filter(item => belongs(item, run, attempt));
    for (const item of items) {
      if (!ending || run.status === "completed" || state.rows.has(item.id)) activity(state, item, ending);
    }
    if (ending) finish(scope);
    else consent(state, run, attempt, items);
  }

  return { observe, finish };
}
