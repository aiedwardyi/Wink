// HTTP/HTTPS SSE peer-feed receiver for live chat sync.
// Runs the scoped mutual handshake, connects with cursor resume (Last-Event-ID
// and `since`), rechecks local eligibility before accepting each batch, feeds
// packet ranges directly into validated v2 ingestion, emits volatile preview
// updates without touching SQLite, and clears stale previews on final commit,
// abort, disconnect, or branch change.
import { request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { z } from "zod";

import { isVoiceLine } from "../../shared/live-call.ts";
import { realClock, type Cancel, type Clock } from "../phone-relay/clock.ts";
import { parseJson } from "../schema.ts";
import type { LiveIngestResult } from "../thread-sync-v2-store.ts";
import { THREAD_SYNC_V2_HEAD_BYTES } from "../thread-sync-v2.ts";
import {
  LIVE_SYNC_AUTH_HEADER,
  LIVE_SYNC_CHALLENGE_PATH,
  LIVE_SYNC_FEED_PATH,
  LIVE_SYNC_OWNER_PROOF_HEADER,
  type LiveSyncPeerClient,
} from "./auth.ts";
import {
  formatLiveSyncCursor,
  LIVE_SYNC_MAX_FRAME_BYTES,
  LIVE_SYNC_MAX_PACKETS_PER_FRAME,
  LIVE_SYNC_REPLAY_LIMIT,
  parseLiveSyncCursor,
  parseLiveSyncFrame,
  type LiveCardFrame,
  type LiveMissingFrame,
  type LiveSyncDeltaFrame,
  type LiveSyncFrame,
  type LiveSyncHelloFrame,
  type LiveSyncPacket,
  type LiveSyncPacketsFrame,
  type LiveSyncPreviewClearFrame,
  type LiveSyncPreviewClearReason,
  type LiveSyncProgressFrame,
} from "./protocol.ts";

const DEFAULT_STALE_MS = 45_000;
const DEFAULT_RETRY_MIN_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 15_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const CHALLENGE_RESPONSE_MAX_BYTES = 16 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
// Only a failed proof is final. A 403 can mean the host has not loaded its owner or seat key yet,
// or has not heard of a newly added PC yet, so those retry on the normal backoff.
const PERMANENT_AUTH_ERRORS = new Set(["bad-proof", "bad-scope", "bad-device", "unauthorized"]);

const errorBodySchema = z.object({ error: z.string().min(1).max(128) });
const callHintSchema = z.object({
  id: z.string(),
  order: z.literal(true).optional(),
  ask: z.literal(true).optional(),
}).passthrough();
const rowHintSchema = z.object({
  kind: z.literal("row"),
  baseStamp: z.string().nullish(),
  value: z.object({
    id: z.string().optional(),
    role: z.enum(["user", "bot"]).optional(),
    kind: z.string().optional(),
    text: z.string().optional(),
    from: z.unknown().optional(),
    steered: z.boolean().optional(),
    quick: z.object({ state: z.string().optional() }).optional(),
    call: callHintSchema.optional(),
  }).passthrough(),
}).passthrough();
const packetHintSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delete") }).passthrough(),
  z.object({ kind: z.literal("metadata") }).passthrough(),
  z.object({ kind: z.literal("head"), value: z.string().nullable() }).passthrough(),
  rowHintSchema,
]);

export interface LiveSyncPacketSink {
  ingestLivePackets(input: {
    botSyncId: string;
    threadId: string;
    writerId: string;
    packets: readonly LiveSyncPacket[];
  }): Promise<LiveIngestResult>;
}

export type LiveSyncReceiverState = "idle" | "connecting" | "connected" | "reconnecting" | "rejected" | "stopped";

