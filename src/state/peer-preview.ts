// Another PC's answer as it types, shown in the same live row this PC's own answers type into.
// Volatile: never saved, never mixed into this PC's own stream, gone once the saved row lands.
import { useMemo, useRef, useState } from "react";

import {
  applyPeerPreviewDelta,
  clearPeerPreview,
  createPeerPreviewState,
  peerPreviewsForThread,
  reconcilePeerPreviewRow,
  reconcilePeerPreviewThreadFrame,
  type PeerPreviewClear,
  type PeerPreviewDelta,
  type PeerPreviewRow,
  type PeerPreviewState,
} from "@/lib/live-sync-preview";
import { currentTurnId, type TurnStreamState } from "@/lib/turn-stage";

export type PeerPreviewFrame = { kind: "peer.preview"; threadId: string; delta?: PeerPreviewDelta; clear?: PeerPreviewClear };

/** This PC's stream with other PCs' previews drawn into chats that have no answer of their own typing. */
export function withPeerPreviews(stream: TurnStreamState, peers: PeerPreviewState, tailFor: (threadId: string) => string | undefined): TurnStreamState {
  let shown = stream;
  for (const threadId of Object.keys(peers.byThread)) {
    if (stream.streaming[threadId] !== undefined) continue;
    const preview = peerPreviewsForThread(peers, threadId).find((entry) => entry.text);
    if (!preview) continue;
    if (shown === stream) shown = { ...stream, streaming: { ...stream.streaming }, replyTurnId: { ...stream.replyTurnId }, turn: { ...stream.turn }, reveal: { ...stream.reveal } };
    shown.streaming[threadId] = preview.text;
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
  return state;
}

export function usePeerPreviews(stream: TurnStreamState, tailFor: (threadId: string) => string | undefined) {
  const [peers, setPeers] = useState<PeerPreviewState>(createPeerPreviewState);
  const tail = useRef(tailFor);
  tail.current = tailFor;
  const shown = useMemo(() => withPeerPreviews(stream, peers, (threadId) => tail.current(threadId)), [stream, peers]);
  const update = useMemo(() => ({
    frame: (frame: PeerPreviewFrame) => setPeers((prev) => applyPeerPreviewFrame(prev, frame, tail.current(frame.threadId))),
    /** Call before the row is added: a row that carries the answer moves the preview, a saved answer ends it. */
    row: (threadId: string, row: PeerPreviewRow, previousTail: string | undefined) =>
      setPeers((prev) => reconcilePeerPreviewRow(prev, threadId, row, previousTail ?? null)),
    thread: (threadId: string, activeLeafId: string | null) =>
      setPeers((prev) => reconcilePeerPreviewThreadFrame(prev, { threadId, activeLeafId })),
    reset: () => setPeers((prev) => Object.keys(prev.byThread).length ? createPeerPreviewState() : prev),
  }), []);
  return { shown, ...update };
}
