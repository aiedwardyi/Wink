// SSE peer-feed producer for live chat sync.
// Streams masked assistant preview deltas and post-commit local sync packets
// with per-client eligibility rechecks, replay cursoring, bounded backpressure,
// and preview coalescing so a slow receiver never stalls local commits.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { StreamSecretMasker } from "../../shared/redact.ts";
import { realClock, type Cancel, type Clock } from "../phone-relay/clock.ts";
import { keepRelayPlace } from "../phone-relay/via.ts";
import { THREAD_SYNC_V2_HEAD_BYTES } from "../thread-sync-v2.ts";
import type { RawSyncPacket } from "../thread-sync-v2-engine.ts";
import type { LiveThreadProgress, LocalCommitNotice } from "../thread-sync-v2-store.ts";
import {
  LIVE_SYNC_AUTH_HEADER,
  LIVE_SYNC_CHALLENGE_PATH,
  LIVE_SYNC_FEED_PATH,
  LIVE_SYNC_OWNER_PROOF_HEADER,
  refuseLiveSync,
  type LiveSyncAuth,
  type LiveSyncChallengeResponse,
  type VerifiedPeerSession,
} from "./auth.ts";
import {
  formatLiveSyncCursor,
  LIVE_SYNC_MAX_DELTA_CHARS,
  LIVE_SYNC_MAX_FRAME_BYTES,
  LIVE_SYNC_MAX_PACKETS_PER_FRAME,
  LIVE_SYNC_MAX_THREADS_PER_PROGRESS,
  LIVE_SYNC_PROTOCOL_VERSION,
  LIVE_SYNC_REPLAY_LIMIT,
  liveSyncFrameSchema,
  parseLiveSyncCursor,
  type LiveCardDecision,
  type LiveCardFrame,
  type LiveMissingAsk,
  type LiveMissingFrame,
  type LiveSyncDeltaFrame,
  type LiveSyncFrame,
  type LiveSyncHelloFrame,
  type LiveSyncPacketsFrame,
  type LiveSyncPreviewClearFrame,
  type LiveSyncPreviewClearReason,
} from "./protocol.ts";

const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_REPLAY_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PENDING_FRAMES = 256;
const DEFAULT_MAX_PENDING_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CLIENTS = 16;
const DEFAULT_CHALLENGE_MAX_BYTES = 4_096;
// Room left in a frame for the hello/progress fields around the thread list.
const PROGRESS_FRAME_ENVELOPE_BYTES = 4_096;

export interface LocalPacketRange {
  botSyncId: string;
  threadId: string;
  writerId: string;
  packets: RawSyncPacket[];
}

export interface LiveSyncPacketSource {
  readonly writerId: string;
  localPackets(threadId: string, afterSeq?: number, limit?: number, maxBytes?: number): LocalPacketRange | null;
  progress(): LiveThreadProgress[];
}

export interface LiveSyncDeltaInput {
  threadId: string;
  turnId: string;
  itemId: string;
  text: string;
  streamKind?: string;
}

export interface LiveSyncFeedStats {
  clients: number;
  coalescedDeltas: number;
  droppedPreviews: number;
  evictedSlowClients: number;
  lastSeq: number;
  streamId: string;
}

export interface LiveSyncFeedOptions {
  auth: LiveSyncAuth;
  source: LiveSyncPacketSource;
  streamId?: string;
  clock?: Clock;
  heartbeatMs?: number;
  replayLimit?: number;
  replayMaxBytes?: number;
  maxPendingFrames?: number;
  maxPendingBytes?: number;
  maxClients?: number;
  maxPacketFrameBytes?: number;
  challengeMaxBytes?: number;
  isThreadEligible?(threadId: string): boolean;
  cardPeerClosed?(deviceId: string): void;
  /** A PC that answers questions for missed packets began or stopped reading this feed. */
  missingPeer?(deviceId: string, reads: boolean): void;
}

