// Other PCs' answers as this PC's windows have them, kept whole so a window that opens or reloads
// mid-answer starts from the text so far. Stitched the way src/lib/live-sync-preview.ts stitches. Never saved.
import type { Message } from "../store.ts";
import type { PeerPreviewBroadcast } from "./wire.ts";

type PreviewDelta = Extract<PeerPreviewBroadcast, { delta: unknown }>["delta"];

type LineScope = { source: string; threadId: string; turnId?: string; itemId?: string };

const inScope = (delta: PreviewDelta, scope: LineScope) => delta.source === scope.source && delta.threadId === scope.threadId
  && (scope.turnId === undefined || delta.turnId === scope.turnId) && (scope.itemId === undefined || delta.itemId === scope.itemId);

export function createPeerPreviewSnapshot() {
  const shown = new Map<string, PreviewDelta>();
  const lines = (scope: LineScope) => [...shown.values()].filter((delta) => inScope(delta, scope));
  return {
    /** Returns the frame with the time its answer began, so a window can place it among rows that landed since. */
    note(frame: PeerPreviewBroadcast): PeerPreviewBroadcast {
      if ("clear" in frame) {
        for (const [key, delta] of shown) if (inScope(delta, frame.clear)) shown.delete(key);
        return frame;
      }
      if ("ended" in frame) {
        for (const delta of lines(frame.ended)) Object.assign(delta, { ended: true, row: frame.ended.row ?? delta.row, passed: frame.ended.passed ?? delta.passed });
        return frame;
      }
      // Older senders can mark a trailing slice as a replacement even when it lacks the opening.
      const delta = frame.delta.replace && frame.delta.offset > 0 ? { ...frame.delta, replace: false } : frame.delta;
      const key = `${delta.source}\0${delta.threadId}\0${delta.turnId}\0${delta.itemId}`;
      const prior = shown.get(key);
      const at = prior?.at ?? Date.now();
      const stamped = { ...frame, delta: { ...delta, at } };
      if (!prior) {
        if (delta.offset > 0) return stamped;
        shown.set(key, { ...delta, at, replace: true });
        return stamped;
      }
      delete prior.ended;
      const priorEnd = prior.offset + prior.text.length;
      if (delta.replace) shown.set(key, { ...delta, at, replace: true });
      else if (delta.offset <= priorEnd && delta.offset + delta.text.length > priorEnd) prior.text += delta.text.slice(priorEnd - delta.offset);
      return stamped;
    },
    lines,
    /** The first line a landing row carries: of its turn, its words beginning with the typed ones. */
    carried: (threadId: string, row: Message) => [...shown.values()].find((delta) => delta.threadId === threadId && !delta.row
      && (!row.replyTurnId || delta.turnId === row.replyTurnId) && delta.text.trim() && row.text?.trim().startsWith(delta.text.trim())),
    frames: (): PeerPreviewBroadcast[] => [...shown.values()].map((delta) => ({ kind: "peer.preview", threadId: delta.threadId, delta: { ...delta } })),
  };
}
