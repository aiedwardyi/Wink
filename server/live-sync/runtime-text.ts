// Hands this PC's typing to live sync: one preview per text block, each block's saved row and clear
// ahead of the next block's text, and no per-token id checks while no other PC listens.
import { createHash } from "node:crypto";

import type { LiveSyncFeed } from "./feed.ts";
import { liveSyncIdSchema } from "./protocol.ts";
import type { LiveSyncRuntimeEvent } from "./wire.ts";

type PreviewClear = Parameters<LiveSyncFeed["clearPreview"]>[0];

// Turn and item ids name a preview; anything the wire format can't carry is hashed to one it can.
function wireId(raw: string | undefined, fallback: string): string {
  const value = raw || fallback;
  return liveSyncIdSchema.safeParse(value).success ? value : createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function createRuntimeText(feed: () => LiveSyncFeed | null): (event: LiveSyncRuntimeEvent) => void {
  // Text blocks without an item id, numbered per chat within a turn, so finishing one never clears the next.
  const textBlocks = new Map<string, number>();
  // Only the feed that took the opening can continue the block. Null waits for the saved row.
  const blockFeeds = new Map<string, LiveSyncFeed | null>();
  // Clears wait for the row the app saves right after a finished block; the chat's next event sends them first.
  const pendingClears = new Map<string, PreviewClear[]>();
  let clearSoon: ReturnType<typeof setImmediate> | null = null;

  function sendClears(threadId?: string): void {
    for (const [id, clears] of pendingClears) {
      if (threadId !== undefined && id !== threadId) continue;
      pendingClears.delete(id);
      for (const clear of clears) feed()?.clearPreview(clear);
    }
  }

  return (event) => {
    const live = feed();
    if (!event.threadId) return;
    const threadId = event.threadId;
    if (pendingClears.has(threadId)) sendClears(threadId);
    const block = textBlocks.get(threadId) ?? 0;
    const blockId = (itemId: string | undefined) => (itemId ? wireId(itemId, "text") : `text-${block}`);
    if (event.type === "content.delta" && "delta" in event) {
      if ((event.streamKind ?? "assistant_text") !== "assistant_text" || !event.delta) return;
      const started = blockFeeds.get(threadId);
      if (started === null) return;
      if ((started && started !== live) || !live?.hears(threadId)) {
        blockFeeds.set(threadId, null);
        return;
      }
      const accepted = live.publishDelta({ threadId, turnId: wireId(event.turnId, "turn"), itemId: blockId(event.itemId), text: event.delta, streamKind: "assistant_text" });
      if (!started || !accepted) blockFeeds.set(threadId, accepted ? live : null);
      return;
    }
    const textDone = event.type === "item.completed" && "itemType" in event && event.itemType === "assistant_text";
    const reason = event.type === "turn.completed" && "ok" in event ? (event.ok ? "completed" : "aborted") : textDone ? "completed" : null;
    if (!reason) return;
    blockFeeds.delete(threadId);
    if (textDone) textBlocks.set(threadId, block + 1);
    else textBlocks.delete(threadId);
    if (!live?.hears(threadId)) return;
    const clear: PreviewClear = { threadId, turnId: wireId(event.turnId, "turn"), reason };
    if (textDone) clear.itemId = blockId(event.itemId);
    // The app saves the finished row right after this event; the clear waits for it so the row goes out first.
    pendingClears.set(threadId, [...(pendingClears.get(threadId) ?? []), clear]);
    clearSoon ??= setImmediate(() => {
      clearSoon = null;
      sendClears();
    });
  };
}