export interface LiveSyncFeed {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Whether a delta for this chat reaches a peer now, or keeps current a preview a peer is missing part of. */
  hears(threadId: string): boolean;
  /** True when the preview took this text, including text still held by the masker. */
  publishDelta(input: LiveSyncDeltaInput): boolean;
  publishCommit(commit: LocalCommitNotice): void;
  clearPreview(input: { threadId: string; turnId?: string; itemId?: string; reason: LiveSyncPreviewClearReason }): void;
  publishProgress(): void;
  sendCard(deviceId: string, frame: LiveCardFrame): boolean;
  sendDecision(deviceId: string, frame: LiveCardDecision): "forwarded" | "offline" | "forbidden";
  sendMissing(deviceId: string, frame: LiveMissingFrame): boolean;
  /** Whether that PC's way back is open, the only way it hears a question. */
  canAsk(deviceId: string): boolean;
  /** Sends the PC the first page of this PC's own packets it asked for, or says there is none. */
  answerMissing(deviceId: string, ask: LiveMissingAsk): void;
  recheckEligibility(): number;
  stats(): LiveSyncFeedStats;
  close(): void;
}

interface QueuedFrame {
  kind: LiveSyncFrame["kind"];
  sse: string;
  bytes: number;
  threadId?: string;
  through?: LiveThreadProgress;
  previewKey?: string;
  delta?: LiveSyncDeltaFrame;
  clear?: LiveSyncPreviewClearFrame;
}

interface ReplaySlot {
  seq: number;
  frame: QueuedFrame;
}

interface FeedClient {
  res: ServerResponse;
  decisions: boolean;
  session: VerifiedPeerSession;
  draining: boolean;
  queue: QueuedFrame[];
  queuedBytes: number;
  closed: boolean;
  cancelHeartbeat: Cancel | null;
  /** Previews this peer has every update of; any other preview gets a full-text refresh first. */
  previews: Set<string>;
  /** Progress chunks still to send, written only as the socket drains and kept out of the pending-bytes cap. */
  progress: LiveThreadProgress[][];
  /** Missed frames a resume still has to send, paced the same way. */
  replay: QueuedFrame[];
  /** The page of missed packets this peer asked for last, sent the same way. */
  answer: QueuedFrame | null;
}

interface MaskerEntry {
  masker: StreamSecretMasker;
  offset: number;
  /** Last masked characters sent, enough for one full-text refresh frame. */
  tail: string;
  threadId: string;
  turnId: string;
  itemId: string;
}

function previewKeyFor(threadId: string, turnId: string, itemId: string): string {
  return `${threadId}\0${turnId}\0${itemId}`;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (!value) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function encodeSse(frame: LiveSyncFrame, cursor?: string) {
  const payload = JSON.stringify(frame);
  const sse = cursor ? `id: ${cursor}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`;
  return { sse, bytes: Buffer.byteLength(sse, "utf8") };
}

function refused(res: ServerResponse): true {
  refuseLiveSync(res);
  return true;
}

function sendJson(res: ServerResponse, status: number, body: LiveSyncChallengeResponse): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

export function readTextBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks, size).toString("utf8")));
    req.on("error", () => finish(null));
  });
}

