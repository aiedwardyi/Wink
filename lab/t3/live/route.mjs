import { isDeepStrictEqual } from "node:util";

export function validateLive(live) {
  if (!live?.provider || typeof live.provider !== "object" ||
      typeof live.startServer !== "function" || typeof live.select !== "function" ||
      typeof live.receipts?.reserve !== "function" || typeof live.receipts.accept !== "function") {
    throw new TypeError("Invalid live T3 dependencies");
  }
  if (live.resume !== undefined && (typeof live.resume?.registry?.lookup !== "function" ||
      typeof live.resume.registry.bind !== "function" || typeof live.resume.resumeThread !== "function")) {
    throw new TypeError("Invalid live resume dependencies");
  }
  for (const callback of [live.prepare, live.onProjection, live.onConsent, live.resume?.onResume]) {
    if (callback !== undefined && typeof callback !== "function") throw new TypeError("Invalid live callback");
  }
}

export function validId(id) {
  return typeof id === "string" && id.trim().length > 0;
}

export async function select(live, { instanceId, model, effort }) {
  if (!validId(instanceId) || !validId(model) || (effort !== undefined && !validId(effort))) {
    throw new TypeError("Invalid live selection");
  }
  const selection = await live.select({ instanceId, model, effort });
  if (selection?.instanceId !== instanceId || selection.model !== model) {
    throw new Error("Unexpected live model selection");
  }
  return structuredClone(selection);
}

// MCP accepts both the option map and T3's canonical list.
function options({ options }) {
  return Array.isArray(options) ? Object.fromEntries(options.map(({ id, value }) => [id, value])) : options ?? {};
}

export function sameSelection(actual, expected, checkOptions = true) {
  return actual?.instanceId === expected.instanceId && actual.model === expected.model &&
    (!checkOptions || isDeepStrictEqual(options(actual), options(expected)));
}

export async function prepareMessage(live, request) {
  if (!live.prepare) return request.text;
  const { instructions, text } = await live.prepare(request);
  if (!validId(text) || (instructions !== undefined && typeof instructions !== "string")) {
    throw new TypeError("Invalid prepared message");
  }
  return instructions ? instructions + "\n\n" + text : text;
}

export function receipt({ runId, delivery }) {
  if (!validId(runId) || !["started", "queued", "steered", "restarted"].includes(delivery)) {
    throw new Error("Unexpected T3 send result");
  }
  return Object.freeze({ runId, delivery });
}

/** @typedef {{threadId: string, projectId: string, t3ThreadId: string}} ThreadScope */
/** @typedef {{read: (runId: string) => object | undefined, through: (sequence: number) => Promise<void>}} Projection */
/** @typedef {(projection: Projection, scope: ThreadScope) => void | Promise<void>} OnResume */

export function scopeFor(thread, state) {
  return Object.freeze({ ...thread.scope, messageId: state.winkId, t3MessageId: state.messageId,
    runId: state.runId, attemptId: state.attemptId, attemptOrdinal: state.ordinal });
}

export function activeSnapshot(state, { run, attempt, items }) {
  // Only observe() can confirm a terminal after the active attempt catches up.
  if (!state.finished && !["starting", "running", "waiting"].includes(run.status)) return;
  if (!attempt || !validId(state.attemptId) || state.attemptId !== attempt.id ||
      !Number.isSafeInteger(state.ordinal) || state.ordinal < 1 || !validId(run.rootNodeId) ||
      run.activeAttemptId !== attempt.id || attempt.runId !== state.runId ||
      attempt.attemptOrdinal !== state.ordinal || attempt.status === "superseded" ||
      run.threadId !== state.threadId || run.id !== state.runId || run.userMessageId !== state.owner ||
      attempt.rootNodeId !== run.rootNodeId || !validId(state.owner)) return;
  if (state.messageId !== state.owner && !items.some(item => item.rootNodeId === run.rootNodeId &&
      item.type === "user_message" && item.inputIntent === "steer" && item.messageId === state.messageId)) return;
  return structuredClone({ run, attempt, items: items.filter(item => item.rootNodeId === run.rootNodeId) });
}

/**
 * @param {{registry: object, resumeThread: Function, onResume?: OnResume}} resume
 * @param {ThreadScope} scope
 * @param {boolean} [moving] The thread can hold waiting messages that change its model at any moment.
 *   Its selection then stays unknown and the next message names its own.
 */
export async function restore({ registry, resumeThread }, scope, tools, streams, onChange, live, moving = false) {
  const { threadId, projectId, t3ThreadId } = scope;
  const { thread } = await tools.call("t3_thread_read", { threadId: t3ThreadId, limit: 1 });
  if (thread?.threadId !== t3ThreadId || thread.projectId !== projectId ||
      !(thread.runtimeMode === "approval-required" ||
        (live.rights && ["auto-accept-edits", "auto", "full-access"].includes(thread.runtimeMode))) ||
      thread.archived !== false || thread.readOnly !== undefined || typeof thread.createdAt !== "string" ||
      !Number.isFinite(Date.parse(thread.createdAt)) || !(thread.latestRunId === null || validId(thread.latestRunId))) {
    throw new Error("Unexpected T3 resume target");
  }
  const current = await tools.call("t3_thread_configure", { threadId: t3ThreadId });
  const { providerInstanceId: instanceId, model, createdAt, latestRunId, runtimeMode } = thread;
  const selection = current.modelSelection;
  if (current.threadId !== t3ThreadId || current.runtimeMode !== runtimeMode || !selection ||
      (!moving && (selection.instanceId !== instanceId || selection.model !== model)) ||
      (selection.options !== undefined && (!selection.options || typeof selection.options !== "object")) ||
      (!live.resume.canSelect && Array.isArray(selection.options) && selection.options.length > 1)) {
    throw new Error("Unexpected resumed T3 selection");
  }
  // Multiple saved settings don't identify a single effort. Let the next send name its choice.
  let expected;
  if (!live.resume.canSelect || Object.keys(selection.options ?? {}).length <= 1) {
    const [effort] = Object.values(options(selection));
    const pick = { instanceId: selection.instanceId, model: selection.model, effort };
    if (live.resume.canSelect?.(pick.instanceId, pick.model, effort) !== false) {
      expected = await select(live, pick);
      if (!sameSelection(selection, expected)) throw new Error("Unexpected resumed T3 options");
    }
  }
  const modeChange = live.rights ? {} : undefined;
  const validate = mapping => {
    if (mapping?.threadId !== threadId || mapping.projectId !== projectId || mapping.t3ThreadId !== t3ThreadId) {
      throw new Error("Unexpected T3 resume mapping");
    }
    return { threadId: t3ThreadId, projectId, createdAt, latestRunId, runtimeMode, modeChange };
  };
  const result = await resumeThread({ threadId, projectId, registry, streams, onChange, validate });
  if (result?.threadId !== threadId || result.projectId !== projectId || result.t3ThreadId !== t3ThreadId ||
      typeof result.projection?.read !== "function" ||
      typeof result.projection.through !== "function") throw new Error("Invalid resumed T3 projection");
  // A second client can reconfigure the thread while the snapshot is in flight.
  const confirmed = await tools.call("t3_thread_configure", { threadId: t3ThreadId });
  const changed = !isDeepStrictEqual(confirmed, current);
  if (changed && !moving) throw new Error("T3 selection changed during resume");
  return { projection: result.projection, selection: changed ? undefined : expected, runtimeMode, modeChange };
}
