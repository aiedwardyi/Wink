import { randomUUID } from "node:crypto";
import { savedMessage } from "./screen-media.ts";

// Prepend older Wink rows to the oldest engine page. Only opaque cursors from
// this screen can page back through the shared store.
export function screenHistory(threadId, rows) {
  const earlier = rows.filter(row => row.kind === "text" && row.text && !row.summarized &&
    !row.quick && !row.roomEcho && (row.role === "bot" || row.role === "user"));
  const pages = new Map();
  function cursor(end, sequence) {
    if (!end) return null;
    const id = randomUUID();
    pages.set(id, { end, sequence });
    return id;
  }
  function batch(end, size, snapshotSequence) {
    const first = Math.max(0, end - size);
    const messages = [];
    const items = earlier.slice(first, end).map((row, index) => {
      const position = first + index;
      const at = new Date(row.at).toISOString();
      const id = "saved-" + row.id;
      const user = row.role === "user";
      const runId = "saved-run-" + row.id;
      const common = { threadId, runId, nodeId: null, ...(user ? savedMessage(row.text) : { text: row.text, attachments: [] }), updatedAt: at };
      const by = user ? { createdBy: "user", creationSource: "web" } : { createdBy: "agent", creationSource: "provider" };
      messages.push({ ...common, ...by, id, createdAt: at, streaming: false, role: user ? "user" : "assistant" });
      const item = { ...common, id, messageId: id, ordinal: position, status: "completed", title: null,
        startedAt: at, completedAt: at, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
        ...(user ? { ...by, type: "user_message", inputIntent: "turn_start" } : { type: "assistant_message", streaming: false }) };
      return { position, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item };
    });
    return { items, messages, snapshotSequence, hasMoreHistory: first > 0, nextCursor: cursor(first, snapshotSequence) };
  }
  return {
    prepend(frame) {
      if (!earlier.length || frame?.kind !== "snapshot" || frame.hasMoreHistory) return;
      const page = batch(earlier.length, 64, frame.snapshotSequence);
      const projection = frame.projection;
      projection.visibleTurnItems = page.items.concat(projection.visibleTurnItems ?? []);
      projection.messages = page.messages.concat(projection.messages ?? []);
      frame.hasMoreHistory = page.hasMoreHistory;
      frame.historyCursor = page.nextCursor;
    },
    page(query) {
      const saved = pages.get(query.get("cursor"));
      if (!saved || query.has("view")) return;
      return batch(saved.end, 120, saved.sequence);
    },
    extend(page) {
      if (earlier.length && !page.hasMoreHistory) {
        page.nextCursor = cursor(earlier.length, page.snapshotSequence);
        page.hasMoreHistory = true;
      }
      return page;
    },
  };
}
