import { createHash, randomUUID } from "node:crypto";
import { visibleText } from "../../shared/chat-text.ts";
import { createConsent } from "../../lab/t3/live/consent.mjs";
import { createEvents, isToolItem } from "../../lab/t3/live/events.mjs";
import { observe as observeRun } from "../../lab/t3/runtime/projection.mjs";
import { withCommands } from "../../lab/t3/runtime/control.mjs";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { selectModel, toT3Selection } from "../../lab/t3/live/models.mjs";
import { isEffortLevel } from "../contracts.ts";

/** The account and model the bot's own setting runs on. What the page last showed never decides it. */
export function botSelection(host, { instanceId: engine, model, effort }) {
  const listed = host.instances.some(row => row.instanceId === engine);
  let instanceId;
  try { instanceId = host.route?.({ engine, model }) ?? engine; } catch (error) { if (!listed) throw error; }
  const option = host.providers.find(row => row.instanceId === instanceId)?.models.options.find(row => row.id === model);
  if (!option) {
    throw new Refusal(409, listed ? "This model isn't available right now. Pick another one at the top of the chat."
      : "This engine isn't connected. Open Settings > Connections.");
  }
  return toT3Selection(selectModel(host.providers, { instanceId, model,
    ...(option.effortLevels?.includes(effort) && { effort }) }));
}

export const nativeMessageId = row => createHash("sha256").update(JSON.stringify([row.threadId, row.messageId])).digest("hex");

const active = new Set(["starting", "running", "waiting"]);
const ended = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
// The engine marks discarded retries as cancelled, even when they still have text.
const answer = row => row.type === "assistant_message" && (row.phase !== "commentary" || row.status === "completed") &&
  ["completed", "interrupted", "failed"].includes(row.status);

