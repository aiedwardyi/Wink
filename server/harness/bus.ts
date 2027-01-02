// Fan-in event bus — port of upstream's ProviderService fan-in +
// EventNdjsonLogger tee, minus Effect. Every adapter's event stream merges
// into one bus; each event is stamped with its providerInstanceId, teed
// (secret-redacted) to a per-thread canonical NDJSON log, and delivered
// original to subscribers so policy (auto-approval, guards) sees the real
// command. Client-facing copies are redacted at SSE/broadcast, not here.
import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { EVENTS_DIR, NATIVE_DIR } from "../config.ts";
import { appendRotatingLog, holdLog, releaseLog } from "../rotating-log.ts";
import { endsContentStream, flushEndedMaskers, redactLog, RestartedKeyMasker, StreamSecretMasker } from "../redact.ts";
import { newId, type ProviderInstance, type RuntimeEvent, type RuntimeEventListener } from "../contracts.ts";

// Reasoning and assistant text interleave on one thread, so a shared masker
// would bleed one stream's held tail into the other.
const persistDeltaMaskers = new Map<string, Map<string, StreamSecretMasker & { itemId?: string }>>();
const restartedKeys = new Map<string, RestartedKeyMasker>();

/** For every reader at once: windows, phones, groups, saved rows and the log. */
function hideRestartedKey(event: RuntimeEvent): RuntimeEvent[] {
  const { provider, providerInstanceId, threadId, createdAt, turnId } = event;
  const masker = restartedKeys.get(threadId) ?? new RestartedKeyMasker();
  if (event.type === "content.delta" && event.streamKind === "assistant_text") {
    restartedKeys.set(threadId, masker);
    return [{ ...event, delta: masker.push(event.itemId, event.delta) }];
  }
  const message = event.type === "item.completed" && event.itemType === "assistant_text" ? event : undefined;
  if (!message && event.type !== "turn.completed" && event.type !== "session.exited") return [event];
  restartedKeys.delete(threadId);
  const { text, tail } = masker.end(message?.itemId, message?.text);
  const held: RuntimeEvent[] = tail === undefined ? [] : [{
    eventId: `${event.eventId}-held`, provider, providerInstanceId, threadId, createdAt, turnId,
    type: "content.delta", streamKind: "assistant_text", itemId: message?.itemId, delta: tail,
  }];
  return [...held, message?.text ? { ...message, text } : event];
}

function persistCopies(event: RuntimeEvent): RuntimeEvent[] {
  if (event.type === "content.delta") {
    let byKind = persistDeltaMaskers.get(event.threadId);
    if (!byKind) {
      byKind = new Map();
      persistDeltaMaskers.set(event.threadId, byKind);
    }
    let masker = byKind.get(event.streamKind);
    if (!masker || (masker.itemId && event.itemId && masker.itemId !== event.itemId)) {
      masker = new StreamSecretMasker("log");
      byKind.set(event.streamKind, masker);
    }
    if (event.streamKind === "assistant_text") masker.itemId ??= event.itemId;
    return [redactLog({ ...event, delta: masker.push(event.delta) }) as RuntimeEvent];
  }
  const byKind = persistDeltaMaskers.get(event.threadId);
  if (!byKind) return [redactLog(event) as RuntimeEvent];
  const tails = flushEndedMaskers(byKind, event.type, event.type === "item.completed" ? event.itemType : undefined);
  if (byKind.size === 0) persistDeltaMaskers.delete(event.threadId);
  if (tails.length === 0) return [redactLog(event) as RuntimeEvent];
  const flushed = tails.map(({ streamKind, tail }) => redactLog({
    eventId: `${event.eventId}-delta-flush-${streamKind}`,
    provider: event.provider,
    providerInstanceId: event.providerInstanceId,
    threadId: event.threadId,
    createdAt: event.createdAt,
    turnId: event.turnId,
    type: "content.delta",
    streamKind,
    delta: tail,
  }) as RuntimeEvent);
  return [...flushed, redactLog(event) as RuntimeEvent];
}

export const INCOMPLETE_LOG_MESSAGE =
  "Canonical event history is incomplete: Wink could not write one or more events to disk. Live updates will continue.";

export class EventBus {
  private listeners = new Set<RuntimeEventListener>();
  private unsubscribes: Array<() => void> = [];
  private pendingLogWarnings = new Map<string, RuntimeEvent>();
  private readonly appendLog: typeof appendFileSync;

  constructor(appendLog: typeof appendFileSync = (file, data) => appendRotatingLog(String(file), String(data))) {
    this.appendLog = appendLog;
  }

  attach(instances: ProviderInstance[]) {
    for (const instance of instances) {
      const unsub = instance.adapter.onEvent((event) => {
        // hard invariant borrowed from correlateRuntimeEventWithInstance:
        // an adapter may only emit events for its own driver kind
        if (event.provider !== instance.driverKind) {
          console.error(`bus: dropped cross-driver event from ${instance.instanceId}`);
          return;
        }
        for (const safe of hideRestartedKey({ ...event, providerInstanceId: instance.instanceId })) this.publish(safe);
      });
      this.unsubscribes.push(unsub);
    }
  }

  publish(event: RuntimeEvent) {
    const pendingWarning = this.pendingLogWarnings.get(event.threadId);
    // Persist a scrubbed copy. Deliver the original to subscribers so
    // auto-approval / sensitive-guard see the real command — masking
    // `token=~/.aws/credentials` would hide the path from the guard while
    // the provider still ran it. Client-facing copies (SSE/broadcast) are
    // redacted at that sink; do not undo PR72 there.
    const safe = persistCopies(event);
    const persistedEvents = pendingWarning ? [pendingWarning, ...safe] : safe;
    const file = join(EVENTS_DIR, `${event.threadId}.ndjson`);
    // both logs of a streaming reply stay open until its turn ends
    const logs = [file, join(NATIVE_DIR, `${event.threadId}.ndjson`)];
    if (event.type === "content.delta") logs.forEach(holdLog);
    try {
      // the canonical log is a file people paste into bug reports; scrub
      // credential-shaped content (tool titles, request summaries, reply
      // text) the same way the native tee does
      this.appendLog(
        file,
        persistedEvents.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
        { mode: 0o600 },
      );
      if (pendingWarning) this.pendingLogWarnings.delete(event.threadId);
    } catch (error) {
      // Never feed this warning back through publish(): that would retry the
      // same failed write and recurse. Deliver it once for this outage, then
      // persist the same marker before the first event written after recovery.
      if (!pendingWarning) {
        const warning: RuntimeEvent = {
          eventId: newId(),
          provider: event.provider,
          providerInstanceId: event.providerInstanceId,
          threadId: event.threadId,
          createdAt: new Date().toISOString(),
          turnId: event.turnId,
          type: "runtime.error",
          message: INCOMPLETE_LOG_MESSAGE,
        };
        this.pendingLogWarnings.set(event.threadId, warning);
        console.error("bus: canonical event log write failed", error);
        this.deliver(warning);
      }
    }
    if (endsContentStream(event.type)) logs.forEach(releaseLog);
    this.deliver(event);
  }

  private deliver(event: RuntimeEvent) {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (e) {
        console.error("bus: listener threw", e);
      }
    }
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  detachAll() {
    for (const unsub of this.unsubscribes.splice(0)) unsub();
  }
}
