import { randomUUID } from "node:crypto";

import { answered } from "../compare/native-approval.ts";

const kinds = new Set(["command", "file-read", "file-change", "mcp-elicitation", "permission"]);
const validId = value => typeof value === "string" && value.trim().length > 0;
const key = scope => JSON.stringify([scope.threadId, scope.runId]);
const attemptKey = scope => JSON.stringify([scope.threadId, scope.runId, scope.attemptId, scope.requesterId]);

function valid(scope) {
  return scope && [scope.threadId, scope.runId, scope.attemptId, scope.requesterId].every(validId);
}

function owns(state, scope) {
  return state?.owner.attemptId === scope.attemptId && state.owner.requesterId === scope.requesterId;
}

// Wink shows several questions as one card with the first question's choices and one answer.
function questions(item) {
  const list = item.questions;
  if (!Array.isArray(list) || !list.length || new Set(list.map(question => question?.id)).size !== list.length ||
      !list.every(question => validId(question?.id) && validId(question.question ?? question.header) &&
        (question.options === undefined || (Array.isArray(question.options) &&
          question.options.every(option => validId(option?.label)))))) return undefined;
  return list;
}

function prompt(item) {
  if (item.type === "user_input_request") return item.questions?.map(question => question.question ?? question.header).join(" · ");
  const summary = [item.appName, item.title, item.prompt, item.reason].filter(validId).join("\n");
  return summary || item.requestKind;
}

function offered(item, decision) {
  return item.options === undefined ||
    (Array.isArray(item.options) && item.options.some(option => option?.decision === decision));
}

