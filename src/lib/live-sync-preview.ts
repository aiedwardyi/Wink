// Pure client-side state helper for volatile peer typing previews.
// Keyed by (source, threadId, turnId, itemId) with explicit character offsets:
// ignores repeated offsets, trims partial overlaps, retargets across tool rows,
// clears on matching final rows / abort / branch changes, and never flickers
// when ordinary `thread` frames arrive.
import type { CallTag } from "../../shared/live-call";
import type { Message } from "@/state/store";
import { streamAnchor } from "./send-accept";
import { streamResetFor } from "./turn-stage";

export type PeerPreviewClearReason = "completed" | "aborted" | "branch" | "replaced" | "disconnected";

export interface PeerPreviewDelta {
  source: string;
  threadId: string;
  turnId: string;
  itemId: string;
  offset: number;
  text: string;
  replace?: boolean;
  /** When this PC first had text of this answer, by its own clock. */
  at?: number;
  ended?: boolean;
  row?: string;
  passed?: boolean;
  asked?: { row: string; text: string };
}

/** Typed to its end but still on screen; `row` is its saved row, which takes its place where it shows. */
export interface PeerPreviewEnd {
  source: string;
  threadId: string;
  turnId?: string;
  itemId?: string;
  row?: string;
  /** Nothing of it is saved yet. */
  passed?: boolean;
}

export interface PeerPreviewClear {
  source: string;
  threadId: string;
  turnId?: string;
  itemId?: string;
  reason: PeerPreviewClearReason;
}

export interface PeerPreview {
  source: string;
  threadId: string;
  turnId: string;
  itemId: string;
  text: string;
  /** Exclusive end offset of the text accumulated so far. */
  nextOffset: number;
  /** When the text began; Infinity when the frame did not say, which draws it last. */
  at: number;
  /** Message id this preview renders after; advances across tool rows without flickering. */
  anchorId: string | null;
  /** Latest known active leaf on the same branch as `anchorId`. */
  branchLeafId: string | null;
  ended?: boolean;
  /** Its saved row, once that landed. */
  row?: string;
  /** The question it answers, while that waits to be saved here. */
  asked?: { row: string; text: string };
  /** A row of its own beside this PC's turn, until it leaves. */
  beside?: boolean;
  /** It stopped unsaved or a row landed after it, so it is no longer the live row's text, which the glasses read. */
  passed?: boolean;
}

export interface PeerPreviewRow {
  id: string;
  parentId?: string | null;
  role: "user" | "bot";
  kind: string;
  text?: string;
  origin?: string;
  replyTurnId?: string;
  sentAfterId?: string | null;
  tool?: { ok?: boolean };
  steered?: boolean;
  quick?: Message["quick"];
  call?: CallTag;
}

export interface PeerPreviewState {
  readonly byThread: Readonly<Record<string, Readonly<Record<string, PeerPreview>>>>;
}

export function createPeerPreviewState(): PeerPreviewState {
  return { byThread: {} };
}

export function peerPreviewKey(source: string, threadId: string, turnId: string, itemId: string): string {
  return `${source}\0${threadId}\0${turnId}\0${itemId}`;
}

export function peerPreviewsForThread(state: PeerPreviewState, threadId: string): PeerPreview[] {
  const bucket = state.byThread[threadId];
  if (!bucket) return [];
  return Object.entries(bucket)
    .map(([, preview]) => preview)
    .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
}

function withThreadBucket(
  state: PeerPreviewState,
  threadId: string,
  bucket: Record<string, PeerPreview> | null,
): PeerPreviewState {
  if (!bucket || Object.keys(bucket).length === 0) {
    if (!(threadId in state.byThread)) return state;
    const next = { ...state.byThread };
    delete next[threadId];
    return { byThread: next };
  }
  return { byThread: { ...state.byThread, [threadId]: bucket } };
}

