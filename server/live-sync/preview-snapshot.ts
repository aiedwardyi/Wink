// Other PCs' answers as this PC's windows have them, kept whole so a window that opens or reloads
// mid-answer starts from the text so far. Stitched the way src/lib/live-sync-preview.ts stitches. Never saved.
import type { PeerPreviewBroadcast } from "./wire.ts";

type PreviewDelta = Extract<PeerPreviewBroadcast, { delta: unknown }>["delta"];

export function createPeerPreviewSnapshot() {
  const shown = new Map<string, PreviewDelta>();
  return {
    note(frame: PeerPreviewBroadcast): void {
      if ("clear" in frame) {
        const { clear } = frame;
        for (const [key, delta] of shown) {
          if (delta.source === clear.source && delta.threadId === clear.threadId && (clear.turnId === undefined || delta.turnId === clear.turnId)
            && (clear.itemId === undefined || delta.itemId === clear.itemId)) shown.delete(key);
        }
        return;
      }
      const { delta } = frame;
      const key = `${delta.source}\0${delta.threadId}\0${delta.turnId}\0${delta.itemId}`;
      const prior = shown.get(key);
      if (!prior) {
        if (delta.offset > 0 && !delta.replace) return;
        // A window keeps one answer per other PC in a chat; a new one replaces the last.
        for (const [other, entry] of shown) if (entry.source === delta.source && entry.threadId === delta.threadId) shown.delete(other);
        shown.set(key, { ...delta, replace: true });
        return;
      }
      const priorEnd = prior.offset + prior.text.length;
      if (delta.replace) shown.set(key, { ...delta, replace: true });
      else if (delta.offset <= priorEnd && delta.offset + delta.text.length > priorEnd) prior.text += delta.text.slice(priorEnd - delta.offset);
    },
    frames: (): PeerPreviewBroadcast[] => [...shown.values()].map((delta) => ({ kind: "peer.preview", threadId: delta.threadId, delta: { ...delta } })),
  };
}