export interface LiveSyncReceiverOptions {
  url: string;
  /** Where else the same PC answers, such as its relay; the next one is tried after a try that never reached the PC. */
  fallbackUrls?: string[];
  /** Allows plaintext HTTP only for loopback hosts during local tests. */
  allowInsecureHttp?: boolean;
  peerClient: LiveSyncPeerClient;
  sink: LiveSyncPacketSink;
  /**
   * The chat sync writer id the host publishes in its own device record. A hello naming any
   * other writer, or a host with no published writer (an older PC), gets no live packets;
   * Drive sync carries its changes as before.
   */
  hostWriterId(): string | null;
  /** `asked`: the question this answer is for, while its row waits here. */
  onDelta?(frame: LiveSyncDeltaFrame & { asked?: HeldQuestion }): void;
  onCard?(frame: LiveCardFrame): void;
  onMissing?(frame: LiveMissingFrame): void;
  onPreviewClear?(frame: LiveSyncPreviewClearFrame): void;
  /** Typing that ended while its rows wait or a turn runs here: it stays on screen. */
  onPreviewEnd?(line: Pick<LiveSyncPreviewClearFrame, "source" | "threadId" | "turnId" | "itemId"> & { passed?: true }): void;
  busyHere?(threadId: string): boolean;
  onHello?(frame: LiveSyncHelloFrame): void;
  onProgress?(frame: LiveSyncProgressFrame): void;
  /** `missed`: older lines this PC asked for, not new ones. */
  onPackets?(frame: LiveSyncPacketsFrame, result: LiveIngestResult, missed: boolean): void;
  onStateChange?(state: LiveSyncReceiverState): void;
  onRejected?(reason: string, status: number): void;
  onGap?(frame: LiveSyncHelloFrame): void;
  onError?(error: Error): void;
  initialCursor?: string | null;
  isEligible?(): boolean;
  clock?: Clock;
  staleMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  handshakeTimeoutMs?: number;
  requestOptions?: {
    ca?: string | string[];
    servername?: string;
    lookup?: LookupFunction;
  };
}

export interface HeldQuestion {
  row: string;
  text: string;
}

export interface LiveSyncReceiver {
  start(urls?: string[]): void;
  written(): void;
  full(): boolean;
  importedText(threadId: string, id: string): void;
  /** The chat's rows that waited show; false while some still wait. */
  landed(threadId: string): boolean;
  stop(): Promise<void>;
  cursor(): string | null;
  state(): LiveSyncReceiverState;
}

interface ArrivedFrame {
  frame: LiveSyncFrame;
  id: string | undefined;
}

/** A frame that waits for its save, with the packet frames of the same chat that came right behind it. */
interface WaitingFrame extends ArrivedFrame {
  bytes: number;
  parts: ArrivedFrame[];
}

interface SessionBinding {
  workspaceId: string;
  ownerHash: string;
  hostPublicKey: string;
}

function validateBaseUrl(raw: string, allowInsecureHttp: boolean): URL {
  const parsed = new URL(raw);
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:") {
    if (!allowInsecureHttp) throw new Error("Live sync receiver requires an https URL");
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error("Insecure HTTP live sync is restricted to loopback addresses");
    }
    return parsed;
  }
  throw new Error("Live sync receiver requires an https URL");
}

function readErrorCode(body: string, fallback: string): string {
  try {
    const parsed = errorBodySchema.safeParse(parseJson(body));
    return parsed.success ? parsed.data.error : fallback;
  } catch {
    return fallback;
  }
}

/** A finished answer. A change of a row that was already saved says nothing about the answer being typed. */
function isNewAnswer({ baseStamp, value }: z.infer<typeof rowHintSchema>): boolean {
  return !baseStamp && value.role === "bot" && value.kind === "text" && value.quick?.state !== "answer" && !isVoiceLine({ call: value.call });
}

/** The newest typed question among packets that wait here. */
function questionIn(packets: readonly LiveSyncPacket[]): HeldQuestion | undefined {
  return packets.flatMap((packet) => {
    const { data } = rowHintSchema.safeParse(parseJson(Buffer.from(packet.bytes, "base64").toString("utf8")));
    const { id, role, kind, text, from, steered, quick } = data?.value ?? {};
    return id && text && !data?.baseStamp && role === "user" && kind === "text" && !from && !steered && !quick ? [{ row: id, text }] : [];
  }).at(-1);
}

function clearReasonForPackets(packets: readonly LiveSyncPacket[], held?: (id: string) => void, grown = false): LiveSyncPreviewClearReason | null {
  const addedRowIds = new Set<string>();
  let headValue: string | null | undefined;
  let sawFinalBotText = false;
  let sawBranchOrDelete = false;
  for (const packet of packets) {
    try {
      const parsed = packetHintSchema.safeParse(parseJson(Buffer.from(packet.bytes, "base64").toString("utf8")));
      if (!parsed.success) continue;
      const item = parsed.data;
      if (item.kind === "delete") {
        sawBranchOrDelete = true;
      } else if (item.kind === "head") {
        headValue = item.value;
      } else if (item.kind === "row") {
        if (item.value.id) addedRowIds.add(item.value.id);
        if (isNewAnswer(item)) {
          sawFinalBotText = true;
          if (item.value.id) held?.(item.value.id);
        } else if (!item.baseStamp && item.value.role === "user" && item.value.steered !== true && item.value.quick?.state !== "asked") {
          sawBranchOrDelete = true;
        }
      }
    } catch {
      // Malformed packets were already rejected by v2 ingestion.
    }
  }
  if (sawFinalBotText) return "completed";
  if (sawBranchOrDelete) return "branch";
  if (!grown && headValue !== undefined && headValue !== null && !addedRowIds.has(headValue)) return "branch";
  if (headValue === null) return "branch";
  return null;
}

