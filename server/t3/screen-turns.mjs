import { createHash } from "node:crypto";

export function routeSelection(host, choice) {
  const account = host.providers.find(row => row.instanceId === choice.instanceId);
  const engine = account?.driverKind === "claudeAgent" ? "claudeAgent" : choice.instanceId;
  return { ...choice, instanceId: host.route({ engine, model: choice.model }) };
}

export const displayText = text => text.replace(/^\[wink:[a-f0-9-]{36}\]\n/, "");
const key = row => createHash("sha256").update(JSON.stringify([row.threadId, row.messageId])).digest("hex");

// The engine subscription keeps recording even when the page is asleep.
export function nativeTurns(store, publish) {
  const runs = new Set();
  function track({ messageId }) {
    if (messageId) store.trackNative(messageId);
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
      if (frame.kind === "snapshot") frame.projection.turnItems.forEach(item);
      else if (frame.event.type === "turn-item.updated") item(frame.event.payload);
      else if (frame.event.type === "run.updated" && runs.has(frame.event.payload.id)) changed.add(frame.event.payload.id);
    }
    for (const runId of changed) {
      const snapshot = projection.read(runId);
      if (!snapshot) continue;
      const { run, items } = snapshot;
      for (const row of items) {
        if (row.rootNodeId !== run.rootNodeId || !row.text) continue;
        const user = row.type === "user_message";
        if (user ? !store.isNative(row.messageId) : row.type !== "assistant_message" ||
            row.phase === "commentary" || row.status !== "completed") continue;
        const id = key(row);
        if (!store.message(id)) publish({ id, role: user ? "user" : "bot", kind: "text",
          at: Date.parse(row.createdAt) || Date.now(), text: displayText(row.text) });
      }
    }
  }
  return { track, observe };
}
