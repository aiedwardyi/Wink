import { randomUUID } from "node:crypto";

import { bindConsent, dispatch as dispatchCommand } from "./live/bind-consent.mjs";
import { activeSnapshot, prepareMessage, receipt, restore, sameSelection, scopeFor, select,
  validateLive, validId } from "./live/route.mjs";
import { stopForChat, withCommands } from "./runtime/control.mjs";
import { startServer } from "./runtime/host.mjs";
import { observe } from "./runtime/projection.mjs";
import { session } from "./runtime/session.mjs";
import { subscribe } from "./runtime/subscribe.mjs";

function check({ threadId, messageId, text, engine, model, mode, effort }, live) {
  for (const [name, value] of Object.entries({ threadId, messageId, text, model })) {
    if (typeof value !== "string" || !value.length) throw new TypeError("Invalid " + name);
  }
  if (!text.trim()) throw new TypeError("Empty text");
  if (mode !== "queue" && mode !== "steer") throw new Error("Unsupported mode");
  if (live) {
    if (!validId(engine) || (effort !== undefined && !validId(effort))) throw new TypeError("Invalid live selection");
    return;
  }
  if (engine !== "codex" && engine !== "acp") throw new Error("Unsupported trial engine");
  const models = engine === "codex" ? ["gpt-5.4", "gpt-5.5"] : ["scripted"];
  if (!models.includes(model)) throw new Error("Unsupported trial model");
}

