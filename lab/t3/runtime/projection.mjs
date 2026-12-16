import { visibleText } from "../../../shared/chat-text.ts";
import { withActiveTurn } from "./active-turn.mjs";
import { uncertainDelivery } from "./refusal.mjs";

const confirmedSteer = Symbol("observed steer confirmation");
const settled = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

export function threadProjection(threadId) {
  const runs = new Map();
  const attempts = new Map();
  const nodes = new Map();
  const turns = new Map();
  const items = new Map();
  const subagents = new Map();
  let workers, model;
  let cursor = -1;
  const barriers = new Set();
  async function through(sequence) {
    if (cursor >= sequence) return;
    const barrier = Promise.withResolvers();
    const finish = () => { if (cursor >= sequence) barrier.resolve(); };
    barriers.add(finish);
    const signal = AbortSignal.timeout(10000);
    const abort = () => barrier.reject(new Error("T3 event sequence not confirmed"));
    signal.addEventListener("abort", abort);
    try {
      await barrier.promise;
    } finally {
      barriers.delete(finish);
      signal.removeEventListener("abort", abort);
    }
  }
  const tables = {
    "run.created": runs, "run.updated": runs,
    "run-attempt.created": attempts, "run-attempt.updated": attempts,
    "node.updated": nodes, "provider-turn.updated": turns, "turn-item.updated": items,
    "subagent.updated": subagents,
  };

  function update(frames) {
    const changed = [];
    for (const frame of frames) {
      if (frame.kind === "snapshot" && frame.snapshotSequence > cursor) {
        const projection = frame.projection;
        if (projection.thread.id !== threadId) throw new Error("Unexpected T3 thread snapshot");
        cursor = frame.snapshotSequence;
        model = projection.thread.modelSelection;
        for (const [table, entries] of [[runs, projection.runs], [attempts, projection.attempts],
          [nodes, projection.nodes], [turns, projection.providerTurns], [items, projection.turnItems],
          [subagents, projection.subagents ?? []]]) {
          table.clear();
          for (const entry of entries) table.set(entry.id, entry);
        }
        if (workers) changed.push(frame);
      }
      if (frame.kind !== "event" || frame.sequence <= cursor || frame.event.threadId !== threadId) continue;
      cursor = frame.sequence;
      const { type, payload } = frame.event;
      if (type.startsWith("thread.") && payload?.modelSelection) model = payload.modelSelection;
      if (!Object.hasOwn(tables, type)) continue;
      const table = tables[type];
      if (table === runs && frame.event.nodeId && frame.event.nodeId !== payload.rootNodeId) continue;
      if (table === subagents && ((frame.event.nodeId && frame.event.nodeId !== payload.id) ||
          (frame.event.runId && frame.event.runId !== payload.runId))) continue;
      if (workers && (table === subagents || table === runs || table === attempts || table === items)) changed.push(frame);
      // T3 initially records the user's steer as completed, before the adapter processes it.
      // Keep the subsequent pending-to-completed transition even if both arrive in one batch.
      if (table === items && payload.type === "user_message" && payload.inputIntent === "steer") {
        const prior = table.get(payload.id);
        const same = prior?.type === "user_message" && prior.inputIntent === "steer" &&
          prior.messageId === payload.messageId && prior.threadId === threadId && payload.threadId === threadId &&
          prior.runId === payload.runId && prior.nodeId === payload.nodeId;
        const read = same && payload.status === "completed" && (prior.status === "pending" || prior[confirmedSteer] === true);
        table.set(payload.id, { ...payload, [confirmedSteer]: read });
      } else {
        table.set(payload.id, payload);
      }
    }
    if (changed.length) workers(changed);
    for (const check of barriers) check();
  }

  // Unlike a send, the thread subscription outlives the parent's final answer.
  function watchWorkers(listener) {
    workers = listener;
    listener([{ kind: "snapshot", snapshotSequence: cursor, projection: {
      thread: { id: threadId }, runs: [...runs.values()], subagents: [...subagents.values()], turnItems: [...items.values()],
    } }]);
  }

  function read(runId) {
    const run = runs.get(runId);
    if (!run) return;
    const attempt = withActiveTurn(run, attempts.get(run.activeAttemptId), turns);
    const records = [];
    for (const item of items.values()) {
      if (item.runId !== runId || item.threadId !== threadId) continue;
      // An in-flight text item can precede its node. The provider turn already has the root.
      const rootNodeId = nodes.get(item.nodeId)?.rootNodeId ?? turns.get(item.providerTurnId)?.nodeId ?? item.nodeId;
      records.push({ ...item, rootNodeId });
    }
    const turn = turns.get(attempt?.providerTurnId);
    const usage = turn && turn.runAttemptId === attempt?.id && turn.nodeId === run.rootNodeId
      ? turn.turnTokenUsage : undefined;
    return { run, attempt, items: records.sort((a, b) => a.ordinal - b.ordinal), ...(usage && { usage }) };
  }
  function sent(messageId) {
    const item = items.values().find(row => row.type === "user_message" && row.messageId === messageId);
    const run = runs.get(item?.runId) ?? runs.values().find(row => row.userMessageId === messageId);
    const delivery = { turn_start: "started", steer: "steered" }[item?.inputIntent] ?? "queued";
    if (!run || run.threadId !== threadId) throw uncertainDelivery();
    return { runId: run.id, delivery };
  }
  function priorDelivery(key) {
    // MCP adds its client ID, which changes when the app starts again.
    const matches = id => id === key || id === "wink:" + key ||
      (id?.startsWith("message:mcp:") && id.endsWith(":thread-send:" + key));
    const messageId = runs.values().find(run => matches(run.userMessageId))?.userMessageId ??
      items.values().find(item => item.type === "user_message" && matches(item.messageId))?.messageId;
    if (messageId) return deliveryFor(messageId);
  }
  function deliveryFor(messageId) {
    const input = [...items.values()].find(item => item.type === "user_message" && item.messageId === messageId);
    const run = runs.get(input?.runId) ?? [...runs.values()].find(row => row.userMessageId === messageId);
    if (!run || run.threadId !== threadId) throw uncertainDelivery();
    const delivery = run.status === "queued" ? "queued" : run.userMessageId !== messageId ? "steered" : "started";
    return { threadId, runId: run.id, messageId, delivery };
  }
  return { update, read, through, sent, priorDelivery, deliveryFor, watchWorkers, items: () => items.values(), run: id => runs.get(id), model: () => model,
    idle: () => runs.values().every(run => settled.has(run.status)) };
}

