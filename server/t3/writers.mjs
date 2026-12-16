import { Refusal } from "../../lab/t3/chat/chat.ts";

// Hold the same bot across provider preparation, native queue pickup and Stop.
// A bot frame can arrive before the send RPC returns, including on failure.
export function chatWriters({ occupied, writers = new Map(), busyRejection, updating, queue, drainQueuedSends }) {
  const preparing = new Map();
  const native = new Set();
  const waits = new Map();
  async function waitFor(threadId, work, recordStop) {
    const controller = new AbortController();
    const stopped = Promise.withResolvers();
    waits.set(threadId, requested => {
      const reason = Object.assign(new Refusal(409, "Stopped"), { stopped: true });
      controller.abort(reason);
      stopped.reject(reason);
      // Stop answers synchronously. A shutdown alone is not a user cancellation.
      if (requested) recordStop?.();
    });
    try { return await Promise.race([work(controller.signal), stopped.promise]); }
    finally { waits.delete(threadId); }
  }
  // An engine cannot start while its update replaces it. The model picked for the next message decides which one that is.
  async function updated(threadId, chat, recordStop) {
    for (;;) {
      const { pendingModelSelection, modelSelection } = chat.snapshot().bots[0];
      const update = updating((pendingModelSelection ?? modelSelection).instanceId);
      if (!update) return;
      await waitFor(threadId, () => update.catch(() => {}), recordStop);
    }
  }
  // Stop takes back the message still preparing, or every one when the app closes.
  function stop(threadId) {
    const held = threadId === undefined ? [...waits.values()] : [waits.get(threadId)].filter(Boolean);
    for (const reject of held) reject(threadId !== undefined);
    return held.length > 0;
  }
  function idle({ id, threadId }) {
    if (native.has(threadId) || preparing.has(id) || writers.get(id) !== threadId) return;
    writers.delete(id);
    if (queue?.has(id)) queueMicrotask(() => drainQueuedSends(id));
  }
  async function write(bot, chat, work, recordStop, enqueue) {
    const { id, threadId } = bot;
    const held = writers.get(id);
    const elsewhere = held ? held !== threadId : occupied?.(id, threadId);
    if (enqueue && (elsewhere || queue?.list(id, threadId).length)) {
      const receipt = enqueue();
      // An earlier message that could not start gets its next try first.
      if (!elsewhere) queueMicrotask(() => drainQueuedSends(id));
      return receipt;
    }
    if (elsewhere) throw busyRejection?.("Working in another chat") ?? new Refusal(409, "Working in another chat");
    writers.set(id, threadId);
    preparing.set(id, (preparing.get(id) ?? 0) + 1);
    try {
      if (updating) await updated(threadId, chat, recordStop);
      return await work();
    } finally {
      const count = preparing.get(id) - 1;
      if (count) preparing.set(id, count);
      else preparing.delete(id);
      if (!chat.snapshot().bots[0].busy) idle(bot);
    }
  }
  function page(bot, chat, host, run, prepare) {
    const { id, threadId } = bot;
    const held = new Map();
    const refresh = new Set();
    function claim(messageId, engine, confirmed = true) {
      const owner = host();
      const prior = held.get(messageId);
      if (prior && prior.owner === owner && prior.engine === engine) {
        prior.confirmed ||= confirmed;
        return;
      }
      const release = owner.retain?.(engine);
      prior?.release?.();
      held.set(messageId, { owner, engine, release, confirmed });
      native.add(threadId);
      if (!writers.has(id)) writers.set(id, threadId);
    }
    function release(messageId) {
      held.get(messageId)?.release?.();
      if (!held.delete(messageId) || held.size) return;
      native.delete(threadId);
      if (!chat().snapshot().bots[0].busy) idle(bot);
      for (const callback of refresh) callback();
      refresh.clear();
    }
    return {
      claim, release, run,
      afterReply(callback) {
        if (held.size) refresh.add(callback);
        else callback();
        return () => refresh.delete(callback);
      },
      close() { for (const key of held.keys()) release(key); },
      resume(work, through) {
        return run(() => write(bot, chat(), async () => {
          const selection = chat().snapshot().bots[0].modelSelection;
          prepare?.(bot, {}, selection);
          await work();
          // A command receipt can arrive before the projection claims the actual message.
          const key = Symbol();
          claim(key, selection.instanceId);
          const cancel = () => release(key);
          cancel.accepted = sequence => {
            if (Number.isInteger(sequence)) void through(sequence).then(cancel, cancel);
            else cancel();
          };
          return cancel;
        }));
      },
      dispatch(payload, work, recordStop, enqueue) {
        return run(() => write(bot, chat(), async () => {
          prepare?.(bot, {}, chat().snapshot().bots[0].modelSelection, payload.text);
          const prepared = await waitFor(threadId, work, recordStop);
          const key = payload.messageId;
          if (!key || prepared?.replay || held.has(key)) return;
          claim(key, payload.modelSelection.instanceId, false);
          const pending = held.get(key);
          return () => { if (!pending.confirmed && held.get(key) === pending) release(key); };
        }, recordStop, enqueue));
      },
    };
  }
  return { write, page, idle, stop, waiting: threadId => waits.has(threadId), writer: id => writers.get(id) };
}
