import { createHash, randomUUID } from "node:crypto";
import { isEffortLevel } from "../contracts.ts";

export function routeSelection(host, choice) {
  const account = host.providers.find(row => row.instanceId === choice.instanceId);
  const engine = account?.driverKind === "claudeAgent" ? "claudeAgent" : choice.instanceId;
  return { ...choice, instanceId: host.route({ engine, model: choice.model }) };
}

export const displayText = text => text.replace(/^\[wink:[a-f0-9-]{36}\]\n/, "");
const key = row => createHash("sha256").update(JSON.stringify([row.threadId, row.messageId])).digest("hex");

const active = new Set(["starting", "running", "waiting"]);
const ended = new Set(["completed", "failed", "cancelled", "interrupted"]);

// The engine subscription keeps recording even when the page is asleep. A run typed in
// the screen never passes through Wink's own send, so its start and end come from here.
export function nativeTurns(store, publish, lifecycle = () => {}) {
  const runs = new Set();
  const live = new Set();
  function track({ messageId }, attached) {
    if (messageId) store.trackNative(messageId, attached);
  }
  function observe(frames, projection) {
    const changed = new Set();
    function item(row) {
      if (row.type === "user_message") {
        if (store.isNative(row.messageId)) runs.add(row.runId);
      } else if (row.type !== "assistant_message" || row.phase === "commentary" || row.status !== "completed") return;
      if (runs.has(row.runId) && !store.message(key(row))) changed.add(row.runId);
    }
    for (const frame of frames) {
      if (frame.kind === "snapshot") {
        frame.projection.turnItems.forEach(item);
        // A run can start or end while the connection is down.
        for (const id of runs) if (live.has(id) || active.has(projection.run(id)?.status)) changed.add(id);
      } else if (frame.event.type === "turn-item.updated") item(frame.event.payload);
      else if (frame.event.type === "run.updated" && runs.has(frame.event.payload.id)) changed.add(frame.event.payload.id);
    }
    for (const runId of changed) {
      const snapshot = projection.read(runId);
      if (!snapshot) continue;
      const { run, items } = snapshot;
      if (active.has(run.status) && !live.has(runId)) {
        live.add(runId);
        lifecycle(run, { type: "turn.started" });
      }
      for (const row of items) {
        if (row.rootNodeId !== run.rootNodeId || !row.text && !row.attachments?.length) continue;
        const user = row.type === "user_message";
        if (user ? !store.isNative(row.messageId) : row.type !== "assistant_message" ||
            row.phase === "commentary" || row.status !== "completed") continue;
        const id = key(row);
        if (store.message(id)) continue;
        const text = [displayText(row.text), user && store.attached(row.messageId)].filter(Boolean).join("\n\n");
        if (text) publish({ id, role: user ? "user" : "bot", kind: "text", at: Date.parse(row.createdAt) || Date.now(), text });
      }
      if (ended.has(run.status) && live.delete(runId)) {
        lifecycle(run, { type: "turn.completed", ok: run.status === "completed" });
      }
    }
  }
  return { track, observe };
}

// The same frame Wink's own sends produce, so every service that follows a turn sees this one.
export function nativeFrame(threadId, run, event, driver, rights) {
  const { instanceId, model, options } = run.modelSelection;
  const engine = ["codex", "claudeAgent"].includes(driver) ? driver : instanceId;
  const effort = options?.find(option => isEffortLevel(option.value))?.value;
  return { kind: "runtime", native: true, model: { instanceId: engine, model, ...(effort && { effort }) }, runtimeMode: rights?.runtimeMode,
    event: { eventId: randomUUID(), provider: driver ?? engine, providerInstanceId: run.providerInstanceId ?? instanceId,
      threadId, turnId: run.id, createdAt: new Date().toISOString(), ...event } };
}