// The engine subscription keeps recording even when the page is asleep. A run typed in
// the screen never passes through Wink's own send, so its start and end come from here.
export function nativeTurns(store, publish, lifecycle = () => {}, chat, page, cancelled, joined) {
  const runs = new Set();
  const submitted = new Set();
  const steering = new Set();
  const queued = new Map();
  const live = new Map();
  const promoted = new Map();
  let thread, running;
  function target(id) {
    for (const runId of live.keys()) {
      const run = thread.run(runId);
      if (active.has(run?.status) && (!id || id === run.id || id === run.userMessageId)) return run;
    }
  }
  async function interrupt(host, id) {
    const run = target(id);
    if (!run) return false;
    const projection = thread;
    const sequence = await host.control(socket => withCommands(socket, command => {
      if (projection !== thread || !target(run.id)) throw new Refusal(409, "The requested turn is no longer current");
      return command(run.threadId, run.id, "run.interrupt");
    }));
    await projection.through(sequence);
    return true;
  }
  function controls(host, stop) {
    return {
      interruptNative: id => interrupt(host(), id),
      async stop(id, body, queued, requester) {
        if (queued || !id || !target(id)) return stop(id, body, queued, requester);
        if (body.threadId !== undefined && body.threadId !== chat.threadId) throw new Refusal(409, "Wrong thread");
        if (Object.keys(body).some(key => key !== "threadId" && key !== "requireSettled")) throw new Refusal(400, "Unsupported chat option");
        await interrupt(host(), id);
        return { stopped: true, returned: [] };
      },
    };
  }
  function decorate(bot) {
    const run = target();
    if (run) Object.assign(bot, { busy: true, trialMessage: run.userMessageId, workingThreadId: chat.threadId,
      activity: run.status === "waiting" ? "waiting-on-you" : "working" });
  }
  function finish(run, event, error, host) {
    const firstInput = live.get(run.id).input;
    live.delete(run.id);
    page?.release(run.userMessageId);
    lifecycle(run, { type: "turn.completed", ...event }, error, firstInput, host);
  }
  // Promotion reuses the queued text. Its pickup can beat the new projection.
  function promote({ queuedRunId, targetRunId }) {
    const queued = thread?.run(queuedRunId);
    if (queued?.status === "queued" && active.has(thread.run(targetRunId)?.status)) promoted.set(queued.userMessageId, targetRunId);
  }
  function steerTarget(payload, host, choice) {
    const { type, deliveryIntent, dispatchMode } = payload;
    if (type !== "message.dispatch" || (deliveryIntent !== "steer" && dispatchMode?.type !== "steer_active")) return;
    const id = deliveryIntent === "steer" ? running : dispatchMode.targetRunId;
    const run = id && thread?.run(id);
    function matches(selection) {
      if (selection?.model !== choice.model) return false;
      if (choice.instanceId === "gemini" && choice.effort) {
        const provider = host.providers.find(row => row.instanceId === selection.instanceId);
        const model = provider?.models.options.find(row => row.id === choice.model);
        if (!selection.options?.some(option => option.id === model?.effortOptionId && option.value === choice.effort)) return false;
      }
      return selection.instanceId === choice.instanceId ||
        host.providers.find(row => row.instanceId === selection.instanceId)?.driverKind === choice.instanceId;
    }
    // Picking the original model again must not jump over a switch already in line.
    if (active.has(run?.status) && matches(run.modelSelection) &&
        ![...queued.keys()].some(key => !matches(thread.run(key)?.modelSelection))) return run;
    delete payload.deliveryIntent;
    payload.dispatchMode = { type: "queue_after_active" };
  }
  function ownerInput(runId) {
    const run = thread?.run(runId);
    const messageId = live.get(runId)?.input ?? run?.userMessageId;
    if (run && store.isNative(messageId)) return nativeMessageId({ threadId: run.threadId, messageId });
  }
  // An edit names the run it changes, not the message. Wink's own sends keep their files themselves.
  function track({ messageId, runId, attachments }) {
    const id = messageId ?? thread?.run(runId)?.userMessageId;
    if (id && (messageId || store.isNative(id))) {
      if (messageId && !store.isNative(id)) submitted.add(id);
      store.trackNative(id, attachments);
    }
    return id;
  }
  function observe(frames, projection) {
    thread = projection;
    const changed = new Set();
    // A full snapshot can list progress before its saved answer. Defer it so settled runs need no projection scan.
    const saved = new Map();
    const progress = new Map();
    const order = new Map();
    let lastStarted = -1;
    const historical = runId => order.get(runId) < lastStarted;
    // A reconnect can show saved notes before we start watching their run.
    const starting = new Map();
    function recorded(row) {
      const ids = live.get(row.runId)?.saved ?? starting.get(row.runId);
      if (ids?.has(row.messageId)) return true;
      if (!store.message(nativeMessageId(row))) return false;
      if (ids) ids.add(row.messageId);
      else if (active.has(projection.run(row.runId)?.status)) starting.set(row.runId, new Set([row.messageId]));
      return true;
    }
    function item(row, snapshot = false) {
      if (row.type === "user_message") {
        // A steer can join a turn Wink started outside the page.
        const run = projection.run(row.runId);
        if (active.has(run?.status)) running = row.runId;
        if (!store.isNative(row.messageId)) return;
        if (!recorded(row)) changed.add(row.runId);
        if (run?.userMessageId && run.userMessageId !== row.messageId) {
          submitted.delete(row.messageId);
          // A steer is initially marked completed before the provider sees it.
          if (row.inputIntent === "steer" && row.status === "pending") steering.add(row.id);
          else if (steering.delete(row.id) && row.status === "completed") {
            const state = { threadId: run.threadId, runId: run.id, messageId: row.messageId, delivery: "steered" };
            if (observeRun(state, projection.read(run.id)).some(event => event.type === "steer-confirmed")) joined?.(run.id);
          }
          if (live.get(run.id)?.run.userMessageId !== row.messageId) page?.release(row.messageId);
        }
        runs.add(row.runId);
      } else if (row.type === "approval_request" || row.type === "user_input_request" || isToolItem(row)) {
        if (live.has(row.runId)) changed.add(row.runId);
      } else if (answer(row) && runs.has(row.runId)) {
        if (recorded(row)) {
          if (snapshot) saved.set(row.runId, Math.max(saved.get(row.runId) ?? -1, row.ordinal));
        } else if (snapshot && row.phase === "commentary") {
          progress.set(row.runId, Math.max(progress.get(row.runId) ?? -1, row.ordinal));
        } else changed.add(row.runId);
      }
    }
    for (const frame of frames) {
      if (frame.kind === "snapshot") {
        // A later turn can start on another device before any of its messages reach the page.
        for (const [index, run] of frame.projection.runs.entries()) {
          // After a restart a waiting message can have a place in the queue but no text item yet.
          if (run.status === "queued" || run.status === "preparing") {
            changed.add(run.id);
            continue;
          }
          if (run.status === "cancelled" && !run.startedAt) continue;
          const ordinal = run.ordinal ?? index;
          order.set(run.id, ordinal);
          lastStarted = Math.max(lastStarted, ordinal);
        }
        for (const row of frame.projection.turnItems) item(row, true);
        // A run can start or end while the connection is down.
        if (frame.snapshotSequence !== -1) for (const id of runs) {
          if (live.has(id) || queued.has(id) || active.has(projection.run(id)?.status)) changed.add(id);
        }
      } else if (frame.event.type === "turn-item.updated") item(frame.event.payload);
      else {
        const { type, payload } = frame.event;
        if (type.startsWith("run-attempt.") && live.has(payload.runId)) changed.add(payload.runId);
        if (type.startsWith("run.")) {
          if (active.has(payload.status)) running = payload.id;
          if (runs.has(payload.id) || submitted.has(payload.userMessageId)) changed.add(payload.id);
        }
      }
    }
    for (const [runId, ordinal] of progress) {
      if (ordinal >= (saved.get(runId) ?? -1) && !historical(runId)) changed.add(runId);
    }
    for (const runId of changed) {
      const snapshot = projection.read(runId);
      if (!snapshot) {
        const watching = live.get(runId);
        if (watching) finish(watching.run, { ok: false, stopReason: "interrupted" });
        if (queued.has(runId)) {
          const id = queued.get(runId);
          queued.delete(runId);
          submitted.delete(id);
          page?.release(id);
        }
        continue;
      }
      const { run, items } = snapshot;
      // A message still in line can be edited or taken back. It is saved when its turn begins.
      if (run.status === "queued" || run.status === "preparing") {
        runs.add(runId);
        queued.set(runId, run.userMessageId);
        if (run.queueHeld) page?.release(run.userMessageId);
        else if (store.isNative(run.userMessageId)) page?.claim(run.userMessageId, run.modelSelection.instanceId);
        continue;
      }
      queued.delete(runId);
      if (run.status === "cancelled" && !run.startedAt && !live.has(runId)) {
        submitted.delete(run.userMessageId);
        cancelled?.(run.userMessageId);
        page?.release(run.userMessageId);
        continue;
      }
      // Wink already follows and saves a turn it started. A message typed into that one adds only itself.
      const typed = store.isNative(run.userMessageId);
      // A fast turn may first arrive complete. Never charge a saved turn again.
      const first = submitted.delete(run.userMessageId);
      if (typed && !live.has(runId) && (active.has(run.status) || first && ended.has(run.status))) {
        runs.add(runId);
        const consent = createConsent({ publish: event => lifecycle(run, event) });
        const tools = createEvents({
          publish(event) {
            if (event.itemType === "tool" && event.type !== "item.updated") lifecycle(run, event);
          },
          onHelper() {}, onConsent() {},
        });
        live.set(runId, { run, consent, tools, input: run.userMessageId, saved: starting.get(runId) ?? new Set() });
        page?.claim(run.userMessageId, run.providerInstanceId ?? run.modelSelection.instanceId);
        lifecycle(run, { type: "turn.started" });
      }
      const watching = live.get(runId);
      if (watching) {
        if (watching.run.userMessageId !== run.userMessageId) {
          if (store.isNative(run.userMessageId)) joined?.(run.id);
          page?.claim(run.userMessageId, run.providerInstanceId ?? run.modelSelection.instanceId);
          page?.release(watching.run.userMessageId);
          watching.run = run;
        }
        const scope = { threadId: run.threadId, runId, attemptId: run.activeAttemptId, requesterId: "screen" };
        watching.consent.observe(snapshot, scope);
        if (chat) watching.tools.observe({ ...snapshot, items: items.filter(isToolItem) }, {
          ...scope, ...chat, t3ThreadId: run.threadId, turnId: runId,
          provider: run.modelSelection.instanceId, attemptOrdinal: snapshot.attempt?.attemptOrdinal,
        });
      }
      let lastSavedAnswer;
      for (const [index, row] of items.entries()) {
        if (row.rootNodeId !== run.rootNodeId || !row.text && !row.attachments?.length) continue;
        const user = row.type === "user_message";
        if (user ? row.idleCompaction || !store.isNative(row.messageId) : !typed || !answer(row)) continue;
        // A recovered edit already has its Wink prompt. Only its engine answer needs replay.
        if (user && store.recovered?.(row.messageId)) continue;
        const stopped = !user && row.status !== "completed";
        if (stopped && (!ended.has(run.status) || run.status === "completed")) continue;
        if (recorded(row)) continue;
        // Older chats saved the answer without its progress. Replaying that progress would append it after the answer.
        if (!user && row.phase === "commentary") {
          if (historical(runId)) continue;
          lastSavedAnswer ??= items.findLastIndex(item => item.rootNodeId === run.rootNodeId &&
            answer(item) && recorded(item));
          if (index < lastSavedAnswer) continue;
        }
        const text = [visibleText(row.text ?? ""), user && store.attached(row.messageId)].filter(Boolean).join("\n\n") ||
          (user && row.attachments?.map(file => file.name || file.type || "file").join("\n"));
        if (!text) continue;
        const message = { id: nativeMessageId(row), role: user ? "user" : "bot", kind: "text", at: Date.parse(row.createdAt) || Date.now(), text,
          ...(stopped && { stopped: true }) };
        publish(message, run);
        watching?.saved.add(row.messageId);
      }
      if (ended.has(run.status) && live.has(runId)) {
        // The run can end before its attempt has the final usage and failure.
        const state = { threadId: run.threadId, runId, messageId: run.userMessageId };
        const result = observeRun(state, snapshot).at(-1);
        if (!state.finished) continue;
        finish(run, { ok: result.type === "done", usage: result.usage,
          ...(result.type === "interrupted" ? { stopReason: run.status === "cancelled" ? "cancelled" : "interrupted" } : {}) },
          result.type === "error" ? result.text : undefined);
      }
    }
  }
  function queueHeld(runId) {
    const run = thread?.run(runId);
    if (run && !ended.has(run.status)) return run.status === "queued" && run.queueHeld === true;
  }
  function exited(host) {
    for (const { run } of [...live.values()]) {
      finish(run, { ok: false, stopReason: "interrupted" }, undefined, host);
    }
    // The next projection will reclaim any waiting messages.
    page?.close();
  }
  return { track, observe, exited, queueHeld, controls, decorate, steerTarget, target, ownerInput, promote, promotedRun: id => promoted.get(id),
    items: () => thread?.items?.() ?? [], read: id => thread?.read(id),
    through: async sequence => thread?.through(sequence), promoted: id => promoted.delete(id),
    busy: () => live.size > 0, queuedCount: () => queued.size };
}

// The same frame Wink's own sends produce, so every service that follows a turn sees this one.
export function nativeFrame(threadId, run, event, driver, rights) {
  const { instanceId, model, options } = run.modelSelection;
  const engine = ["codex", "claudeAgent"].includes(driver) ? driver : instanceId;
  const effort = options?.find(option => isEffortLevel(option.value))?.value;
  return { kind: "runtime", native: true, model: { instanceId: engine, model, ...(effort && { effort }) }, runtimeMode: rights?.runtimeMode,
    event: { eventId: randomUUID(), createdAt: new Date().toISOString(), ...event, provider: driver ?? engine,
      providerInstanceId: run.providerInstanceId ?? instanceId, threadId, turnId: run.id } };
}