export function applyPeerPreviewDelta(
  state: PeerPreviewState,
  delta: PeerPreviewDelta,
  anchorId: string | null = null,
): PeerPreviewState {
  if (!delta.text) return state;
  const key = peerPreviewKey(delta.source, delta.threadId, delta.turnId, delta.itemId);
  const currentBucket = state.byThread[delta.threadId];
  const existing = currentBucket?.[key];
  const end = delta.offset + delta.text.length;

  if (!existing) {
    if (delta.offset > 0 && !delta.replace) return state;
    const nextBucket = { ...currentBucket };
    nextBucket[key] = {
      source: delta.source,
      threadId: delta.threadId,
      turnId: delta.turnId,
      itemId: delta.itemId,
      text: delta.text,
      nextOffset: end,
      at: delta.at ?? Infinity,
      anchorId,
      branchLeafId: anchorId,
      ended: delta.ended,
      row: delta.row,
      passed: delta.passed,
      asked: delta.asked,
      beside: delta.ended || Object.values(nextBucket).some((entry) => entry.beside),
    };
    return withThreadBucket(state, delta.threadId, nextBucket);
  }

  let nextText: string;
  let nextOffset: number;
  if (delta.replace) {
    nextText = delta.text;
    nextOffset = end;
  } else if (end <= existing.nextOffset) {
    return state;
  } else if (delta.offset > existing.nextOffset) {
    // Do not stitch across missing characters; wait for a replacement snapshot or final row.
    return state;
  } else {
    const overlap = existing.nextOffset - delta.offset;
    nextText = existing.text + (overlap > 0 ? delta.text.slice(overlap) : delta.text);
    nextOffset = end;
  }

  const nextAnchor = existing.anchorId ?? anchorId;
  const nextBranch = existing.branchLeafId ?? anchorId;
  if (nextText === existing.text && nextOffset === existing.nextOffset && nextAnchor === existing.anchorId && nextBranch === existing.branchLeafId && !existing.ended) {
    return state;
  }
  return withThreadBucket(state, delta.threadId, {
    ...currentBucket,
    [key]: {
      ...existing,
      text: nextText,
      nextOffset,
      anchorId: nextAnchor,
      branchLeafId: nextBranch,
      ended: delta.ended,
      passed: delta.replace ? delta.passed : existing.passed,
    },
  });
}

function patchPeerPreviews(state: PeerPreviewState, threadId: string, patch: (entry: PeerPreview) => PeerPreview): PeerPreviewState {
  const bucket = state.byThread[threadId] ?? {};
  const next = Object.fromEntries(Object.entries(bucket).map(([key, entry]) => [key, patch(entry)]));
  return Object.keys(bucket).some((key) => next[key] !== bucket[key]) ? withThreadBucket(state, threadId, next) : state;
}

export function endPeerPreview(state: PeerPreviewState, { source, threadId, turnId, itemId, row, passed }: PeerPreviewEnd): PeerPreviewState {
  return patchPeerPreviews(state, threadId, (entry) => entry.source === source && (turnId ?? entry.turnId) === entry.turnId && (itemId ?? entry.itemId) === entry.itemId
    ? { ...entry, ended: true, row: row ?? entry.row, passed: passed ?? entry.passed, beside: passed ?? entry.beside } : entry);
}

/** A turn runs here: the lines typed meanwhile are rows of their own. */
export function besidePeerPreviews(state: PeerPreviewState, threadId: string): PeerPreviewState {
  return patchPeerPreviews(state, threadId, (entry) => entry.beside ? entry : { ...entry, beside: true });
}

export function clearPeerPreview(state: PeerPreviewState, clear: PeerPreviewClear): PeerPreviewState {
  const bucket = state.byThread[clear.threadId];
  if (!bucket) return state;
  let changed = false;
  const nextBucket: Record<string, PeerPreview> = {};
  for (const [key, entry] of Object.entries(bucket)) {
    const matches = entry.source === clear.source
      && (clear.turnId === undefined || entry.turnId === clear.turnId)
      && (clear.itemId === undefined || entry.itemId === clear.itemId);
    if (matches) changed = true;
    else nextBucket[key] = entry;
  }
  return changed ? withThreadBucket(state, clear.threadId, nextBucket) : state;
}

