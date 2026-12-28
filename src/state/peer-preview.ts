// Another PC's answer as it types, shown in the same live row this PC's own answers type into.
// Volatile: never saved, never mixed into this PC's own stream, gone once the saved row lands.
import { useMemo, useRef, useState } from "react";

import {
  applyPeerPreviewDelta,
  besidePeerPreviews,
  clearPeerPreview,
  createPeerPreviewState,
  endPeerPreview,
  peerPreviewsForThread,
  reconcilePeerPreviewRow,
  reconcilePeerPreviewThreadFrame,
  type PeerPreviewClear,
  type PeerPreviewDelta,
  type PeerPreviewEnd,
  type PeerPreviewRow,
  type PeerPreviewState,
} from "@/lib/live-sync-preview";
import { currentTurnId, type TurnStreamState } from "@/lib/turn-stage";

export type PeerPreviewFrame = { kind: "peer.preview"; threadId: string; delta?: PeerPreviewDelta; clear?: PeerPreviewClear; ended?: PeerPreviewEnd };

/** Overlapping replies keep their own rows until their saved rows show. */
export function withTurnsHere(peers: PeerPreviewState, stream: TurnStreamState): PeerPreviewState {
  return Object.entries(peers.byThread).reduce((next, [threadId, bucket]) => {
    const lines = Object.values(bucket);
    const overlaps = lines.some((line) => line.source !== lines[0].source);
    return overlaps || stream.signal[threadId] !== undefined || stream.streaming[threadId] !== undefined ? besidePeerPreviews(next, threadId) : next;
  }, peers);
}

/** This PC's stream with other PCs' previews: rows beside a turn here, else drawn into chats that have no answer of their own typing. */
export function withPeerPreviews(stream: TurnStreamState, peers: PeerPreviewState, tailFor: (threadId: string) => string | undefined): TurnStreamState {
  let shown = stream;
  for (const threadId of Object.keys(peers.byThread)) {
    const lines = peerPreviewsForThread(peers, threadId);
    const beside = lines.filter((entry) => entry.beside);
    const preview = stream.streaming[threadId] !== undefined ? undefined
      : lines.find((entry) => !entry.passed && entry === lines.findLast((other) => other.source === entry.source));
    if (!preview && !beside.length) continue;
    if (shown === stream) shown = { ...stream, streaming: { ...stream.streaming }, replyTurnId: { ...stream.replyTurnId }, turn: { ...stream.turn }, reveal: { ...stream.reveal }, beside: {} };
    if (beside.length) shown.beside![threadId] = beside;
    if (!preview) continue;
    shown.streaming[threadId] = preview.text;
    if (preview.beside) {
      shown.reveal![threadId] = { whole: 0, beside: true };
      continue;
    }
    shown.replyTurnId![threadId] = preview.turnId;
    shown.turn![threadId] = currentTurnId(stream, threadId, preview.anchorId ?? tailFor(threadId));
    // The live row shows with no turn here; a turn that does run here keeps its own waiting state.
    shown.reveal![threadId] = { whole: 0, ended: true, peerAt: preview.at };
  }
  return shown;
}

export function applyPeerPreviewFrame(state: PeerPreviewState, frame: PeerPreviewFrame, tail: string | undefined): PeerPreviewState {
  if (frame.delta) return applyPeerPreviewDelta(state, frame.delta, tail ?? null);
  if (frame.clear) return clearPeerPreview(state, frame.clear);
  if (frame.ended) return endPeerPreview(state, frame.ended);
  return state;
}

export function usePeerPreviews(stream: TurnStreamState, tailFor: (threadId: string) => string | undefined) {
  const [held, setPeers] = useState<PeerPreviewState>(createPeerPreviewState);
  const peers = withTurnsHere(held, stream);
  // Render-phase setState: the next stream may have no turn left to tell these lines by.
  if (peers !== held) setPeers(peers);
  const tail = useRef(tailFor);
  tail.current = tailFor;
  const shown = useMemo(() => withPeerPreviews(stream, peers, (threadId) => tail.current(threadId)), [stream, peers]);
  const update = useMemo(() => ({
    frame: (frame: PeerPreviewFrame) => setPeers((prev) => applyPeerPreviewFrame(prev, frame, tail.current(frame.threadId))),
    /** Call before the row is added: a row that carries the answer moves the preview, a saved answer ends it. */
    row: (threadId: string, row: PeerPreviewRow, previousTail: string | undefined, imported = false, waitForThread = false) =>
      setPeers((prev) => reconcilePeerPreviewRow(prev, threadId, row, previousTail ?? null, imported, waitForThread)),
    thread: (threadId: string, activeLeafId: string | null) =>
      setPeers((prev) => reconcilePeerPreviewThreadFrame(prev, { threadId, activeLeafId })),
    reset: () => setPeers((prev) => Object.keys(prev.byThread).length ? createPeerPreviewState() : prev),
  }), []);
  return { shown, ...update };
}
