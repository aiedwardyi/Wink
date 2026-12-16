import { randomUUID } from "node:crypto";

import { bindConsent, dispatch as dispatchCommand } from "./live/bind-consent.mjs";
import { activeSnapshot, prepareMessage, receipt, restore, sameSelection, scopeFor, select,
  validateLive, validId } from "./live/route.mjs";
import { stopForChat, withCommands } from "./runtime/control.mjs";
import { projectFor } from "./runtime/folders.mjs";
import { startServer } from "./runtime/host.mjs";
import { createLink } from "./runtime/link.mjs";
import { observe } from "./runtime/projection.mjs";
import { releaseRefused } from "./runtime/refusal.mjs";
import { hasQueued, isQueued, sendWithModel, steered } from "./runtime/send.mjs";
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
  let server = live ? await live.startServer(root, { browser, provider: live.provider })
    : await startServer(root, { browser });
  const threads = new Map();
  const owners = new Map();
  const directConsent = live?.onConsent && typeof server.control === "function";
  const chatConsent = live?.onProjection && !live.onConsent && typeof server.control === "function";
  let tools, streams, projectId, closing;
  let exited = false;
  // A chat with a saved thread opens its connection again. Without one, a drop still ends the session.
  const link = live?.resume && createLink({ open: connect, lost });

  function ready() {
    if (closing || exited) throw new Error("T3 session closed");
  }

  async function shutdown() {
    link?.stop();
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

  // A page steer can restart the same run with a new primary input.
  function replacedByPage(state, run) {
    return run.id === state.runId && run.threadId === state.threadId &&
      run.userMessageId !== state.messageId && live?.isScreenInput?.(run.userMessageId);
  }

  function publish(thread, error) {
    if (closing || (thread.steering && !error)) return;
    for (const [runId, state] of thread.runs) {
      const snapshot = thread.projection?.read(runId);
      if (error && link && (isQueued(snapshot?.run) || (state.delivery === "queued" && !state.owner))) continue;
      if (!snapshot && !error) {
        if (chatConsent) thread.consent.finish(state);
        continue;
      }
      if (!error && replacedByPage(state, snapshot.run)) {
        thread.runs.delete(runId);
        thread.consent?.finish(state);
        onEvent({ threadId: thread.winkId, messageId: state.winkId, runId, type: "interrupted",
          attemptId: state.attemptId, attemptOrdinal: state.ordinal });
        continue;
      }
      const events = error ? [{ type: "error", text: error.message, connectionLost: true }] : observe(state, snapshot);
      const active = !error && (live?.onProjection || thread.consent) && activeSnapshot(state, snapshot);
      thread.consent?.observe(state, active);
      if (state.finished || error) thread.runs.delete(runId);
      if (error) thread.ended.add(runId);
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

  function lost(error) {
    if (!closing) for (const thread of threads.values()) publish(thread, error);
  }

  /** Repeats a call once when the engine turned its pass away unread. */
  async function call(name, args) {
    try {
      return await tools.call(name, args);
    } catch (error) {
      if (error.status !== 401 || !server.renew) throw error;
      server = { ...server, ...await server.renew() };
      tools = await session(server);
      return tools.call(name, args);
    }
  }

  async function connect(requested) {
    if (projectId) {
      void tools.close().catch(() => {});
      if (server.renew) server = { ...server, ...await server.renew(requested) };
    }
    tools = await session(server);
    const project = await projectFor(tools, server, projectId);
    if (!validId(project?.id)) throw new Error("Missing isolated T3 project");
    projectId = project.id;
    live?.onProject?.(projectId);
    const feed = streams = await subscribe(server, link ? link.dropped : failed);
    try {
      for (const thread of threads.values()) if (thread.id) await rejoin(thread);
    } catch (error) {
      feed.close();
      throw error;
    }
  }

  async function rejoin(thread) {
    const restored = await restore(live.resume, thread.scope, { call }, streams, () => publish(thread), live, true);
    Object.assign(thread, restored);
    await live.resume.onResume?.(thread.projection, thread.scope);
    if (hasQueued(thread)) thread.selection = undefined;
    for (const runId of thread.ended) {
      // The chat already shows this reply as ended, so nothing may keep it running or make the next one wait.
      const { status } = thread.projection.read(runId)?.run ?? {};
      if (status === "queued") {
        await server.control(socket => withCommands(socket, command => command(thread.id, runId, "queued-run.cancel")));
      } else if (["preparing", "starting", "running", "waiting"].includes(status)) {
        await call("t3_thread_interrupt", { threadId: thread.id, runId, clientRequestId: randomUUID() });
      }
      thread.ended.delete(runId);
    }
    publish(thread);
  }

  async function launch(clientRequestId, modelSelection) {
    const created = await call("t3_thread_launch", {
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
        ended: new Set(),
      };
      if (directConsent || chatConsent) {
        thread.consent = bindConsent(thread, { control: use => server.control(use) }, live.onConsent, ready);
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
    const restored = await restore(live.resume, route, { call }, streams, () => publish(thread), live);
    const runs = live.receipts.accepted?.(route) ?? new Map();
    for (const [runId, state] of runs) {
      const snapshot = restored.projection.read(runId);
      const run = snapshot?.run;
      if (!run || run.threadId !== route.t3ThreadId || run.id !== runId) {
        throw new Error("Missing accepted T3 run");
      }
      if (replacedByPage(state, run)) { runs.delete(runId); continue; }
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
    if (hasQueued(thread)) thread.selection = undefined;
    publish(thread);
  }

  async function resume(threadId, initial) {
    ready();
    if (!validId(threadId)) throw new TypeError("Invalid threadId");
    const thread = getThread(threadId);
    const result = thread.pending.then(async () => {
      ready();
      await link?.ready();
      await reconnect(thread);
      if (!thread.id && initial) await openThread(thread, live.screenSelection?.(initial) ?? await select(live, initial));
      return scope(threadId);
    });
    thread.pending = result.catch(() => {});
    return result;
  }

  async function openThread(thread, modelSelection, rights) {
    if (!thread.id) {
      const id = await launch(thread.key, modelSelection);
      const route = claim(thread, id);
      if (live?.resume) {
        await live.resume.registry.bind(route);
        // Pin the generation and cursor before the first send, including a cold first reconnect.
        const restored = await restore(live.resume, route, { call }, streams, () => publish(thread), live);
        // Without a catalog there is no validated selection. launch() already checked what the engine saved.
        if (restored.selection && !sameSelection(restored.selection, modelSelection)) throw new Error("Unexpected T3 launch selection");
        Object.assign(thread, restored);
      } else {
        thread.projection = await streams.watch(id, () => publish(thread));
      }
      thread.scope = route;
      thread.id = id;
      thread.selection = modelSelection;
    }
    if (rights) await setMode(thread, rights.runtimeMode);
    live?.onThread?.(thread.scope, thread.projection, rights);
    ready();
  }

  async function dispatch(thread, request, clientRequestId, requesterId, attempt) {
    ready();
    const { threadId, messageId, engine, model, mode, effort } = request;
    const modelSelection = live ? await select(live, { instanceId: engine, model, effort })
      : { instanceId: engine, model };
    await link?.ready();
    await reconnect(thread);
    if (mode === "steer" && (!thread.id || !sameSelection(steered(thread), modelSelection))) {
      throw new Error("Cannot steer without a matching T3 selection");
    }
    const message = live ? await prepareMessage(live, request) : request.text;
    if (live) {
      const reserved = await live.receipts.reserve(request);
      if (!validId(reserved?.key)) throw new Error("Invalid T3 reservation");
      if (reserved.state === "accepted") return receipt(reserved.receipt);
      if (reserved.state !== "new") throw new Error("T3 delivery uncertain");
      clientRequestId = attempt.key = reserved.key;
    }
    ready();
    const rights = live?.rights?.(messageId, engine);
    const runtimeMode = rights?.runtimeMode ?? "approval-required";
    await openThread(thread, modelSelection, rights);
    live?.beforeSend?.();
    attempt.sending = true;
    // A message typed in the engine's own page can have moved the thread to another model.
    const now = thread.projection.model?.();
    const matching = sameSelection(thread.selection, modelSelection) && (!now || sameSelection(now, modelSelection));
    // Until the engine confirms a switch, its model is unknown and the next message has to name its own.
    if (!matching) thread.selection = undefined;
    const sent = runtimeMode !== "approval-required"
      ? await ownerMessage(thread, clientRequestId, message, mode, modelSelection, runtimeMode)
      : matching ? await call("t3_thread_send", { threadId: thread.id, message, mode, clientRequestId })
      : await sendWithModel(server, thread, { key: clientRequestId, text: message, mode, modelSelection },
        async () => link?.ready());
    if (!validId(sent.messageId) || sent.threadId !== thread.id) throw new Error("Unexpected T3 send result");
    const result = receipt(sent);
    const { runId, delivery } = result;
    // A waiting message takes its model along, so only one that started settles the thread's model.
    if (!matching && delivery === "started") thread.selection = modelSelection;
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
    const change = thread.modeChange;
    if (thread.runtimeMode === runtimeMode && (!change.current || change.current === runtimeMode)) return;
    thread.runtimeMode = undefined;
    change.current = undefined;
    const sequence = await server.control(socket => dispatchCommand(socket, {
      type: "thread.runtime-mode.set", commandId: randomUUID(), threadId: thread.id, runtimeMode,
    }, () => !closing && !exited));
    await thread.projection.through(sequence);
    if (thread.modeChange !== change || change.current !== runtimeMode) throw new Error("Unexpected T3 mode");
    thread.runtimeMode = runtimeMode;
    for (const state of thread.runs.values()) {
      if (state.delivery === "queued" && !state.attemptId) state.runtimeMode = runtimeMode;
    }
  }

  // T3 starts queued messages itself, using the thread mode at pickup.
  function refreshRights(threadId, screenEngine) {
    const thread = threads.get(threadId);
    if (!thread || !live?.rights) return;
    const result = thread.pending.then(async () => {
      ready();
      if (!thread.id) return;
      await link?.ready();
      const next = [...thread.runs.values()].find(state => state.delivery === "queued" && !state.attemptId);
      if (next) await setMode(thread, live.rights(next.winkId, next.instanceId).runtimeMode);
      else if (screenEngine && thread.id) await setMode(thread, live.rights(undefined, screenEngine).runtimeMode);
    });
    thread.pending = result.catch(error => console.warn("Chat mode update failed", error.name));
    return result;
  }

  // An idle chat follows the bot's model, so its page shows what the next message runs on.
  function setModel(threadId, modelSelection) {
    const thread = threads.get(threadId);
    const result = thread?.pending.then(async () => {
      const { id, projection } = thread;
      if (!id || !projection.idle() || sameSelection(projection.model(), modelSelection)) return;
      const sequence = await server.control(socket => dispatchCommand(socket, {
        type: "thread.model-selection.set", commandId: randomUUID(), threadId: id, modelSelection,
      }, () => !closing && !exited));
      await projection.through(sequence);
      thread.selection = modelSelection;
    });
    if (result) thread.pending = result.catch(() => {});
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
      ...(live && request.internal && { internal: true }),
      ...(live && effort !== undefined && { effort }) });
    const signature = JSON.stringify([text, engine, model, mode, input.effort, input.internal]);
    const prior = thread.receipts.get(messageId);
    if (prior && prior.signature !== signature) throw new Error("Conflicting messageId");
    if (prior?.promise) return prior.promise;
    const entry = prior ?? { signature, key: live ? undefined : randomUUID() };
    // Serialize only the send RPCs. T3 owns the turn queue.
    entry.promise = thread.pending.then(async () => {
      thread.steering = mode === "steer";
      const attempt = {};
      try {
        return await dispatch(thread, input, entry.key, requesterId, attempt);
      } catch (error) {
        if (live) await releaseRefused(live.receipts, input, attempt, error);
        throw error;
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

  async function branch(threadId, messageId, parent) {
    await link?.ready();
    ready();
    const thread = threads.get(threadId);
    if (!thread?.scope || !live?.receipts.accepted) throw new Error("No source conversation");
    const result = thread.pending.then(async () => {
      ready();
      if (thread.runs.size || !thread.projection.idle()) throw new Error("Conversation busy");
      const { projectId, t3ThreadId } = thread.scope;
      if (parent && parent.projectId !== projectId) throw new Error("Wrong parent project");
      const point = typeof messageId === "string" && [...live.receipts.accepted(thread.scope).values()].find(row => row.winkId === messageId);
      const run = typeof messageId === "function" ? thread.projection.replyRun(messageId) : point && thread.projection.read(point.runId)?.run;
      if (!run || run.threadId !== t3ThreadId) throw new Error("Unknown fork point");
      const target = parent?.t3ThreadId ?? randomUUID();
      await server.control(socket => withCommands(socket, (_, __, fork) => fork(t3ThreadId, target, run.id, !!parent)));
      return { projectId, t3ThreadId: target };
    });
    thread.pending = result.catch(() => {});
    return result;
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
    await link?.ready();
    if (!thread.runs.has(runId)) throw new Error("Unknown or finished T3 run");
    if (pending) {
      return server.control(socket => withCommands(socket, command =>
        stopForChat(thread, target, pending, command)));
    }
    const result = await call("t3_thread_interrupt", {
      threadId: thread.id, runId, clientRequestId: randomUUID(),
    });
    if (result.runId !== runId || result.status !== "interrupt_requested") {
      throw new Error("T3 did not interrupt the requested run");
    }
  }

  try {
    // With a link, the socket closing already reports an exited engine.
    if (!link) server.closed.then(() => failed(new Error("T3 server exited")));
    await (link ? link.ready() : connect());
    const runtime = { get closed() { return exited || !!closing; }, send, stop, close, ...(live && { scope }), ...(live?.rights && { refreshRights }), ...(live?.resume && { resume, branch, setModel }),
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
    return Object.assign(runtime, { inner: { ...server.access, history, threadId } });
  } catch (error) {
    await close();
    throw error;
  }
}