export async function openT3({ root, onEvent, browser = false, live = undefined }) {
  if (typeof onEvent !== "function") throw new TypeError("Expected onEvent");
  if (live !== undefined) {
    validateLive(live);
    if (live.startServer === startServer) throw new Error("Scripted host is unavailable in live mode");
  }
  /** @type {Awaited<ReturnType<typeof startServer>>} */
  const server = live ? await live.startServer(root, { browser, provider: live.provider })
    : await startServer(root, { browser });
  const threads = new Map();
  const owners = new Map();
  const directConsent = live?.onConsent && typeof server.control === "function";
  const chatConsent = live?.onProjection && !live.onConsent && typeof server.control === "function";
  let tools, streams, projectId, closing;
  let exited = false;

  function ready() {
    if (closing || exited) throw new Error("T3 session closed");
  }

  async function shutdown() {
    for (const thread of threads.values()) {
      for (const state of thread.runs.values()) thread.consent?.finish(state);
    }
    await Promise.allSettled([...threads.values()].map(thread => thread.pending));
    streams?.close();
    try {
      await tools?.close();
    } finally {
      await server.close();
    }
  }

  async function close() {
    return closing ??= shutdown();
  }

  function publish(thread, error) {
    if (closing || (thread.steering && !error)) return;
    for (const [runId, state] of thread.runs) {
      const snapshot = thread.projection?.read(runId);
      if (!snapshot && !error) {
        if (chatConsent) thread.consent.finish(state);
        continue;
      }
      const events = error ? [{ type: "error", text: error.message, connectionLost: true }] : observe(state, snapshot);
      const active = !error && (live?.onProjection || thread.consent) && activeSnapshot(state, snapshot);
      thread.consent?.observe(state, active);
      if (state.finished || error) thread.runs.delete(runId);
      if (active) live.onProjection?.(active, scopeFor(thread, state));
      for (const event of events) {
        onEvent({ threadId: thread.winkId, messageId: state.winkId, runId,
          attemptId: state.attemptId, attemptOrdinal: state.ordinal, ...event });
      }
    }
  }

  function failed(error) {
    if (closing || exited) return;
    exited = true;
    try {
      for (const thread of threads.values()) publish(thread, error);
    } finally {
      // Losing the subscription must not leave a provider running with no usable Stop.
      // The bridge still awaits this same shutdown promise and reports any close failure.
      void close().catch(() => {});
    }
  }

  async function launch(clientRequestId, modelSelection) {
    const created = await tools.call("t3_thread_launch", {
      projectId, clientRequestId, title: live?.title ?? "Trial", generateTitle: false,
      runtimeMode: "approval-required", workspaceStrategy: { type: "root" }, modelSelection,
    });
    if (!validId(created.threadId) || created.projectId !== projectId ||
        !sameSelection(created.modelSelection, modelSelection, Boolean(live))) {
      throw new Error("Unexpected T3 selection");
    }
    return created.threadId;
  }

  function getThread(threadId) {
    if (!threads.has(threadId)) {
      const thread = {
        winkId: threadId, key: randomUUID(), runs: new Map(), receipts: new Map(), pending: Promise.resolve(),
      };
      if (directConsent || chatConsent) {
        thread.consent = bindConsent(thread, server, live.onConsent, ready);
      }
      threads.set(threadId, thread);
    }
    return threads.get(threadId);
  }

  function scope(threadId, runId) {
    ready();
    const thread = threads.get(threadId);
    if (!thread?.id) return;
    if (runId === undefined) return thread.scope;
    const state = thread.runs.get(runId);
    if (state) return scopeFor(thread, state);
  }

  function claim(thread, id) {
    if (!validId(id) || (owners.has(id) && owners.get(id) !== thread)) {
      throw new Error("Unexpected T3 thread owner");
    }
    owners.set(id, thread);
    return Object.freeze({ threadId: thread.winkId, projectId, t3ThreadId: id });
  }

  async function reconnect(thread) {
    if (thread.id || !live?.resume) return;
    const mapping = await live.resume.registry.lookup(thread.winkId);
    if (mapping == null) {
      // A lost registry cannot authorize a second launch for a previously bound receipt.
      if (live.receipts.hasBinding?.(thread.winkId)) throw new Error("Missing T3 receipt mapping");
      return;
    }
    if (mapping.threadId !== thread.winkId || mapping.projectId !== projectId) {
      throw new Error("Unexpected T3 resume scope");
    }
    const route = claim(thread, mapping.t3ThreadId);
    const restored = await restore(live.resume, route, tools, streams, () => publish(thread), live);
    const runs = live.receipts.accepted?.(route) ?? new Map();
    for (const [runId, state] of runs) {
      const snapshot = restored.projection.read(runId);
      const run = snapshot?.run;
      if (!run || run.threadId !== route.t3ThreadId || run.id !== runId) {
        throw new Error("Missing accepted T3 run");
      }
      // Prime the stream cursor without playing historical text through onEvent again.
      observe(state, snapshot);
      if (run.userMessageId !== state.messageId && !state.owner) throw new Error("Unexpected resumed T3 input");
      if (!["starting", "running", "waiting", "queued", "preparing"].includes(run.status)) {
        runs.delete(runId);
      }
    }
    ready();
    await live.resume.onResume?.(restored.projection, route);
    ready();
    Object.assign(thread, restored, { scope: route, id: route.t3ThreadId, runs });
    publish(thread);
  }

  async function resume(threadId) {
    ready();
    if (!validId(threadId)) throw new TypeError("Invalid threadId");
    const thread = getThread(threadId);
    const result = thread.pending.then(async () => {
      ready();
      await reconnect(thread);
      return scope(threadId);
    });
    thread.pending = result.catch(() => {});
    return result;
  }

  async function dispatch(thread, request, clientRequestId, requesterId) {
    ready();
    const { threadId, messageId, engine, model, mode, effort } = request;
    const modelSelection = live ? await select(live, { instanceId: engine, model, effort })
      : { instanceId: engine, model };
    await reconnect(thread);
    if (mode === "steer" && (!thread.id || !sameSelection(thread.selection, modelSelection))) {
      throw new Error("Cannot steer without a matching T3 selection");
    }
    const message = live ? await prepareMessage(live, request) : request.text;
    if (live) {
      const reserved = await live.receipts.reserve(request);
      if (!validId(reserved?.key)) throw new Error("Invalid T3 reservation");
      if (reserved.state === "accepted") return receipt(reserved.receipt);
      if (reserved.state !== "new") throw new Error("T3 delivery uncertain");
      clientRequestId = reserved.key;
    }
    ready();
    const rights = live?.rights?.(messageId, engine);
    const runtimeMode = rights?.runtimeMode ?? "approval-required";
    if (!thread.id) {
      const id = await launch(thread.key, modelSelection);
      const route = claim(thread, id);
      if (live?.resume) {
        await live.resume.registry.bind(route);
        // Pin the generation and cursor before the first send, including a cold first reconnect.
        const restored = await restore(live.resume, route, tools, streams, () => publish(thread), live);
        if (!sameSelection(restored.selection, modelSelection)) throw new Error("Unexpected T3 launch selection");
        thread.projection = restored.projection;
        thread.runtimeMode = restored.runtimeMode;
        thread.modeChange = restored.modeChange;
      } else {
        thread.projection = await streams.watch(id, () => publish(thread));
      }
      thread.scope = route;
      thread.id = id;
    } else if (!sameSelection(thread.selection, modelSelection)) {
      // A lost configure reply leaves the old selection unconfirmed.
      thread.selection = undefined;
      const result = await tools.call("t3_thread_configure", { threadId: thread.id, modelSelection });
      if (live && !Number.isSafeInteger(result.sequence)) throw new Error("Unexpected T3 configure result");
    }
    thread.selection = modelSelection;
    if (rights) await setMode(thread, runtimeMode);
    live?.onThread?.(thread.scope, rights);
    ready();
    const sent = runtimeMode !== "approval-required"
      ? await ownerMessage(thread, clientRequestId, message, mode, modelSelection, runtimeMode)
      : await tools.call("t3_thread_send", { threadId: thread.id, message, mode, clientRequestId });
    if (!validId(sent.messageId) || sent.threadId !== thread.id) throw new Error("Unexpected T3 send result");
    const result = receipt(sent);
    const { runId, delivery } = result;
    const previous = thread.runs.get(runId);
    // Keep Stop available immediately, but bind approval authority only after the receipt is durable.
    const state = { threadId: thread.id, runId, delivery, messageId: sent.messageId, winkId: messageId,
      attemptId: previous?.attemptId, ordinal: previous?.ordinal, instanceId: engine, runtimeMode };
    thread.runs.set(runId, state);
    if (live) await live.receipts.accept(threadId, messageId, clientRequestId, result,
      { ...thread.scope, t3MessageId: sent.messageId });
    ready();
    state.requesterId = requesterId;
    return result;
  }

  async function setMode(thread, runtimeMode) {
    if (thread.runtimeMode === runtimeMode) return;
    thread.runtimeMode = undefined;
    thread.modeChange.expected = runtimeMode;
    try {
      const sequence = await server.control(socket => dispatchCommand(socket, {
        type: "thread.runtime-mode.set", commandId: randomUUID(), threadId: thread.id, runtimeMode,
      }, () => !closing && !exited));
      await thread.projection.through(sequence);
      if (thread.modeChange.expected) throw new Error("Unexpected T3 mode");
      thread.runtimeMode = runtimeMode;
      for (const state of thread.runs.values()) {
        if (state.delivery === "queued" && !state.attemptId) state.runtimeMode = runtimeMode;
      }
    } finally {
      delete thread.modeChange.expected;
    }
  }

  // T3 starts queued messages itself, using the thread mode at pickup.
  function refreshRights(threadId) {
    const thread = threads.get(threadId);
    if (!thread || !live?.rights) return;
    const result = thread.pending.then(async () => {
      const next = [...thread.runs.values()].find(state => state.delivery === "queued" && !state.attemptId);
      if (next) await setMode(thread, live.rights(next.winkId, next.instanceId).runtimeMode);
    });
    thread.pending = result.catch(failed);
    return result;
  }

  // Auto uses the native client command. The MCP caller stays at approval-required.
  async function ownerMessage(thread, id, text, mode, modelSelection, runtimeMode) {
    const messageId = "wink:" + id;
    const sequence = await server.control(socket => dispatchCommand(socket, {
      type: "message.dispatch", threadId: thread.id, commandId: id, messageId, text,
      createdBy: "user", creationSource: "web", attachments: [], modelSelection,
      ...(mode === "queue" ? { dispatchMode: { type: "queue_after_active" } } :
        { dispatchMode: { type: "start_immediately" }, deliveryIntent: "steer" }),
    }, () => !closing && !exited && thread.runtimeMode === runtimeMode));
    await thread.projection.through(sequence);
    return thread.projection.deliveryFor(messageId);
  }

  async function send(request, requesterId = undefined) {
    ready();
    check(request, live);
    const { threadId, messageId, text, engine, model, mode, effort } = request;
    const thread = getThread(threadId);
    if (mode === "steer" && !thread.id && !live?.resume) throw new Error("No T3 run to steer");
    const input = Object.freeze({ threadId, messageId, text, engine, model, mode,
      ...(live && effort !== undefined && { effort }) });
    const signature = JSON.stringify([text, engine, model, mode, input.effort]);
    const prior = thread.receipts.get(messageId);
    if (prior && prior.signature !== signature) throw new Error("Conflicting messageId");
    if (prior?.promise) return prior.promise;
    const entry = prior ?? { signature, key: live ? undefined : randomUUID() };
    // Serialize only the configure/send RPCs. T3 owns the turn queue.
    entry.promise = thread.pending.then(async () => {
      thread.steering = mode === "steer";
      try {
        return await dispatch(thread, input, entry.key, requesterId);
      } finally {
        thread.steering = false;
        publish(thread);
      }
    });
    thread.receipts.set(messageId, entry);
    thread.pending = entry.promise.catch(() => {
      if (live) thread.receipts.delete(messageId);
      else entry.promise = undefined;
    });
    return entry.promise;
  }

  async function respond(target, decision) {
    ready();
    const thread = threads.get(target?.threadId);
    return thread?.consent?.respond(target, decision) ?? "unavailable";
  }

  async function approve(payload, target) {
    ready();
    const thread = threads.get(target?.threadId);
    if (!thread?.consent) throw new Error("T3 approval unavailable");
    return thread.consent.approve(payload, target);
  }

  async function stop(target) {
    const { threadId, runId, pending } = target;
    ready();
    const thread = threads.get(threadId);
    const state = thread?.runs.get(runId);
    if (!state) throw new Error("Unknown or finished T3 run");
    if (thread.consent && (!pending || state.winkId === target.messageId)) {
      state.stopping = true;
      thread.consent.finish(state);
    }
    if (pending) {
      return server.control(socket => withCommands(socket, command =>
        stopForChat(thread, target, pending, command)));
    }
    const result = await tools.call("t3_thread_interrupt", {
      threadId: thread.id, runId, clientRequestId: randomUUID(),
    });
    if (result.runId !== runId || result.status !== "interrupt_requested") {
      throw new Error("T3 did not interrupt the requested run");
    }
  }

  try {
    server.closed.then(() => failed(new Error("T3 server exited")));
    tools = await session(server);
    const findProject = async () => (await tools.call("t3_project_list", {})).projects.find(entry => entry.workspaceRoot === server.cwd);
    let project = await findProject();
    if (!project && live && server.addProject) {
      await server.addProject(server.cwd);
      project = await findProject();
    }
    if (!validId(project?.id)) throw new Error("Missing isolated T3 project");
    projectId = project.id;
    streams = await subscribe(server, failed);
    const runtime = { send, stop, close, ...(live && { scope }), ...(live?.rights && { refreshRights }), ...(live?.resume && { resume }),
      ...(directConsent && { respond }), ...(chatConsent && { approve }) };
    if (!server.access) return runtime;
    if (browser !== true) throw new Error("Unexpected T3 browser access");
    await server.access.session();
    const modelSelection = live ? await select(live, {
      instanceId: live.provider.instanceId ?? "codex", model: live.provider.model, effort: live.provider.effort,
    }) : { instanceId: "codex", model: "gpt-5.4" };
    const threadId = await launch(randomUUID(), modelSelection);
    owners.set(threadId, server.access);
    const history = async (id, query) => {
      ready();
      if (id !== threadId || owners.get(id) !== server.access) throw new Error("Unassigned history");
      return server.access.history(id, query);
    };
    return { ...runtime, inner: { ...server.access, history, threadId } };
  } catch (error) {
    await close();
    throw error;
  }
}