// One instance per isolated session. The host supplies native threadId, runId, attemptId
// and the authenticated initiating device's requesterId. Modes never authorize a response.
export function createConsent({ command, publish }) {
  const runs = new Map();
  const finished = new Set();
  const seen = new Map();

  function emit(ask, event) {
    const { threadId, runId } = ask.owner;
    publish({
      eventId: randomUUID(), provider: "t3", createdAt: new Date().toISOString(),
      threadId, turnId: runId, itemId: ask.itemId, requestId: ask.requestId, ...event,
    }, ask.owner);
  }

  function settle(state, ask, confirmed = false) {
    if (!state.pending.delete(ask.requestId)) return;
    const behavior = confirmed ? ask.behavior : "deny";
    ask.closed?.resolve();
    emit(ask, { type: "request.resolved", behavior, source: confirmed ? "user" : "unavailable" });
  }

  function finish(scope) {
    if (!valid(scope)) return;
    finished.add(attemptKey(scope));
    const state = runs.get(key(scope));
    if (!owns(state, scope)) return;
    for (const ask of state.pending.values()) settle(state, ask);
  }

  function observe(snapshot, scope) {
    if (!valid(scope) || finished.has(attemptKey(scope))) return;
    const { threadId, runId, attemptId, requesterId } = scope;
    const { run, attempt, items } = snapshot ?? {};
    if (run?.threadId !== threadId || run.id !== runId) return;
    let state = runs.get(key(scope));
    if (state && state.owner.requesterId !== requesterId) return;
    if (!attempt || run.activeAttemptId !== attemptId || attempt.id !== attemptId || attempt.runId !== runId ||
        !Number.isSafeInteger(attempt.attemptOrdinal) || attempt.attemptOrdinal < 1 ||
        !validId(run.rootNodeId) || attempt.rootNodeId !== run.rootNodeId) {
      // The run update can arrive before the new attempt row.
      if (state && run.activeAttemptId !== state.owner.attemptId) finish(state.owner);
      if (owns(state, scope) || ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status)) {
        finish(scope);
      }
      return;
    }
    // A restart retires the old prompts before its provider starts.
    if (!state || attempt.attemptOrdinal > state.ordinal) {
      if (state) finish(state.owner);
      state = {
        owner: Object.freeze({ threadId, runId, attemptId, requesterId }),
        ordinal: attempt.attemptOrdinal, root: run.rootNodeId,
        pending: new Map(),
      };
      runs.set(key(scope), state);
    }
    if (!owns(state, scope) || state.ordinal !== attempt.attemptOrdinal) return;
    if (state.root !== run.rootNodeId || !Array.isArray(items) ||
        !["starting", "running", "waiting"].includes(run.status) ||
        !["pending", "running"].includes(attempt.status)) return finish(scope);
    if (attempt.status === "pending" || run.status === "starting") {
      if (state.pending.size) finish(scope);
      return;
    }

    const current = new Map();
    for (const item of items) {
      if ((item.type !== "approval_request" && item.type !== "user_input_request") || item.threadId !== threadId || item.runId !== runId ||
          item.rootNodeId !== state.root || !validId(item.requestId) || !validId(item.id) ||
          (attempt.providerTurnId != null && attempt.providerTurnId !== item.providerTurnId)) continue;
      current.set(item.requestId, current.has(item.requestId) ? null : item);
    }

    for (const ask of state.pending.values()) {
      const item = current.get(ask.requestId);
      if (item?.id !== ask.itemId || item.nodeId !== ask.nodeId || item.requestKind !== ask.tool ||
          item.type !== ask.type || JSON.stringify(item.questions) !== ask.questions ||
          prompt(item) !== ask.summary || item.providerTurnId !== ask.providerTurnId ||
          offered(item, "accept") !== ask.allow || offered(item, "decline") !== ask.deny) {
        settle(state, ask);
      } else if (ask.behavior && item.status === (ask.behavior === "deny" && !ask.list ? "cancelled" : "completed")) {
        ask.projected = true;
      } else if (item.status !== "waiting" || ask.projected) {
        settle(state, ask);
      }
    }

    for (const [requestId, item] of current) {
      if (finished.has(attemptKey(state.owner))) return;
      // T3 addresses a response by thread and request only. Never rebind that pair.
      const address = JSON.stringify([threadId, requestId]);
      const prior = seen.get(address);
      if (prior) {
        const other = prior.pending.get(requestId);
        if (prior !== state && other) settle(prior, other);
        continue;
      }
      seen.set(address, state);
      const list = item?.type === "user_input_request" ? questions(item) : undefined;
      if (item?.status !== "waiting" || !(item.type === "user_input_request" ? list : kinds.has(item.requestKind))) continue;
      const ask = {
        owner: state.owner, requestId, itemId: item.id, nodeId: item.nodeId, providerTurnId: item.providerTurnId,
        tool: item.requestKind, summary: prompt(item), allow: offered(item, "accept"), deny: offered(item, "decline"),
        type: item.type, questions: JSON.stringify(item.questions), list,
      };
      state.pending.set(requestId, ask);
      emit(ask, list
        ? { type: "request.opened", requestType: "question", summary: ask.summary,
          choices: (list[0].options ?? []).slice(0, 5).map(option => option.label) }
        : { type: "request.opened", requestType: "permission", tool: ask.tool, summary: ask.summary });
    }
  }

  async function respond(scope, decision) {
    if (!valid(scope) || !decision || !Object.hasOwn(decision, "requestId") || !Object.hasOwn(decision, "behavior")) {
      return "unavailable";
    }
    const { requestId, behavior, message } = decision;
    const state = runs.get(key(scope));
    if (!owns(state, scope) || finished.has(attemptKey(scope))) return "unavailable";
    const ask = state.pending.get(requestId);
    const size = Object.keys(decision).length;
    const answers = ask?.list && size === 3 && Object.hasOwn(decision, "message") &&
      (behavior === "answer" || behavior === "deny") ? Object.fromEntries(ask.list.map(({ id }) => [id, message])) : undefined;
    if (!ask || ask.behavior || (ask.list ? !answered(ask.list, answers)
      : size !== 2 || (behavior !== "allow" && behavior !== "deny") || !ask[behavior])) return "unavailable";

    ask.behavior = behavior;
    ask.closed = Promise.withResolvers();
    let sequence;
    try {
      // The host waits through the dispatch sequence and observes the projection before returning it.
      sequence = await Promise.race([ask.closed.promise, command({
        type: "runtime-request.respond", commandId: randomUUID(),
        threadId: ask.owner.threadId, requestId,
        ...(answers ? { answers } : { decision: behavior === "allow" ? "accept" : "decline" }),
      })]);
    } catch {
      // A lost receipt cannot establish who answered.
    }
    if (!state.pending.has(requestId)) return "unavailable";
    const confirmed = Number.isSafeInteger(sequence) && sequence >= 0 && ask.projected === true;
    settle(state, ask, confirmed);
    if (!confirmed) return "unavailable";
    return { allow: "allowed-once", answer: "answered", deny: "rejected" }[behavior];
  }

  return { observe, respond, finish };
}