export function clearPeerPreviewsForSource(state: PeerPreviewState, source: string): PeerPreviewState {
  let changed = false;
  const nextByThread: Record<string, Readonly<Record<string, PeerPreview>>> = {};
  for (const [threadId, bucket] of Object.entries(state.byThread)) {
    const kept: Record<string, PeerPreview> = {};
    let bucketChanged = false;
    for (const [key, entry] of Object.entries(bucket)) {
      if (entry.source === source) {
        changed = true;
        bucketChanged = true;
      } else {
        kept[key] = entry;
      }
    }
    if (Object.keys(kept).length > 0) {
      nextByThread[threadId] = bucketChanged ? kept : bucket;
    }
  }
  return changed ? { byThread: nextByThread } : state;
}

export function reconcilePeerPreviewRow(
  state: PeerPreviewState,
  threadId: string,
  row: PeerPreviewRow,
  previousTailId: string | null = null,
  imported = true,
  waitForThread = false,
): PeerPreviewState {
  const bucket = state.byThread[threadId];
  if (!bucket) return state;

  const reset = streamResetFor(row);
  const afterTurns = streamAnchor(row.sentAfterId)?.turn.split(",");
  // tool rows, helpers' notes, launches: a bot row with no answer text never ends the typing
  const carries = (row.role === "bot" && row.kind !== "text")
    || row.quick?.state === "answer"
    || (row.role === "user" && (row.steered === true || row.quick?.state === "asked"));
  const clearsOnUser = row.role === "user" && row.steered !== true && row.quick?.state !== "asked";

  let changed = false;
  const nextBucket: Record<string, PeerPreview> = {};
  for (const [key, entry] of Object.entries(bucket)) {
    const sameSource = !row.origin || entry.source === row.origin;
    const followsPreview = afterTurns?.includes(entry.turnId) || (reset === "stream" && row.replyTurnId && row.replyTurnId !== entry.turnId);
    if (!followsPreview && (reset === "stream" || clearsOnUser) && sameSource) {
      if (!entry.beside && (imported || !clearsOnUser)) {
        // An imported reply stays off the selected path until its thread frame arrives.
        if (waitForThread && !clearsOnUser) nextBucket[key] = { ...entry, ended: true, row: row.id };
        changed = true;
      } else {
        nextBucket[key] = entry.passed ? entry : { ...entry, beside: true, passed: true };
        changed ||= !entry.passed;
      }
      continue;
    }
    if (followsPreview || (carries && sameSource)) {
      const follows = entry.anchorId === null
        || entry.anchorId === previousTailId
        || entry.anchorId === (row.parentId ?? null);
      if (follows && (entry.anchorId !== row.id || entry.branchLeafId !== row.id)) {
        nextBucket[key] = { ...entry, anchorId: row.id, branchLeafId: row.id };
        changed = true;
        continue;
      }
    }
    nextBucket[key] = entry;
  }
  return changed ? withThreadBucket(state, threadId, nextBucket) : state;
}

export function reconcilePeerPreviewThreadFrame(
  state: PeerPreviewState,
  frame: { threadId: string; activeLeafId: string | null; activePathIds?: ReadonlySet<string> | readonly string[] },
): PeerPreviewState {
  const bucket = state.byThread[frame.threadId];
  if (!bucket) return state;

  const pathSet = frame.activePathIds
    ? (frame.activePathIds instanceof Set ? frame.activePathIds : new Set(frame.activePathIds))
    : null;

  let changed = false;
  const nextBucket: Record<string, PeerPreview> = {};
  for (const [key, entry] of Object.entries(bucket)) {
    if (entry.row && !entry.beside) {
      changed = true;
      continue;
    }
    if (frame.activeLeafId === null) {
      if (entry.anchorId !== null) {
        changed = true;
        continue;
      }
      nextBucket[key] = entry;
      continue;
    }
    if (entry.anchorId === null || entry.anchorId === frame.activeLeafId || entry.branchLeafId === frame.activeLeafId) {
      nextBucket[key] = entry;
      continue;
    }
    if (!pathSet) {
      // Ordinary `thread` frames omit ancestry; preserve previews here to avoid flicker.
      nextBucket[key] = entry;
      continue;
    }
    if (!pathSet.has(entry.anchorId)) {
      changed = true;
      continue;
    }
    nextBucket[key] = { ...entry, branchLeafId: frame.activeLeafId };
    changed = true;
  }
  return changed ? withThreadBucket(state, frame.threadId, nextBucket) : state;
}
