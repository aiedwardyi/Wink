import { randomUUID } from "node:crypto";

import { stopForChat, withCommands } from "./runtime/control.mjs";
import { startServer } from "./runtime/host.mjs";
import { observe } from "./runtime/projection.mjs";
import { session } from "./runtime/session.mjs";
import { subscribe } from "./runtime/subscribe.mjs";

function check({ threadId, messageId, text, engine, model, mode }) {
  for (const [name, value] of Object.entries({ threadId, messageId, text, model })) {
    if (typeof value !== "string" || !value.length) throw new TypeError("Invalid " + name);
  }
  if (!text.trim()) throw new TypeError("Empty text");
  if (engine !== "codex" && engine !== "acp") throw new Error("Unsupported trial engine");
  const models = engine === "codex" ? ["gpt-5.4", "gpt-5.5"] : ["scripted"];
  if (!models.includes(model)) throw new Error("Unsupported trial model");
  if (mode !== "queue" && mode !== "steer") throw new Error("Unsupported mode");
}

export async function openT3({ root, onEvent, browser = false }) {
  if (typeof onEvent !== "function") throw new TypeError("Expected onEvent");
  const server = await startServer(root, { browser });
  const threads = new Map();
  let tools, streams, projectId, closing;
  let exited = false;

  function ready() {
    if (closing || exited) throw new Error("T3 session closed");
  }

  async function shutdown() {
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
      if (!snapshot && !error) continue;
      const events = error ? [{ type: "error", text: error.message }] : observe(state, snapshot);
      if (state.finished || error) thread.runs.delete(runId);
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
      projectId, clientRequestId, title: "Trial", generateTitle: false,
      runtimeMode: "approval-required", workspaceStrategy: { type: "root" }, modelSelection,
    });
    if (created.projectId !== projectId || created.modelSelection.instanceId !== modelSelection.instanceId ||
        created.modelSelection.model !== modelSelection.model) throw new Error("Unexpected T3 selection");
    return created.threadId;
  }

  async function dispatch(thread, request, clientRequestId) {
    ready();
    const { messageId, text, engine, model, mode } = request;
    const modelSelection = { instanceId: engine, model };
    if (!thread.id) {
      const id = await launch(thread.key, modelSelection);
      thread.projection = await streams.watch(id, () => publish(thread));
      thread.id = id;
    } else if (thread.engine !== engine || thread.model !== model) {
      if (mode === "steer") throw new Error("Cannot change the model of a live steer");
      await tools.call("t3_thread_configure", { threadId: thread.id, modelSelection });
    }
    thread.model = model;
    thread.engine = engine;
    const sent = await tools.call("t3_thread_send", {
      threadId: thread.id, message: text, mode, clientRequestId,
    });
    const { runId, delivery } = sent;
    if (!runId || !sent.messageId || sent.threadId !== thread.id ||
        !["started", "queued", "steered", "restarted"].includes(delivery)) {
      throw new Error("Unexpected T3 send result");
    }
    ready();
    thread.runs.set(runId, { threadId: thread.id, runId, delivery, messageId: sent.messageId, winkId: messageId });
    return Object.freeze({ runId, delivery });
  }

  async function send(request) {
    ready();
    check(request);
    const { threadId, messageId, text, engine, model, mode } = request;
    if (!threads.has(threadId)) {
      threads.set(threadId, {
        winkId: threadId, key: randomUUID(), runs: new Map(), receipts: new Map(), pending: Promise.resolve(),
      });
    }
    const thread = threads.get(threadId);
    if (mode === "steer" && !thread.id) throw new Error("No T3 run to steer");
    const signature = JSON.stringify([text, engine, model, mode]);
    const prior = thread.receipts.get(messageId);
    if (prior && prior.signature !== signature) throw new Error("Conflicting messageId");
    if (prior?.promise) return prior.promise;
    const receipt = prior ?? { signature, key: randomUUID() };
    // Serialize only the configure/send RPCs. T3 owns the turn queue.
    receipt.promise = thread.pending.then(async () => {
      thread.steering = mode === "steer";
      try {
        return await dispatch(thread, { messageId, text, engine, model, mode }, receipt.key);
      } finally {
        thread.steering = false;
        publish(thread);
      }
    });
    thread.receipts.set(messageId, receipt);
    thread.pending = receipt.promise.catch(() => { receipt.promise = undefined; });
    return receipt.promise;
  }

  async function stop(target) {
    const { threadId, runId, pending } = target;
    ready();
    const thread = threads.get(threadId);
    if (!thread?.runs.has(runId)) throw new Error("Unknown or finished T3 run");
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
    const { projects } = await tools.call("t3_project_list", {});
    const project = projects.find(entry => entry.workspaceRoot === server.cwd);
    if (!project) throw new Error("Missing isolated T3 project");
    projectId = project.id;
    streams = await subscribe(server, failed);
    if (!server.access) return { send, stop, close };
    await server.access.session();
    const threadId = await launch(randomUUID(), { instanceId: "codex", model: "gpt-5.4" });
    return { send, stop, close, inner: { ...server.access, threadId } };
  } catch (error) {
    await close();
    throw error;
  }
}