/** Makes one frame of the two, as the host would have sent them together, unless that is more than one save takes. */
function joinWaiting(waiting: WaitingFrame, { frame, id }: ArrivedFrame, bytes: number): boolean {
  const first = waiting.frame;
  if (first.kind !== "packets" || frame.kind !== "packets" || frame.firstSeq !== first.lastSeq + 1 || !id !== !waiting.id) return false;
  if (frame.threadId !== first.threadId || frame.botSyncId !== first.botSyncId || frame.writerId !== first.writerId || frame.source !== first.source) return false;
  if (first.packets.length + frame.packets.length > LIVE_SYNC_MAX_PACKETS_PER_FRAME || waiting.bytes + bytes > THREAD_SYNC_V2_HEAD_BYTES) return false;
  waiting.frame = { ...first, lastSeq: frame.lastSeq, packets: [...first.packets, ...frame.packets] };
  waiting.id = id;
  waiting.bytes += bytes;
  waiting.parts.push({ frame, id });
  return true;
}

export function createLiveSyncReceiver(options: LiveSyncReceiverOptions): LiveSyncReceiver {
  const allowInsecureHttp = options.allowInsecureHttp === true;
  const addresses = (urls: string[]) => urls.map((url) => validateBaseUrl(url, allowInsecureHttp));
  let baseUrls = addresses([options.url, ...(options.fallbackUrls ?? [])]);
  let urlIndex = 0;
  const { peerClient, sink } = options;
  const clock = options.clock ?? realClock;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const retryMinMs = Math.max(1, options.retryMinMs ?? DEFAULT_RETRY_MIN_MS);
  const retryMaxMs = Math.max(retryMinMs, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const requestOpts = options.requestOptions ?? {};

  let currentState: LiveSyncReceiverState = "idle";
  let currentCursor: string | null = options.initialCursor ?? null;
  // A line this PC refused comes again on the next connection only while the cursor stays before it.
  let cursorHeld = false;
  const saved = new Set<number>();
  let diskFull: (() => void) | undefined;
  let activeRequest: ClientRequest | null = null;
  let activeResponse: IncomingMessage | null = null;
  let cancelRetry: Cancel | null = null;
  let cancelStale: Cancel | null = null;
  let retryAttempt = 0;
  let generation = 0;
  let lastHeardAt = 0;
  let activeWriterId: string | null = null;
  let activeBinding: SessionBinding | null = null;
  let applyQueue: Promise<void> = Promise.resolve();
  // Chats the host's answer is being typed in, with its newest line and whether an answer came to wait here since.
  const activePreviewThreads = new Map<string, { turnId: string; itemId: string; saved?: true }>();
  // Chats whose last saved rows from the host wait in this PC's store, with the answers among them that can't show yet.
  const heldThreads = new Map<string, Set<string>>();
  // Questions that wait here until the host's answer to them starts.
  const heldQuestions = new Map<string, HeldQuestion>();
  // Chats with typing that ended and stays on screen until the rows that wait here have landed.
  const keptThreads = new Set<string>();
  // While a batch is being saved: the answers of its chat that came to show meanwhile.
  let saving: { threadId: string; shown: Set<string> } | null = null;

  function setState(next: LiveSyncReceiverState): void {
    if (currentState === next) return;
    currentState = next;
    options.onStateChange?.(next);
  }

  function clearTimers(): void {
    cancelRetry?.();
    cancelRetry = null;
    cancelStale?.();
    cancelStale = null;
  }

  function emitPreviewClear(threadId: string, reason: LiveSyncPreviewClearReason): void {
    activePreviewThreads.delete(threadId);
    heldThreads.delete(threadId);
    keptThreads.delete(threadId);
    options.onPreviewClear?.({
      v: 1,
      kind: "preview.clear",
      source: peerClient.hostDeviceId,
      threadId,
      reason,
    });
  }

  /** Ends typing but leaves it on screen when its row can't show yet; false when nothing holds it. */
  function keepPreview(threadId: string, line?: { turnId?: string; itemId?: string }): boolean {
    if (!heldThreads.get(threadId)?.size && !keptThreads.has(threadId) && !options.busyHere?.(threadId)) return false;
    keptThreads.add(threadId);
    options.onPreviewEnd?.({ source: peerClient.hostDeviceId, threadId, turnId: line?.turnId, itemId: line?.itemId, passed: activePreviewThreads.get(threadId)?.saved ? undefined : true });
    return true;
  }

  function clearAllPreviews(reason: LiveSyncPreviewClearReason, ended = false): void {
    // A saved answer waiting in this PC's store still lands and clears its typing, so a drop or a restart of the host leaves it on screen.
    for (const threadId of activePreviewThreads.keys()) if (ended || !keepPreview(threadId)) emitPreviewClear(threadId, reason);
    for (const threadId of heldThreads.keys()) if (!activePreviewThreads.has(threadId)) heldThreads.delete(threadId);
  }

  function closeTransport(): void {
    const req = activeRequest;
    const res = activeResponse;
    activeRequest = null;
    activeResponse = null;
    activeWriterId = null;
    activeBinding = null;
    cancelStale?.();
    cancelStale = null;
    try {
      res?.destroy();
    } catch {}
    try {
      req?.destroy();
    } catch {}
  }

  function openHttp(method: "GET" | "POST", path: string, headers: OutgoingHttpHeaders, onResponse: (res: IncomingMessage) => void): ClientRequest {
    const target = new URL(path, baseUrls[urlIndex]);
    if (target.protocol === "https:") {
      return httpsRequest(
        {
          method,
          hostname: target.hostname,
          servername: requestOpts.servername ?? target.hostname,
          port: target.port || 443,
          path: `${target.pathname}${target.search}`,
          headers,
          ca: requestOpts.ca,
          lookup: requestOpts.lookup,
          agent: false,
        },
        onResponse,
      );
    }
    return httpRequest(
      {
        method,
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        headers,
        lookup: requestOpts.lookup,
        agent: false,
      },
      onResponse,
    );
  }

  function postChallenge(body: string, runGen: number): Promise<{ status: number; body: string } | null> {
    return new Promise((resolve) => {
      let settled = false;
      let cancelTimeout: Cancel | null = null;
      const finish = (value: { status: number; body: string } | null) => {
        if (settled) return;
        settled = true;
        cancelTimeout?.();
        cancelTimeout = null;
        resolve(value);
      };
      const req = openHttp(
        "POST",
        LIVE_SYNC_CHALLENGE_PATH,
        {
          accept: "application/json",
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body, "utf8")),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > CHALLENGE_RESPONSE_MAX_BYTES) {
              req.destroy();
              finish(null);
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => finish({ status: res.statusCode ?? 0, body: Buffer.concat(chunks, size).toString("utf8") }));
          res.on("error", () => finish(null));
        },
      );
      if (runGen !== generation) {
        req.destroy();
        finish(null);
        return;
      }
      activeRequest = req;
      cancelTimeout = clock.schedule(handshakeTimeoutMs, () => {
        req.destroy();
        finish(null);
      });
      req.on("error", (error) => {
        if (!settled && runGen === generation) options.onError?.(error);
        finish(null);
      });
      req.end(body);
    });
  }

  // The PC never answered at this address, so the next try goes to the next one; the handshake is the same on each.
  function unreachable(): void {
    urlIndex = (urlIndex + 1) % baseUrls.length;
  }

  function scheduleReconnect(runGen: number): void {
    if (runGen !== generation || currentState === "stopped" || currentState === "rejected" || cancelRetry !== null) return;
    if (diskFull) return;
    clearTimers();
    const delay = Math.min(retryMaxMs, retryMinMs * 2 ** Math.min(retryAttempt, 20));
    retryAttempt++;
    setState("reconnecting");
    cancelRetry = clock.schedule(delay, () => {
      cancelRetry = null;
      if (runGen !== generation) return;
      void connect(runGen);
    });
  }

  function scheduleStaleCheck(runGen: number): void {
    cancelStale?.();
    cancelStale = null;
    if (staleMs <= 0 || runGen !== generation) return;
    const wait = Math.max(100, staleMs - (clock.now() - lastHeardAt));
    cancelStale = clock.schedule(wait, () => {
      cancelStale = null;
      if (runGen !== generation) return;
      if (clock.now() - lastHeardAt >= staleMs) {
        closeTransport();
        clearAllPreviews("disconnected");
        scheduleReconnect(runGen);
      } else {
        scheduleStaleCheck(runGen);
      }
    });
  }

  function locallyEligible(): boolean {
    if (options.isEligible && !options.isEligible()) return false;
    if (activeBinding && !peerClient.isHostStillEligible(activeBinding)) return false;
    if (activeWriterId !== null && options.hostWriterId() !== activeWriterId) return false;
    return true;
  }

  function isPermanentRejection(reason: string, status: number): boolean {
    return status === 401 && PERMANENT_AUTH_ERRORS.has(reason);
  }

  // Stops delivery at once like a rejection, but connects again on the normal backoff once things are ready.
  function holdOff(reason: string, status: number): void {
    generation++;
    const runGen = generation;
    clearTimers();
    closeTransport();
    clearAllPreviews("disconnected");
    options.onRejected?.(reason, status);
    scheduleReconnect(runGen);
  }

  function rejectPermanently(reason: string, status: number): void {
    generation++;
    clearTimers();
    closeTransport();
    clearAllPreviews("disconnected", true);
    setState("rejected");
    options.onRejected?.(reason, status);
  }

  function moveCursor(eventId: string): void {
    if (cursorHeld) return;
    const cursor = parseLiveSyncCursor(eventId);
    if (!cursor) return;
    while (saved.delete(cursor.seq + 1)) cursor.seq++;
    currentCursor = formatLiveSyncCursor(cursor.streamId, cursor.seq);
  }

  async function processFrame(frame: LiveSyncFrame, eventId: string | undefined, runGen: number, parts: readonly ArrivedFrame[] = []): Promise<void> {
    if (runGen !== generation) return;
    if (!locallyEligible()) {
      holdOff("ineligible", 403);
      return;
    }

    switch (frame.kind) {
      case "card.claim":
      case "card.reply":
        if (activeWriterId && frame.source === peerClient.hostDeviceId) options.onCard?.(frame);
        return;
      case "missing.ask":
      case "missing.none":
        if (activeWriterId && frame.source === peerClient.hostDeviceId) options.onMissing?.(frame);
        return;
      case "heartbeat":
        return;
      case "hello": {
        if (!activeBinding || frame.source !== peerClient.hostDeviceId || frame.workspaceId !== activeBinding.workspaceId) {
          rejectPermanently("bad-proof", 401);
          return;
        }
        const parsedCursor = parseLiveSyncCursor(frame.cursor);
        if (!parsedCursor || parsedCursor.streamId !== frame.streamId) {
          rejectPermanently("bad-proof", 401);
          return;
        }
        if (frame.writerId !== options.hostWriterId()) {
          holdOff("writer-mismatch", 403);
          return;
        }
        activeWriterId = frame.writerId;
        cursorHeld = false;
        setState("connected");
        const hadCursor = currentCursor !== null;
        if (!frame.resumed) {
          saved.clear();
          clearAllPreviews("replaced");
          if (hadCursor) options.onGap?.(frame);
          currentCursor = frame.cursor;
          if (frame.progress) {
            options.onProgress?.({
              v: 1,
              kind: "progress",
              source: frame.source,
              writerId: frame.writerId,
              threads: frame.progress,
            });
          }
        }
        options.onHello?.(frame);
        return;
      }
      case "progress": {
        if (frame.source !== peerClient.hostDeviceId || (activeWriterId !== null && frame.writerId !== activeWriterId)) return;
        options.onProgress?.(frame);
        return;
      }
      case "delta": {
        if (frame.source !== peerClient.hostDeviceId) return;
        const { threadId, turnId, itemId } = frame;
        const last = activePreviewThreads.get(threadId);
        activePreviewThreads.set(threadId, { turnId, itemId });
        const replaces = last && (last.turnId !== turnId || last.itemId !== itemId) && !keepPreview(threadId, last);
        const asked = frame.offset ? undefined : heldQuestions.get(threadId);
        if (asked) heldQuestions.delete(threadId);
        options.onDelta?.(asked ? { ...frame, asked } : frame);
        if (replaces) options.onPreviewClear?.({ v: 1, kind: "preview.clear", source: frame.source, threadId, turnId: last.turnId, itemId: last.itemId, reason: "replaced" });
        return;
      }
      case "preview.clear": {
        if (frame.source !== peerClient.hostDeviceId) return;
        if (eventId) moveCursor(eventId);
        // The typing of a saved answer stays until that shows, however its turn ended.
        if (keepPreview(frame.threadId, frame)) return;
        if (frame.turnId === undefined && frame.itemId === undefined) activePreviewThreads.delete(frame.threadId);
        options.onPreviewClear?.(frame);
        return;
      }
      case "packets": {
        if (frame.source !== peerClient.hostDeviceId) return;
        if (activeWriterId === null || frame.writerId !== activeWriterId) return;
        const shown = new Set<string>();
        saving = { threadId: frame.threadId, shown };
        let result: LiveIngestResult;
        try {
          result = await sink.ingestLivePackets({
            botSyncId: frame.botSyncId,
            threadId: frame.threadId,
            writerId: frame.writerId,
            packets: frame.packets,
          });
        } catch (error) {
          // SQLITE_FULL leaves the unsaved frame at the front of the queue until the database takes writes again.
          if (error instanceof Error && "errcode" in error && error.errcode === 13 && runGen === generation) {
            saving = null;
            options.onError?.(error);
            await new Promise<void>((resolve) => { diskFull = resolve; });
            diskFull = undefined;
            if (runGen !== generation) return;
            if (!activeResponse) return scheduleReconnect(runGen);
            return processFrame(frame, eventId, runGen, parts);
          }
          cursorHeld = true;
          throw error;
        } finally {
          saving = null;
        }
        // The store refuses a batch as a whole, so the good frames of a joined one go in one by one.
        if (result.rejected > 0 && !result.staged && parts.length > 1) {
          for (const part of parts) await processFrame(part.frame, part.id, runGen);
          return;
        }
        if (runGen !== generation) return;
        if (!locallyEligible()) {
          holdOff("ineligible", 403);
          return;
        }
        if (result.staged || result.applied || result.duplicates) retryAttempt = 0;
        // An answer to this PC's question has no event id, and older lines say nothing about the answer being typed now.
        if (!eventId) {
          options.onPackets?.(frame, result, true);
          return;
        }
        const shows = result.applied > 0 && !result.deferred && result.rejected === 0;
        const question = result.deferred && !result.rejected ? questionIn(frame.packets) : undefined;
        if (question) heldQuestions.set(frame.threadId, question);
        if (shows) heldThreads.delete(frame.threadId);
        else if (result.deferred || result.staged > 0 || result.joined?.length) {
          const held = heldThreads.get(frame.threadId) ?? new Set<string>();
          heldThreads.set(frame.threadId, held);
          const line = activePreviewThreads.get(frame.threadId);
          if (line) {
            const hold = (id: string) => { held.add(id); line.saved = true; };
            clearReasonForPackets(frame.packets, hold);
            // only the store can tell an answer that came in pieces from a long question
            for (const row of result.joined ?? []) {
              const hint = rowHintSchema.safeParse(row);
              if (hint.success && hint.data.value.id && isNewAnswer(hint.data)) hold(hint.data.value.id);
            }
          }
          // A turn that starts here mid-save holds back the rest of the batch, not the answer already on screen.
          for (const id of shown) held.delete(id);
        }
        if (shows && activePreviewThreads.has(frame.threadId)) {
          const reason = clearReasonForPackets(frame.packets, undefined, result.grown);
          if (reason) emitPreviewClear(frame.threadId, reason);
        }
        options.onPackets?.(frame, result, false);
        if (result.rejected > 0 && result.quarantined === 0) cursorHeld = true;
        else if (cursorHeld && options.onMissing && result.staged + result.duplicates === frame.packets.length) {
          const cursor = parseLiveSyncCursor(currentCursor ?? undefined);
          if (cursor) for (const { id } of parts.length ? parts : [{ id: eventId }]) {
            const at = parseLiveSyncCursor(id);
            if (at?.streamId === cursor.streamId && at.seq > cursor.seq && at.seq - cursor.seq <= LIVE_SYNC_REPLAY_LIMIT) saved.add(at.seq);
          }
        } else moveCursor(eventId);
        return;
      }
    }
  }

  async function connect(runGen: number): Promise<void> {
    if (runGen !== generation) return;
    if (options.isEligible && !options.isEligible()) {
      holdOff("ineligible", 403);
      return;
    }
    if (options.hostWriterId() === null) {
      holdOff("unknown-writer", 403);
      return;
    }
    setState(retryAttempt === 0 ? "connecting" : "reconnecting");
    const challengeReq = peerClient.createChallengeRequest();
    if (!challengeReq) {
      holdOff("unauthorized", 403);
      return;
    }
    const challengeReply = await postChallenge(JSON.stringify(challengeReq), runGen);
    if (runGen !== generation) return;
    activeRequest = null;
    if (!challengeReply) {
      unreachable();
      scheduleReconnect(runGen);
      return;
    }
    if (challengeReply.status === 401 || challengeReply.status === 403) {
      const reason = readErrorCode(challengeReply.body, challengeReply.status === 403 ? "revoked" : "unauthorized");
      if (isPermanentRejection(reason, challengeReply.status)) {
        rejectPermanently(reason, challengeReply.status);
      } else {
        options.onRejected?.(reason, challengeReply.status);
        scheduleReconnect(runGen);
      }
      return;
    }
    if (challengeReply.status !== 200) {
      scheduleReconnect(runGen);
      return;
    }
    const parsedChallenge = peerClient.parseChallengeResponse(challengeReply.body);
    if (!parsedChallenge) {
      rejectPermanently("bad-proof", 401);
      return;
    }
    const completed = peerClient.completeChallenge(challengeReq, parsedChallenge);
    if (!completed) {
      rejectPermanently("bad-proof", 401);
      return;
    }
    const headers: OutgoingHttpHeaders = {
      accept: "text/event-stream",
      "cache-control": "no-cache",
      [LIVE_SYNC_AUTH_HEADER]: completed.header,
    };
    if (options.onCard) headers["x-wink-card-claims"] = "1";
    if (options.onMissing) headers["x-wink-live-missing"] = "1";
    if (peerClient.ownerProof) {
      const proof = await peerClient.ownerProof({
        challenge: completed.challenge,
        hostDeviceId: peerClient.hostDeviceId,
        workspaceId: completed.workspaceId,
      });
      if (runGen !== generation) return;
      if (proof) headers[LIVE_SYNC_OWNER_PROOF_HEADER] = proof;
    }
    let feedPath = LIVE_SYNC_FEED_PATH;
    if (currentCursor) {
      headers["last-event-id"] = currentCursor;
      const cursor = parseLiveSyncCursor(currentCursor);
      if (cursor && saved.size) headers["x-wink-live-saved"] = [...saved].map((seq) => seq - cursor.seq).join(",");
      feedPath = `${LIVE_SYNC_FEED_PATH}?since=${encodeURIComponent(currentCursor)}`;
    }
    activeBinding = {
      workspaceId: completed.workspaceId,
      ownerHash: completed.ownerHash,
      hostPublicKey: completed.hostPublicKey,
    };

    const req = openHttp("GET", feedPath, headers, (res) => {
      if (runGen !== generation || activeRequest !== req) {
        res.destroy();
        return;
      }
      cancelStale?.();
      cancelStale = null;
      activeResponse = res;
      const status = res.statusCode ?? 0;
      const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
      if (status !== 200 || !contentType.startsWith("text/event-stream")) {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size <= CHALLENGE_RESPONSE_MAX_BYTES) chunks.push(chunk);
        });
        res.on("end", () => {
          if (runGen !== generation) return;
          closeTransport();
          clearAllPreviews("disconnected");
          const body = Buffer.concat(chunks, Math.min(size, CHALLENGE_RESPONSE_MAX_BYTES)).toString("utf8");
          if (status === 401 || status === 403) {
            const reason = readErrorCode(body, status === 403 ? "revoked" : "unauthorized");
            if (isPermanentRejection(reason, status)) {
              rejectPermanently(reason, status);
            } else {
              options.onRejected?.(reason, status);
              scheduleReconnect(runGen);
            }
          } else {
            scheduleReconnect(runGen);
          }
        });
        res.on("error", () => {
          if (runGen !== generation) return;
          closeTransport();
          clearAllPreviews("disconnected");
          scheduleReconnect(runGen);
        });
        return;
      }

      lastHeardAt = clock.now();
      scheduleStaleCheck(runGen);
      const decoder = new TextDecoder("utf-8");
      let lineBuffer = "";
      let eventId: string | undefined;
      let dataLines: string[] = [];
      let eventBytes = 0;
      let streamBroken = false;
      let disconnected = false;
      let queuedBytes = 0;
      let newest: WaitingFrame | null = null;

      const failFrame = (error: Error) => {
        if (runGen !== generation || disconnected) return;
        disconnected = true;
        options.onError?.(error);
        closeTransport();
        clearAllPreviews("disconnected");
        scheduleReconnect(runGen);
      };

      const dispatchEvent = () => {
        if (dataLines.length === 0) {
          eventId = undefined;
          eventBytes = 0;
          return;
        }
        const raw = dataLines.join("\n");
        const bytes = eventBytes;
        const id = eventId;
        dataLines = [];
        eventId = undefined;
        eventBytes = 0;
        const frame = parseLiveSyncFrame(raw);
        if (!frame) return;
        if (frame.kind === "packets" && id) diskFull?.();
        // Keep reading control frames during a save, with bounded read-ahead for ordered rows.
        if (frame.kind === "card.claim" || frame.kind === "card.reply" || frame.kind === "missing.ask" || frame.kind === "missing.none" || (frame.kind === "hello" && !activeWriterId)) {
          void processFrame(frame, id, runGen).catch(failFrame);
          return;
        }
        queuedBytes += bytes;
        if (queuedBytes >= LIVE_SYNC_MAX_FRAME_BYTES) res.pause();
        if (newest && joinWaiting(newest, { frame, id }, bytes)) return;
        const waiting: WaitingFrame = { frame, id, bytes, parts: [{ frame, id }] };
        newest = waiting;
        applyQueue = applyQueue.then(
          () => {
            if (newest === waiting) newest = null;
            return processFrame(waiting.frame, waiting.id, runGen, waiting.parts);
          },
          () => {},
        ).then(() => {
          queuedBytes -= waiting.bytes;
          if (res.isPaused() && queuedBytes < LIVE_SYNC_MAX_FRAME_BYTES && runGen === generation && activeResponse === res && !streamBroken && !disconnected) res.resume();
        }, failFrame);
      };

      const failOversized = () => {
        if (disconnected) return;
        streamBroken = true;
        disconnected = true;
        closeTransport();
        clearAllPreviews("disconnected");
        scheduleReconnect(runGen);
      };

      res.on("data", (chunk: Buffer) => {
        if (runGen !== generation || streamBroken) return;
        lastHeardAt = clock.now();
        scheduleStaleCheck(runGen);
        lineBuffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const newline = lineBuffer.indexOf("\n");
          if (newline < 0) break;
          let line = lineBuffer.slice(0, newline);
          lineBuffer = lineBuffer.slice(newline + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if (line === "") {
            dispatchEvent();
          } else if (line.startsWith(":")) {
            continue;
          } else if (line.startsWith("data:")) {
            const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
            eventBytes += Buffer.byteLength(value, "utf8") + 1;
            if (eventBytes > LIVE_SYNC_MAX_FRAME_BYTES) {
              failOversized();
              return;
            }
            dataLines.push(value);
          } else if (line.startsWith("id:")) {
            const value = line.startsWith("id: ") ? line.slice(4) : line.slice(3);
            if (!value.includes("\0")) eventId = value;
          }
        }
        if (Buffer.byteLength(lineBuffer, "utf8") > LIVE_SYNC_MAX_FRAME_BYTES + 64) failOversized();
      });

      const handleDisconnect = () => {
        if (disconnected || runGen !== generation) return;
        disconnected = true;
        void applyQueue.then(() => {
          if (runGen !== generation || activeResponse !== res) return;
          closeTransport();
          clearAllPreviews("disconnected");
          scheduleReconnect(runGen);
        });
      };
      res.on("end", handleDisconnect);
      res.on("close", handleDisconnect);
      res.on("error", handleDisconnect);
    });

    activeRequest = req;
    req.setNoDelay(true);
    // The handshake deadline lasts until the feed answers; the stale check takes over from there.
    cancelStale = clock.schedule(handshakeTimeoutMs, () => {
      cancelStale = null;
      if (runGen !== generation || activeResponse !== null) return;
      unreachable();
      closeTransport();
      scheduleReconnect(runGen);
    });
    req.on("error", (error) => {
      if (runGen !== generation || activeRequest !== req) return;
      options.onError?.(error);
      if (activeResponse === null) unreachable();
      closeTransport();
      clearAllPreviews("disconnected");
      scheduleReconnect(runGen);
    });
    req.end();
  }

  return {
    start(urls) {
      if (urls?.length) {
        baseUrls = addresses(urls);
        urlIndex = 0;
        diskFull?.();
        clearTimers();
        closeTransport();
        clearAllPreviews("disconnected");
      } else if (currentState === "connecting" || currentState === "connected" || currentState === "reconnecting") return;
      generation++;
      retryAttempt = 0;
      const runGen = generation;
      void connect(runGen);
    },
    async stop() {
      generation++;
      diskFull?.();
      clearTimers();
      closeTransport();
      clearAllPreviews("disconnected", true);
      setState("stopped");
      await applyQueue;
    },
    written: () => diskFull?.(),
    full: () => !!diskFull,
    cursor: () => currentCursor,
    importedText(threadId, id) {
      if (saving?.threadId === threadId) saving.shown.add(id);
      heldThreads.get(threadId)?.delete(id);
    },
    landed(threadId) {
      if (heldThreads.get(threadId)?.size) return false;
      heldQuestions.delete(threadId);
      keptThreads.delete(threadId);
      return true;
    },
    state: () => currentState,
  };
}
