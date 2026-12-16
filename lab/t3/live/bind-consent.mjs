import { isDeepStrictEqual } from "node:util";

import { answered } from "../compare/native-approval.ts";
import { refusedCommand } from "../runtime/refusal.mjs";
import { createConsent } from "./consent.mjs";
import { activeSnapshot, scopeFor, validId } from "./route.mjs";

// Recheck ownership after opening the control socket.
export async function dispatch(socket, payload, current) {
  const result = Promise.withResolvers();
  const timeout = AbortSignal.timeout(15000);
  const fail = () => result.reject(new Error("T3 approval unavailable"));
  timeout.addEventListener("abort", fail);
  socket.onclose = socket.onerror = fail;
  socket.binaryType = "arraybuffer";
  socket.onopen = () => {
    try {
      if (timeout.aborted || !current()) return fail();
      socket.send(JSON.stringify({ _tag: "Request", id: payload.commandId,
        tag: "orchestration.dispatchCommand", payload, headers: [] }));
    } catch {
      fail();
    }
  };
  socket.onmessage = ({ data }) => {
    try {
      const frame = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString());
      const sequence = frame.exit?.value?.sequence;
      if (frame.requestId !== payload.commandId) return;
      // Auto sends share this socket with approvals. Preserve a definite rejection for the send ledger.
      if (payload.type === "message.dispatch" && frame._tag === "Exit" && frame.exit?._tag === "Failure") {
        return result.reject(refusedCommand(payload.type, frame.exit));
      }
      if (frame._tag !== "Exit" || frame.exit?._tag !== "Success" ||
          !Number.isSafeInteger(sequence) || sequence < 0) return fail();
      result.resolve(sequence);
    } catch {
      fail();
    }
  };
  try {
    return await result.promise;
  } finally {
    timeout.removeEventListener("abort", fail);
    socket.close();
  }
}

export function bindConsent(thread, server, publish, ready) {
  const pending = new Map();
  const claimed = new WeakSet();
  const deciding = new Map();
  const consent = createConsent({
    publish(event, owner) {
      const state = thread.runs.get(owner.runId);
      const scope = pending.get(event.requestId) ??
        Object.freeze({ ...scopeFor(thread, state), requesterId: owner.requesterId });
      if (event.type === "request.opened") pending.set(event.requestId, scope);
      else pending.delete(event.requestId);
      publish?.(event, scope);
    },
    command(payload) {
      return send(payload, pending.get(payload.requestId));
    },
  });

  async function send(payload, target) {
    const sequence = await server.control(socket => dispatch(socket, payload, () =>
      current(target, payload.requestId, payload.decision, payload.answers)));
    await thread.projection.through(sequence);
    ready();
    return sequence;
  }

  function current(target, requestId, decision = undefined, answers = undefined) {
    ready();
    if (thread.steering || !target || !isDeepStrictEqual(target, pending.get(requestId))) return false;
    const state = thread.runs.get(target.runId);
    if (!state || state.stopping || state.finished || state.requesterId !== target.requesterId ||
        !isDeepStrictEqual(target, { ...scopeFor(thread, state), requesterId: state.requesterId })) return false;
    const snapshot = thread.projection.read(target.runId);
    return snapshot && activeSnapshot(state, snapshot)?.items.some(item =>
      item.requestId === requestId && item.status === "waiting" && item.providerTurnId === snapshot.attempt.providerTurnId &&
      (item.type === "user_input_request" ? answered(item.questions, answers)
        : item.type === "approval_request" && answers === undefined && (decision === undefined || item.options === undefined ||
          (Array.isArray(item.options) && item.options.some(option => option?.decision === decision)))));
  }

  function finish(state) {
    if (!state?.consentOwner) return;
    for (const [target, reject] of deciding) {
      if (target.runId === state.runId) reject(new Error("T3 approval unavailable"));
    }
    consent.finish(state.consentOwner);
  }

  function observe(state, snapshot) {
    if (!validId(state.requesterId) || !snapshot || state.finished || state.stopping) return finish(state);
    const { run, attempt } = snapshot;
    if (state.instanceId !== run.providerInstanceId || attempt.providerInstanceId !== state.instanceId ||
        !validId(attempt.providerTurnId) || (attempt.startedModes &&
          attempt.startedModes.runtimeMode !== (state.runtimeMode ?? "approval-required"))) return finish(state);
    const prior = state.consentOwner;
    if (prior && (prior.attemptId !== state.attemptId || prior.attemptOrdinal !== state.ordinal)) finish(state);
    state.consentOwner = { threadId: thread.id, runId: state.runId,
      attemptId: state.attemptId, attemptOrdinal: state.ordinal, requesterId: state.requesterId };
    consent.observe(snapshot, state.consentOwner);
  }

  async function respond(target, decision) {
    if (!current(target, decision?.requestId)) return "unavailable";
    return consent.respond(thread.runs.get(target.runId).consentOwner, decision);
  }

  // Chat owns the prompt and decision. Use the local consent observer only to track outstanding requests.
  async function approve(payload, scope) {
    const { type, commandId, threadId, requestId, decision, answers } = payload ?? {};
    const command = answers === undefined ? { type, commandId, threadId, requestId, decision }
      : { type, commandId, threadId, requestId, answers: structuredClone(answers) };
    const target = pending.get(requestId);
    if (type !== "runtime-request.respond" || !validId(commandId) || threadId !== thread.id ||
        (answers === undefined && decision !== "accept" && decision !== "decline") || !isDeepStrictEqual(command, payload) ||
        !target || claimed.has(target) || !Object.keys(target).every(key => scope[key] === target[key]) ||
        scope.providerInstanceId !== thread.runs.get(target.runId)?.instanceId ||
        !current(target, requestId, decision, answers)) throw new Error("T3 approval unavailable");
    claimed.add(target);
    const revoked = Promise.withResolvers();
    deciding.set(target, revoked.reject);
    try {
      return await Promise.race([revoked.promise, send(command, target)]);
    } finally {
      deciding.delete(target);
    }
  }

  return { observe, finish, ...(publish ? { respond } : { approve }) };
}
