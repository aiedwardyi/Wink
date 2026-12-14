import { isDeepStrictEqual } from "node:util";

import { createConsent } from "./consent.mjs";
import { activeSnapshot, scopeFor, validId } from "./route.mjs";

// Only createConsent constructs the payload. Recheck ownership after opening the control socket.
async function dispatch(socket, payload, current) {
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
  const consent = createConsent({
    publish(event, owner) {
      const state = thread.runs.get(owner.runId);
      const scope = pending.get(event.requestId) ??
        Object.freeze({ ...scopeFor(thread, state), requesterId: owner.requesterId });
      if (event.type === "request.opened") pending.set(event.requestId, scope);
      else pending.delete(event.requestId);
      publish(event, scope);
    },
    async command(payload) {
      const target = pending.get(payload.requestId);
      const sequence = await server.control(socket => dispatch(socket, payload, () =>
        current(target, payload.requestId)));
      await thread.projection.through(sequence);
      ready();
      return sequence;
    },
  });

  function current(target, requestId) {
    ready();
    if (thread.steering || !target || !isDeepStrictEqual(target, pending.get(requestId))) return false;
    const state = thread.runs.get(target.runId);
    if (!state || state.requesterId !== target.requesterId ||
        !isDeepStrictEqual(target, { ...scopeFor(thread, state), requesterId: state.requesterId })) return false;
    const snapshot = thread.projection.read(target.runId);
    return snapshot && activeSnapshot(state, snapshot)?.items.some(item =>
      item.type === "approval_request" && item.requestId === requestId && item.status === "waiting");
  }

  function finish(state) {
    if (state?.consentOwner) consent.finish(state.consentOwner);
  }

  function observe(state, snapshot) {
    if (!validId(state.requesterId) || !snapshot || state.finished || state.stopping) return finish(state);
    const { run, attempt } = snapshot;
    if (state.instanceId !== run.providerInstanceId || attempt.providerInstanceId !== state.instanceId ||
        !validId(attempt.providerTurnId) || (attempt.startedModes &&
          attempt.startedModes.runtimeMode !== "approval-required")) return finish(state);
    state.consentOwner = { threadId: thread.id, runId: state.runId,
      attemptId: state.attemptId, requesterId: state.requesterId };
    consent.observe(snapshot, state.consentOwner);
  }

  async function respond(target, decision) {
    if (!current(target, decision?.requestId)) return "unavailable";
    return consent.respond(thread.runs.get(target.runId).consentOwner, decision);
  }

  return { observe, respond, finish };
}
