import { createHash } from "node:crypto";

// The engine subscription keeps recording even when the page is asleep.
export function nativeTurns(store, publish) {
  const runs = new Set();
  function track({ messageId }) {
    if (messageId) store.trackNative(messageId);
  }
  function observe(frames, projection) {
    const changed = new Set();
    function item(row) {
      if (row.type === "user_message" && store.isNative(row.messageId)) runs.add(row.runId);
      if (runs.has(row.runId)) changed.add(row.runId);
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
        const id = createHash("sha256").update(JSON.stringify([run.threadId, row.messageId])).digest("hex");
        if (!store.message(id)) publish({ id, role: user ? "user" : "bot", kind: "text",
          at: Date.parse(row.createdAt) || Date.now(), text: row.text.replace(/^\[wink:[a-f0-9-]{36}\]\n/, "") });
      }
    }
  }
  return { track, observe };
}