function splitPacketChunks(packets: readonly RawSyncPacket[], maxBytes: number): RawSyncPacket[][] {
  const chunks: RawSyncPacket[][] = [];
  let current: RawSyncPacket[] = [];
  let currentBytes = 0;
  for (const packet of packets) {
    const decodedBytes = Math.floor((packet.bytes.length * 3) / 4);
    if (current.length > 0 && (currentBytes + decodedBytes > maxBytes || current.length >= LIVE_SYNC_MAX_PACKETS_PER_FRAME)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(packet);
    currentBytes += decodedBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// Big accounts outgrow one frame, so progress goes out as several frames a receiver accepts.
function splitProgress(threads: readonly LiveThreadProgress[]): LiveThreadProgress[][] {
  const budget = LIVE_SYNC_MAX_FRAME_BYTES - PROGRESS_FRAME_ENVELOPE_BYTES;
  const chunks: LiveThreadProgress[][] = [];
  let current: LiveThreadProgress[] = [];
  let currentBytes = 0;
  for (const thread of threads) {
    const bytes = Buffer.byteLength(JSON.stringify(thread), "utf8") + 1;
    if (current.length > 0 && (currentBytes + bytes > budget || current.length >= LIVE_SYNC_MAX_THREADS_PER_PROGRESS)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(thread);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function createLiveSyncFeed(options: LiveSyncFeedOptions): LiveSyncFeed {
  const { auth, source } = options;
  const clock = options.clock ?? realClock;
  const streamId = options.streamId ?? randomBytes(6).toString("hex");
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const replayLimit = options.replayLimit ?? LIVE_SYNC_REPLAY_LIMIT;
  const replayMaxBytes = options.replayMaxBytes ?? DEFAULT_REPLAY_BYTES;
  const maxPendingFrames = options.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES;
  const maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES;
  const maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS;
  const maxPacketFrameBytes = options.maxPacketFrameBytes ?? THREAD_SYNC_V2_HEAD_BYTES;
  const challengeMaxBytes = options.challengeMaxBytes ?? DEFAULT_CHALLENGE_MAX_BYTES;

  const clients = new Set<FeedClient>();
  const cardClients = new Map<string, FeedClient>();
  const missingClients = new Map<string, FeedClient>();
  const maskers = new Map<string, MaskerEntry>();
  const replayBuffer: ReplaySlot[] = [];
  const publishedSeq = new Map<string, number>();
  const dirtyThreads = new Set<string>();
  const deletedThreads = new Set<string>();
  let flushHandle: ReturnType<typeof setImmediate> | null = null;
  let replayBytes = 0;
  let replayFloor = 0;
  let lastSeq = 0;
  let everConnected = false;
  let closed = false;
  let coalescedDeltas = 0;
  let droppedPreviews = 0;
  let evictedSlowClients = 0;

  function closeClient(client: FeedClient): void {
    if (client.closed) return;
    client.closed = true;
    client.cancelHeartbeat?.();
    client.cancelHeartbeat = null;
    client.queue.length = 0;
    client.queuedBytes = 0;
    client.replay.length = 0;
    clients.delete(client);
    const peer = client.session.peerDeviceId;
    if (cardClients.get(peer) === client) {
      cardClients.delete(peer);
      options.cardPeerClosed?.(peer);
    }
    if (missingClients.get(peer) === client) {
      missingClients.delete(peer);
      options.missingPeer?.(peer, false);
    }
    try {
      client.res.destroy();
    } catch {
      // Socket may already be torn down.
    }
  }

  function removeQueuedAt(client: FeedClient, index: number): QueuedFrame {
    const [removed] = client.queue.splice(index, 1);
    client.queuedBytes -= removed!.bytes;
    return removed!;
  }

  function evictVolatile(client: FeedClient): boolean {
    for (let i = 0; i < client.queue.length; i++) {
      const kind = client.queue[i]!.kind;
      if (kind === "delta" || kind === "heartbeat") {
        const removed = removeQueuedAt(client, i);
        if (kind === "delta") {
          droppedPreviews++;
          if (removed.previewKey) client.previews.delete(removed.previewKey);
        }
        return true;
      }
    }
    return false;
  }

  function clearMatches(entry: QueuedFrame, clear: LiveSyncPreviewClearFrame): boolean {
    if (entry.kind !== "delta" || !entry.delta || entry.delta.threadId !== clear.threadId) return false;
    if (clear.turnId !== undefined && entry.delta.turnId !== clear.turnId) return false;
    if (clear.itemId !== undefined && entry.delta.itemId !== clear.itemId) return false;
    return true;
  }

  function writeNow(client: FeedClient, frame: QueuedFrame): boolean {
    try {
      const ok = client.res.write(frame.sse);
      if (!ok) client.draining = true;
      return true;
    } catch {
      closeClient(client);
      return false;
    }
  }

  /** Returns false when the frame will never reach this client. */
  function enqueue(client: FeedClient, frame: QueuedFrame): boolean {
    if (client.closed) return false;
    if (!auth.isSessionEligible(client.session)) {
      closeClient(client);
      return false;
    }
    if (!client.draining && client.queue.length === 0 && client.progress.length === 0 && client.replay.length === 0 && !client.answer) {
      return writeNow(client, frame);
    }
    if (frame.kind === "heartbeat") return false;

    if (frame.kind === "delta" && frame.delta && frame.previewKey) {
      for (let i = client.queue.length - 1; i >= 0; i--) {
        const queued = client.queue[i]!;
        if (queued.threadId === frame.threadId && (queued.kind === "packets" || queued.kind === "preview.clear")) break;
        if (queued.kind === "delta" && queued.previewKey === frame.previewKey && queued.delta) {
          const contiguous = queued.delta.offset + queued.delta.text.length === frame.delta.offset;
          const mergedLength = queued.delta.text.length + frame.delta.text.length;
          if (contiguous && mergedLength <= LIVE_SYNC_MAX_DELTA_CHARS) {
            const merged: LiveSyncDeltaFrame = { ...queued.delta, text: queued.delta.text + frame.delta.text };
            const encoded = encodeSse(merged);
            client.queuedBytes += encoded.bytes - queued.bytes;
            queued.delta = merged;
            queued.sse = encoded.sse;
            queued.bytes = encoded.bytes;
            coalescedDeltas++;
            return true;
          }
          break;
        }
      }
      while (client.queue.length >= maxPendingFrames || client.queuedBytes + frame.bytes > maxPendingBytes) {
        if (!evictVolatile(client)) {
          droppedPreviews++;
          return false;
        }
      }
      client.queue.push(frame);
      client.queuedBytes += frame.bytes;
      return true;
    }

    if (frame.kind === "preview.clear" && frame.clear) {
      for (let i = client.queue.length - 1; i >= 0; i--) {
        const queued = client.queue[i]!;
        if (clearMatches(queued, frame.clear)) {
          removeQueuedAt(client, i);
          droppedPreviews++;
        } else if (queued.kind === "preview.clear" && queued.sse === frame.sse) {
          removeQueuedAt(client, i);
        }
      }
    }

    while (client.queue.length >= maxPendingFrames || client.queuedBytes + frame.bytes > maxPendingBytes) {
      if (!evictVolatile(client)) {
        evictedSlowClients++;
        closeClient(client);
        return false;
      }
    }
    client.queue.push(frame);
    client.queuedBytes += frame.bytes;
    return true;
  }

  function flushClient(client: FeedClient): void {
    if (client.closed) return;
    client.draining = false;
    pump(client);
  }

  // Missed frames go first, then progress, so progress names only what the frames did not bring; one chunk per drain, so a big account never piles megabytes into the queue.
  function pump(client: FeedClient): void {
    while (client.replay.length > 0 && !client.closed && !client.draining) {
      if (!auth.isSessionEligible(client.session)) {
        closeClient(client);
        return;
      }
      if (!writeNow(client, client.replay.shift()!)) return;
    }
    while (client.progress.length > 0 && !client.closed && !client.draining) {
      if (!auth.isSessionEligible(client.session)) {
        closeClient(client);
        return;
      }
      if (!writeNow(client, progressFrame(client.progress.shift()!))) return;
    }
    if (client.answer && !client.closed && !client.draining) {
      if (!auth.isSessionEligible(client.session)) {
        closeClient(client);
        return;
      }
      const { answer } = client;
      client.answer = null;
      if (!writeNow(client, answer)) return;
    }
    if (client.draining) return;
    while (client.queue.length > 0 && !client.closed) {
      if (!auth.isSessionEligible(client.session)) {
        closeClient(client);
        return;
      }
      const next = removeQueuedAt(client, 0);
      if (!writeNow(client, next)) return;
      if (client.draining) return;
    }
  }

  function scheduleHeartbeat(client: FeedClient): void {
    if (closed || client.closed || heartbeatMs <= 0) return;
    client.cancelHeartbeat = clock.schedule(heartbeatMs, () => {
      client.cancelHeartbeat = null;
      if (closed || client.closed) return;
      const frame: LiveSyncFrame = { v: LIVE_SYNC_PROTOCOL_VERSION, kind: "heartbeat", now: clock.now() };
      const encoded = encodeSse(frame);
      enqueue(client, { kind: "heartbeat", sse: encoded.sse, bytes: encoded.bytes });
      scheduleHeartbeat(client);
    });
  }

  function recordReplay(frame: QueuedFrame, seq: number): void {
    if (replayLimit <= 0 || replayMaxBytes <= 0 || frame.bytes > replayMaxBytes) {
      replayFloor = seq;
      replayBuffer.length = 0;
      replayBytes = 0;
      return;
    }
    replayBuffer.push({ seq, frame });
    replayBytes += frame.bytes;
    while (replayBuffer.length > replayLimit || replayBytes > replayMaxBytes) {
      const evicted = replayBuffer.shift()!;
      replayBytes -= evicted.frame.bytes;
      replayFloor = evicted.seq;
    }
  }

  function broadcast(frame: QueuedFrame): void {
    for (const client of clients) enqueue(client, { ...frame });
  }

  function deltaFrame(entry: MaskerEntry, previewKey: string, offset: number, text: string, replace: boolean): QueuedFrame {
    const delta: LiveSyncDeltaFrame = {
      v: LIVE_SYNC_PROTOCOL_VERSION,
      kind: "delta",
      source: auth.deviceId,
      threadId: entry.threadId,
      turnId: entry.turnId,
      itemId: entry.itemId,
      offset,
      text,
    };
    if (replace) delta.replace = true;
    const encoded = encodeSse(delta);
    return { kind: "delta", sse: encoded.sse, bytes: encoded.bytes, threadId: entry.threadId, previewKey, delta };
  }

  function emitMaskedText(entry: MaskerEntry, masked: string): void {
    if (!masked) return;
    const previewKey = previewKeyFor(entry.threadId, entry.turnId, entry.itemId);
    for (let index = 0; index < masked.length; index += LIVE_SYNC_MAX_DELTA_CHARS) {
      const slice = masked.slice(index, index + LIVE_SYNC_MAX_DELTA_CHARS);
      const offset = entry.offset;
      entry.offset += slice.length;
      entry.tail = (entry.tail + slice).slice(-LIVE_SYNC_MAX_DELTA_CHARS);
      const next = deltaFrame(entry, previewKey, offset, slice, false);
      let refresh: QueuedFrame | null = null;
      for (const client of clients) {
        const missed = offset > 0 && !client.previews.has(previewKey);
        if (missed && entry.offset > entry.tail.length) continue;
        const frame = missed ? (refresh ??= deltaFrame(entry, previewKey, 0, entry.tail, true)) : next;
        if (enqueue(client, { ...frame })) client.previews.add(previewKey);
        else client.previews.delete(previewKey);
      }
    }
  }

  function hears(threadId: string): boolean {
    if (closed || !everConnected) return false;
    if (clients.size > 0) return true;
    for (const entry of maskers.values()) if (entry.threadId === threadId) return true;
    return false;
  }

  function flushPendingCommits(): void {
    if (!flushHandle) return;
    clearImmediate(flushHandle);
    flushDirtyThreads();
  }

  function publishDelta(input: LiveSyncDeltaInput): boolean {
    if (closed || !everConnected) return false;
    if (input.streamKind !== undefined && input.streamKind !== "assistant_text") return false;
    if (!input.text) return false;
    if (options.isThreadEligible && !options.isThreadEligible(input.threadId)) return false;

    const key = previewKeyFor(input.threadId, input.turnId, input.itemId);
    let entry = maskers.get(key);
    if (!entry) {
      // With no peer, only a preview one already has part of is kept current, so its refresh says what the answer says.
      if (clients.size === 0) return false;
      // A late question would clear the new reply as a branch change on the peer.
      if (dirtyThreads.has(input.threadId)) flushPendingCommits();
      entry = {
        masker: new StreamSecretMasker(),
        offset: 0,
        tail: "",
        threadId: input.threadId,
        turnId: input.turnId,
        itemId: input.itemId,
      };
      maskers.set(key, entry);
    }
    emitMaskedText(entry, entry.masker.push(input.text));
    return true;
  }

  function clearPreview(input: { threadId: string; turnId?: string; itemId?: string; reason: LiveSyncPreviewClearReason }): void {
    if (closed || !everConnected) return;
    for (const [key, entry] of maskers) {
      if (entry.threadId !== input.threadId) continue;
      if (input.turnId !== undefined && entry.turnId !== input.turnId) continue;
      if (input.itemId !== undefined && entry.itemId !== input.itemId) continue;
      maskers.delete(key);
      if (input.reason === "completed") {
        const tail = entry.masker.flush();
        emitMaskedText(entry, tail);
      }
      for (const client of clients) client.previews.delete(key);
    }
    // The reply's saved rows go out before the clear, so a peer never shows a gap between preview and row.
    flushPendingCommits();
    if (clients.size === 0 && replayLimit <= 0) return;
    const seq = ++lastSeq;
    const cursor = formatLiveSyncCursor(streamId, seq);
    const clear: LiveSyncPreviewClearFrame = {
      v: LIVE_SYNC_PROTOCOL_VERSION,
      kind: "preview.clear",
      source: auth.deviceId,
      threadId: input.threadId,
      reason: input.reason,
    };
    if (input.turnId !== undefined) clear.turnId = input.turnId;
    if (input.itemId !== undefined) clear.itemId = input.itemId;
    const encoded = encodeSse(clear, cursor);
    const queued: QueuedFrame = { kind: "preview.clear", sse: encoded.sse, bytes: encoded.bytes, threadId: input.threadId, clear };
    recordReplay(queued, seq);
    broadcast(queued);
  }

  function packetsFrame(range: LocalPacketRange, packets: RawSyncPacket[], cursor?: string): QueuedFrame {
    const frame: LiveSyncPacketsFrame = {
      v: LIVE_SYNC_PROTOCOL_VERSION,
      kind: "packets",
      source: auth.deviceId,
      botSyncId: range.botSyncId,
      threadId: range.threadId,
      writerId: range.writerId,
      firstSeq: packets[0]!.seq,
      lastSeq: packets.at(-1)!.seq,
      packets,
    };
    const encoded = encodeSse(frame, cursor);
    const through = { threadId: range.threadId, botSyncId: range.botSyncId, seen: { [range.writerId]: frame.lastSeq } };
    return { kind: "packets", sse: encoded.sse, bytes: encoded.bytes, threadId: range.threadId, through };
  }

  function flushDirtyThreads(): void {
    flushHandle = null;
    if (closed || !everConnected) {
      dirtyThreads.clear();
      return;
    }
    const threads = [...dirtyThreads];
    dirtyThreads.clear();
    for (const threadId of threads) {
      if (!deletedThreads.delete(threadId) && options.isThreadEligible && !options.isThreadEligible(threadId)) continue;
      let cursorSeq = publishedSeq.get(threadId) ?? 0;
      for (;;) {
        const range = source.localPackets(threadId, cursorSeq, LIVE_SYNC_MAX_PACKETS_PER_FRAME);
        if (!range || range.packets.length === 0) break;
        const chunks = splitPacketChunks(range.packets, maxPacketFrameBytes);
        for (const chunk of chunks) {
          const seq = ++lastSeq;
          const cursor = formatLiveSyncCursor(streamId, seq);
          const queued = packetsFrame(range, chunk, cursor);
          recordReplay(queued, seq);
          broadcast(queued);
        }
        cursorSeq = range.packets.at(-1)!.seq;
        publishedSeq.set(threadId, cursorSeq);
        if (range.packets.length < LIVE_SYNC_MAX_PACKETS_PER_FRAME) break;
      }
    }
  }

  function publishCommit(commit: LocalCommitNotice): void {
    if (closed || !everConnected) return;
    if (commit.writerId !== source.writerId) return;
    // A deleted chat has no task left to check; the chat sync store committed it on the mapping it had.
    if (commit.deleted) deletedThreads.add(commit.threadId);
    else if (options.isThreadEligible && !options.isThreadEligible(commit.threadId)) return;
    const prior = publishedSeq.get(commit.threadId);
    if (prior === undefined) publishedSeq.set(commit.threadId, Math.max(0, commit.firstSeq - 1));
    dirtyThreads.add(commit.threadId);
    if (!flushHandle) {
      flushHandle = setImmediate(flushDirtyThreads);
      flushHandle.unref();
    }
  }

  function progressFrame(threads: LiveThreadProgress[]): QueuedFrame {
    const frame: LiveSyncFrame = {
      v: LIVE_SYNC_PROTOCOL_VERSION,
      kind: "progress",
      source: auth.deviceId,
      writerId: source.writerId,
      threads,
    };
    const encoded = encodeSse(frame);
    return { kind: "progress", sse: encoded.sse, bytes: encoded.bytes };
  }

  function publishProgress(): void {
    if (closed || clients.size === 0) return;
    const chunks = splitProgress(source.progress());
    for (const client of clients) {
      // Newer progress replaces any not yet sent; it covers every chat again.
      client.progress = chunks.length > 0 ? [...chunks] : [[]];
      if (!client.draining && client.queue.length === 0) pump(client);
    }
  }

  function recheckEligibility(): number {
    let removed = 0;
    for (const client of clients) {
      if (!auth.isSessionEligible(client.session)) {
        closeClient(client);
        removed++;
      }
    }
    return removed;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "https://live-sync.invalid");
    const method = req.method ?? "GET";
    if (url.pathname !== LIVE_SYNC_CHALLENGE_PATH && url.pathname !== LIVE_SYNC_FEED_PATH) return false;
    // Every refusal is the same plain 403, so a caller learns nothing about which check stopped it.
    if (closed) return refused(res);

    if (url.pathname === LIVE_SYNC_CHALLENGE_PATH) {
      if (method !== "POST") return refused(res);
      const body = await readTextBody(req, challengeMaxBytes);
      const parsedRequest = body === null ? null : auth.parseChallengeRequest(body);
      const issued = parsedRequest && auth.issueChallenge(parsedRequest);
      if (!issued?.ok) return refused(res);
      sendJson(res, 200, issued.response);
      return true;
    }

    if (method !== "GET") return refused(res);
    const authHeader = firstHeader(req.headers[LIVE_SYNC_AUTH_HEADER]);
    const ownerProof = firstHeader(req.headers[LIVE_SYNC_OWNER_PROOF_HEADER]);
    const verified = await auth.verifyHandshake(authHeader, ownerProof);
    if (!verified.ok) return refused(res);
    keepRelayPlace(res);
    recheckEligibility();
    const session = verified.session;
    const cards = req.headers["x-wink-card-claims"] === "1";
    const missing = req.headers["x-wink-live-missing"] === "1";
    const previous = cards && cardClients.get(session.peerDeviceId);
    if ((!previous && clients.size >= maxClients) || !auth.isSessionEligible(session)) return refused(res);

    everConnected = true;
    const rawHeaderCursor = firstHeader(req.headers["last-event-id"]);
    const rawCursor = rawHeaderCursor !== undefined ? rawHeaderCursor : (url.searchParams.get("since") ?? undefined);
    const offered = parseLiveSyncCursor(rawCursor);
    const resumed = offered !== null && offered.streamId === streamId && offered.seq <= lastSeq && offered.seq >= replayFloor;

    const hello: LiveSyncHelloFrame = {
      v: LIVE_SYNC_PROTOCOL_VERSION,
      kind: "hello",
      streamId,
      cursor: formatLiveSyncCursor(streamId, lastSeq),
      resumed,
      source: auth.deviceId,
      writerId: source.writerId,
      workspaceId: session.workspaceId,
      now: clock.now(),
    };
    // A connection can drop between two progress chunks, so a returning PC hears how far each chat is again.
    const progress = resumed && !missing ? [] : splitProgress(source.progress());
    if (!resumed) hello.progress = progress.shift() ?? [];

    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders();

    const client: FeedClient = {
      res,
      decisions: req.headers["x-wink-card-decisions"] === "1",
      session,
      draining: false,
      queue: [],
      queuedBytes: 0,
      closed: false,
      cancelHeartbeat: null,
      previews: new Set(),
      progress: [],
      replay: [],
      answer: null,
    };
    res.on("drain", () => flushClient(client));
    res.on("close", () => closeClient(client));
    res.on("error", () => closeClient(client));
    clients.add(client);
    if (cards) cardClients.set(session.peerDeviceId, client);
    if (missing) missingClients.set(session.peerDeviceId, client);
    if (previous) closeClient(previous);

    let replay: QueuedFrame[] = [];
    if (resumed && offered) {
      const saved = new Set(missing ? firstHeader(req.headers["x-wink-live-saved"])?.split(",") : []);
      replay = replayBuffer.filter(({ seq, frame }) => seq > offered.seq
        && (frame.kind !== "packets" || !saved.has(String(seq - offered.seq)))).map((slot) => slot.frame);
      // Let the window hold each chat together before the first replayed packet lands.
      const goals = new Map<string, LiveThreadProgress>();
      for (const { through } of replay) if (through) goals.set(through.threadId, through);
      if (goals.size) hello.progress = [...goals.values()];
    }
    const encodedHello = encodeSse(hello);
    enqueue(client, { kind: "hello", sse: encodedHello.sse, bytes: encodedHello.bytes });
    client.progress = progress;
    client.replay = replay;
    if (!client.draining && client.queue.length === 0) pump(client);
    scheduleHeartbeat(client);
    if (missing && !client.closed) options.missingPeer?.(session.peerDeviceId, true);
    return true;
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (flushHandle) {
      clearImmediate(flushHandle);
      flushHandle = null;
    }
    dirtyThreads.clear();
    deletedThreads.clear();
    for (const client of clients) closeClient(client);
    maskers.clear();
    replayBuffer.length = 0;
    replayBytes = 0;
    auth.clear();
  }

  function sendTo(client: FeedClient | undefined, frame: LiveCardFrame | LiveCardDecision | LiveMissingFrame): boolean {
    if (!liveSyncFrameSchema.safeParse(frame).success || !client) return false;
    const { sse, bytes } = encodeSse(frame);
    return enqueue(client, { kind: frame.kind, sse, bytes });
  }

  return {
    handle,
    hears,
    publishDelta,
    publishCommit,
    clearPreview,
    publishProgress,
    sendCard: (deviceId, frame) => sendTo(cardClients.get(deviceId), frame),
    sendDecision(deviceId, frame) {
      const client = cardClients.get(deviceId);
      if (client && !client.decisions) return "forbidden";
      return sendTo(client, frame) ? "forwarded" : "offline";
    },
    sendMissing: (deviceId, frame) => sendTo(missingClients.get(deviceId), frame),
    canAsk: (deviceId) => missingClients.has(deviceId),
    answerMissing(deviceId, { threadId, first, last }) {
      const client = missingClients.get(deviceId);
      if (!client) return;
      const shared = first <= last && (!options.isThreadEligible || options.isThreadEligible(threadId));
      const range = shared ? source.localPackets(threadId, first - 1, Math.min(LIVE_SYNC_MAX_PACKETS_PER_FRAME, last - first + 1), maxPacketFrameBytes) : null;
      const packets = range?.packets.filter((packet, index) => packet.seq === first + index);
      if (!range || !packets?.length) {
        sendTo(client, { v: LIVE_SYNC_PROTOCOL_VERSION, kind: "missing.none", source: auth.deviceId, threadId, first });
        return;
      }
      client.answer = packetsFrame(range, packets);
      if (!client.draining) pump(client);
    },
    recheckEligibility,
    stats: () => ({
      clients: clients.size,
      coalescedDeltas,
      droppedPreviews,
      evictedSlowClients,
      lastSeq,
      streamId,
    }),
    close,
  };
}
