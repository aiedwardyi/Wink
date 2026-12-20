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
import {
  LIVE_SYNC_AUTH_HEADER,
  LIVE_SYNC_CHALLENGE_PATH,
  LIVE_SYNC_FEED_PATH,
  LIVE_SYNC_OWNER_PROOF_HEADER,
  type LiveSyncPeerClient,
} from "./auth.ts";
import {
  LIVE_SYNC_MAX_FRAME_BYTES,
  parseLiveSyncCursor,
  parseLiveSyncFrame,
  type LiveCardFrame,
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
const packetHintSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delete") }).passthrough(),
  z.object({ kind: z.literal("metadata") }).passthrough(),
  z.object({ kind: z.literal("fragment"), rowId: z.string() }).passthrough(),
  z.object({ kind: z.literal("head"), value: z.string().nullable() }).passthrough(),
  z.object({
    kind: z.literal("row"),
    value: z.object({
      id: z.string().optional(),
      role: z.enum(["user", "bot"]).optional(),
      kind: z.string().optional(),
      steered: z.boolean().optional(),
      quick: z.object({ state: z.string().optional() }).optional(),
      call: callHintSchema.optional(),
    }).passthrough(),
  }).passthrough(),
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
  onDelta?(frame: LiveSyncDeltaFrame): void;
  onCard?(frame: LiveCardFrame): void;
  onPreviewClear?(frame: LiveSyncPreviewClearFrame): void;
  onHello?(frame: LiveSyncHelloFrame): void;
  onProgress?(frame: LiveSyncProgressFrame): void;
  onPackets?(frame: LiveSyncPacketsFrame, result: LiveIngestResult): void;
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

export interface LiveSyncReceiver {
  start(): void;
  importedText(threadId: string, id: string): void;
  stop(): Promise<void>;
  cursor(): string | null;
  state(): LiveSyncReceiverState;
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

function clearReasonForPackets(packets: readonly LiveSyncPacket[], held?: (id: string) => void): LiveSyncPreviewClearReason | null {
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
      } else if (item.kind === "fragment") {
        held?.(item.rowId);
      } else if (item.kind === "row") {
        if (item.value.id) addedRowIds.add(item.value.id);
        if (item.value.role === "bot" && item.value.kind === "text" && item.value.quick?.state !== "answer" && !isVoiceLine({ call: item.value.call })) {
          sawFinalBotText = true;
          if (item.value.id) held?.(item.value.id);
        } else if (item.value.role === "user" && item.value.steered !== true && item.value.quick?.state !== "asked") {
          sawBranchOrDelete = true;
        }
      }
    } catch {
      // Malformed packets were already rejected by v2 ingestion.
    }
  }
  if (sawFinalBotText) return "completed";
  if (sawBranchOrDelete) return "branch";
  if (headValue !== undefined && headValue !== null && !addedRowIds.has(headValue)) return "branch";
  if (headValue === null) return "branch";
  return null;
}

export function createLiveSyncReceiver(options: LiveSyncReceiverOptions): LiveSyncReceiver {
  const allowInsecureHttp = options.allowInsecureHttp === true;
  const baseUrls = [options.url, ...(options.fallbackUrls ?? [])].map((url) => validateBaseUrl(url, allowInsecureHttp));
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
  const activePreviewThreads = new Set<string>();
  // Chats whose last saved rows from the host wait in this PC's store, so a finished answer there can't show yet.
  const heldThreads = new Map<string, string | undefined>();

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
    options.onPreviewClear?.({
      v: 1,
      kind: "preview.clear",
      source: peerClient.hostDeviceId,
      threadId,
      reason,
    });
  }

  function clearAllPreviews(reason: LiveSyncPreviewClearReason): void {
    for (const threadId of activePreviewThreads) emitPreviewClear(threadId, reason);
    heldThreads.clear();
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
    clearAllPreviews("disconnected");
    setState("rejected");
    options.onRejected?.(reason, status);
  }

  async function processFrame(frame: LiveSyncFrame, eventId: string | undefined, runGen: number): Promise<void> {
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
        retryAttempt = 0;
        setState("connected");
        const hadCursor = currentCursor !== null;
        if (!frame.resumed) {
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
        if (heldThreads.has(frame.threadId)) heldThreads.set(frame.threadId, undefined);
        activePreviewThreads.add(frame.threadId);
        options.onDelta?.(frame);
        return;
      }
      case "preview.clear": {
        if (frame.source !== peerClient.hostDeviceId) return;
        if (eventId && parseLiveSyncCursor(eventId)) currentCursor = eventId;
        // The typing stays until the saved answer shows, its own row clears it, or the feed drops.
        if (frame.reason === "completed" && heldThreads.has(frame.threadId)) return;
        if (frame.turnId === undefined && frame.itemId === undefined) activePreviewThreads.delete(frame.threadId);
        options.onPreviewClear?.(frame);
        return;
      }
      case "packets": {
        if (frame.source !== peerClient.hostDeviceId) return;
        if (activeWriterId === null || frame.writerId !== activeWriterId) return;
        const result = await sink.ingestLivePackets({
          botSyncId: frame.botSyncId,
          threadId: frame.threadId,
          writerId: frame.writerId,
          packets: frame.packets,
        });
        if (runGen !== generation) return;
        if (!locallyEligible()) {
          holdOff("ineligible", 403);
          return;
        }
        const shows = result.applied > 0 && !result.deferred && result.rejected === 0;
        if (shows) heldThreads.delete(frame.threadId);
        else if (result.deferred || result.staged > 0) {
          if (!heldThreads.has(frame.threadId)) heldThreads.set(frame.threadId, undefined);
          if (activePreviewThreads.has(frame.threadId)) clearReasonForPackets(frame.packets, (id) => heldThreads.set(frame.threadId, id));
        }
        if (shows && activePreviewThreads.has(frame.threadId)) {
          const reason = clearReasonForPackets(frame.packets);
          if (reason) emitPreviewClear(frame.threadId, reason);
        }
        options.onPackets?.(frame, result);
        if (eventId && parseLiveSyncCursor(eventId) && (result.rejected === 0 || result.quarantined > 0)) {
          currentCursor = eventId;
        }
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
        // Keep reading control frames during a save, with bounded read-ahead for ordered rows.
        if (frame.kind === "card.claim" || frame.kind === "card.reply" || (frame.kind === "hello" && !activeWriterId)) {
          void processFrame(frame, id, runGen).catch(failFrame);
          return;
        }
        queuedBytes += bytes;
        if (queuedBytes >= LIVE_SYNC_MAX_FRAME_BYTES) res.pause();
        applyQueue = applyQueue.then(
          () => processFrame(frame, id, runGen),
          () => {},
        ).then(() => {
          queuedBytes -= bytes;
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
          if (runGen !== generation) return;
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
    start() {
      if (currentState === "connecting" || currentState === "connected" || currentState === "reconnecting") return;
      generation++;
      retryAttempt = 0;
      const runGen = generation;
      void connect(runGen);
    },
    async stop() {
      generation++;
      clearTimers();
      closeTransport();
      clearAllPreviews("disconnected");
      setState("stopped");
      await applyQueue;
    },
    cursor: () => currentCursor,
    importedText(threadId, id) {
      if (heldThreads.get(threadId) === id) emitPreviewClear(threadId, "completed");
    },
    state: () => currentState,
  };
}