// An engine talks, uses a tool and talks on. The parts are separate on screen, so one saved text keeps them apart too.
export const answerText = parts => parts.map(part => visibleText(part.text ?? "")).reduce((text, part) =>
  text && part && !/\s/.test(text.at(-1) + part[0]) ? text + "\n\n" + part : text + part, "");

export function observe(state, { run, attempt, items, usage }) {
  if (state.finished || run.threadId !== state.threadId || run.id !== state.runId) return [];
  if (run.status === "queued" || run.status === "preparing") return [];
  if (attempt) {
    if (attempt.id !== run.activeAttemptId || attempt.runId !== run.id || attempt.status === "superseded" ||
        attempt.rootNodeId !== run.rootNodeId || attempt.attemptOrdinal < (state.ordinal ?? 0) ||
        (attempt.attemptOrdinal === state.ordinal && state.attemptId !== attempt.id)) return [];
  } else if (run.activeAttemptId || state.attemptId) {
    return [];
  }
  const current = items.filter(item => item.rootNodeId === run.rootNodeId);
  const input = current.find(item => item.type === "user_message" && item.messageId === state.messageId);
  const inPlace = state.delivery === "steered" && input?.inputIntent === "steer";
  if (run.userMessageId !== state.messageId && !inPlace) return [];
  if (state.owner && state.owner !== run.userMessageId) return [];
  state.owner = run.userMessageId;
  state.ordinal = attempt?.attemptOrdinal;
  state.attemptId = attempt?.id;

  const events = [];
  // A steering restart owns the next attempt as its primary input. Only an additional,
  // confirmed input on the existing attempt means that the running provider read it.
  if (inPlace && attempt && run.userMessageId !== state.messageId && !state.confirmed) {
    // A reconnect replaces the projection between the pending and completed records.
    const pending = state.pendingSteer;
    state.pendingSteer = input.status === "pending" ? { id: input.id, nodeId: input.nodeId, attemptId: attempt.id } : undefined;
    if (input[confirmedSteer] === true || (input.status === "completed" && pending?.attemptId === attempt.id &&
        pending.id === input.id && pending.nodeId === input.nodeId)) {
      state.confirmed = true;
      events.push({ type: "steer-confirmed" });
    }
  }
  // A provider can finish one answer item and start another in the same attempt.
  // Keep the same ordered text for the live stream and the persisted final row.
  const answer = answerText(current.filter(item => item.type === "assistant_message" &&
    item.phase !== "commentary" && item.delivery !== "async" && (!input || item.ordinal > input.ordinal)));
  const prior = state.answer ?? "";
  if (answer.length > prior.length && answer.startsWith(prior)) {
    events.push({ type: "delta", text: answer.slice(prior.length) });
    state.answer = answer;
  }
  const prompt = current.findLast(item => item.status === "waiting" && item.requestId);
  if (prompt && prompt.requestId !== state.waiting) {
    events.push({ type: "waiting", text: prompt.questions?.[0]?.question ?? prompt.title ?? "" });
  }
  state.waiting = prompt?.requestId;
  const terminal = settled.has(run.status);
  if (!terminal || (attempt && run.status !== "rolled_back" && attempt.status !== run.status)) return events;
  if (run.status === "completed") {
    events.push({ type: "done", text: answer });
  } else if (run.status === "failed") {
    const error = current.findLast(item => item.type === "error");
    events.push({ type: "error", text: error?.failure?.message ?? error?.title ?? "T3 run failed" });
  } else {
    events.push({ type: "interrupted", text: "" });
  }
  if (Number.isFinite(usage?.inputTokens) && Number.isFinite(usage.outputTokens)) {
    events.at(-1).usage = { input: usage.inputTokens, output: usage.outputTokens, cachedInput: usage.cachedInputTokens };
  }
  state.finished = true;
  return events;
}
