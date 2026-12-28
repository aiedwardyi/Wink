import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer, IncomingMessage, ServerResponse, type OutgoingHttpHeader, type OutgoingHttpHeaders, type Server } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { listDevices, writeDeviceRecord } from "../device-sync.ts";
import { createPcLoadPeerAuth, PC_LOAD_PROOF_HEADER } from "../pc-load.ts";
import { PHONE_COOKIE } from "../phone-auth.ts";
import { FakeClock } from "../phone-relay/testing/fake-clock.ts";
import { keepsRelayPlace } from "../phone-relay/via.ts";
import { seatKey } from "../rooms/seat-key.ts";
import type { Message } from "../store.ts";
import { syncHold } from "../sync-hold.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { createSyncEngine, type LivePacketIngestResult, type RawSyncPacket } from "../thread-sync-v2-engine.ts";
import { closeMessageDb, messageDatabase } from "../message-db.ts";
import {
  createLiveSyncAuth,
  createLiveSyncPeerClient,
  LIVE_SYNC_AUTH_HEADER,
  LIVE_SYNC_CHALLENGE_PATH,
  LIVE_SYNC_CHALLENGE_TTL_MS,
  LIVE_SYNC_FEED_PATH,
  LIVE_SYNC_OWNER_PROOF_HEADER,
  linkScope,
  peerKeyFromDevices,
  type LiveSyncAuth,
  type LiveSyncAuthError,
  type LiveSyncAuthHost,
  type LiveSyncChallengeRequest,
  type LiveSyncChallengeResponse,
  type LiveSyncPeerClient,
  type LiveSyncPeerClientOptions,
  type VerifiedPeerSession,
} from "./auth.ts";
import {
  createLiveSyncFeed,
  type LiveSyncDeltaInput,
  type LiveSyncFeed,
  type LiveSyncFeedOptions,
  type LiveSyncFeedStats,
  type LiveSyncPacketSource,
  type LocalPacketRange,
} from "./feed.ts";
import {
  formatLiveSyncCursor,
  LIVE_SYNC_MAX_DELTA_CHARS,
  LIVE_SYNC_MAX_FRAME_BYTES,
  LIVE_SYNC_MAX_PACKETS_PER_FRAME,
  LIVE_SYNC_PROTOCOL_VERSION,
  LIVE_SYNC_SCOPE,
  liveSyncFrameSchema,
  liveSyncIdSchema,
  liveSyncThreadIdSchema,
  parseLiveSyncCursor,
  parseLiveSyncFrame,
  type LiveSyncDeltaFrame,
  type LiveSyncFrame,
  type LiveSyncHeartbeatFrame,
  type LiveSyncHelloFrame,
  type LiveSyncPacket,
  type LiveSyncPacketsFrame,
  type LiveSyncPreviewClearFrame,
  type LiveSyncPreviewClearReason,
  type LiveSyncProgressFrame,
  type LiveSyncThreadProgress,
} from "./protocol.ts";
import {
  createLiveSyncReceiver,
  type LiveSyncPacketSink,
  type LiveSyncReceiver,
  type LiveSyncReceiverOptions,
  type LiveSyncReceiverState,
} from "./receiver.ts";

const roots: string[] = [];
const feeds: LiveSyncFeed[] = [];
const receivers: LiveSyncReceiver[] = [];
const servers: Server[] = [];

function tempDir(prefix = "live-sync-"): string {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function rawPacket(seq: number, payload: string): LiveSyncPacket {
  return { seq, hash: sha256(payload), bytes: Buffer.from(payload, "utf8").toString("base64") };
}

class FakeSocket extends Socket {
  override setTimeout(): this { return this; }
  override setNoDelay(): this { return this; }
  override destroy(): this { return this; }
}

class FakeResponse extends ServerResponse {
  recordedHeaders: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  wasDestroyed = false;
  pauseWrites = false;

  constructor(req: IncomingMessage = new IncomingMessage(new FakeSocket())) {
    super(req);
  }

  override writeHead(statusCode: number, statusMessage?: string, headers?: OutgoingHttpHeaders | OutgoingHttpHeader[]): this;
  override writeHead(statusCode: number, headers?: OutgoingHttpHeaders | OutgoingHttpHeader[]): this;
  override writeHead(
    statusCode: number,
    second?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    third?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ): this {
    this.statusCode = statusCode;
    const rawHeaders = third ?? (second instanceof Object ? second : undefined);
    if (rawHeaders && !Array.isArray(rawHeaders)) {
      const copy: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (value !== undefined) copy[key] = Array.isArray(value) ? value.join(", ") : String(value);
      }
      this.recordedHeaders = copy;
    }
    return this;
  }

  override flushHeaders(): void {}

  override write(chunk: string | Uint8Array): boolean {
    this.chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : chunk);
    return !this.pauseWrites;
  }

  releaseDrain(): void {
    this.pauseWrites = false;
    this.emit("drain");
  }

  override end(cb?: () => void): this;
  override end(chunk: string | Uint8Array, cb?: () => void): this;
  override end(chunk: string | Uint8Array, encoding: BufferEncoding, cb?: () => void): this;
  override end(
    chunk?: string | Uint8Array | (() => void),
    second?: BufferEncoding | (() => void),
    third?: () => void,
  ): this {
    if (chunk !== undefined && !(chunk instanceof Function)) {
      this.chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : chunk);
    }
    if (!this.ended) {
      this.ended = true;
      this.emit("close");
    }
    const cb = chunk instanceof Function ? chunk : second instanceof Function ? second : third;
    cb?.();
    return this;
  }

  override destroy(): this {
    if (!this.wasDestroyed) {
      this.wasDestroyed = true;
      this.ended = true;
      this.emit("close");
    }
    return this;
  }
}

function fakeRequest(method: string, url: string, headers: Record<string, string> = {}, body?: string): IncomingMessage {
  const req = new IncomingMessage(new FakeSocket());
  req.method = method;
  req.url = url;
  req.headers = headers;
  if (body !== undefined) {
    queueMicrotask(() => {
      req.emit("data", Buffer.from(body, "utf8"));
      req.emit("end");
    });
  }
  return req;
}

function asServerResponse(res: FakeResponse): ServerResponse {
  return res;
}

function parseSseFrames(chunks: readonly string[]): Array<{ id?: string; frame: LiveSyncFrame }> {
  const out: Array<{ id?: string; frame: LiveSyncFrame }> = [];
  for (const block of chunks.join("").split("\n\n")) {
    if (!block.trim()) continue;
    let id: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("data: ")) data.push(line.slice(6));
    }
    if (!data.length) continue;
    const parsed = parseLiveSyncFrame(data.join("\n"));
    if (parsed) out.push({ id, frame: parsed });
  }
  return out;
}

afterEach(async () => {
  await Promise.all(receivers.splice(0).map((receiver) => receiver.stop()));
  for (const feed of feeds.splice(0)) feed.close();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  syncHold.reset();
  closeMessageDb();
  for (const dir of roots.splice(0)) removeTestData(dir);
});

describe("live-sync protocol", () => {
  it("validates all narrow versioned frames and rejects disallowed fields or ranges", () => {
    expect(LIVE_SYNC_PROTOCOL_VERSION).toBe(1);
    expect(LIVE_SYNC_SCOPE).toBe("live-sync");
    expect(LIVE_SYNC_MAX_PACKETS_PER_FRAME).toBe(128);
    expect(LIVE_SYNC_MAX_DELTA_CHARS).toBe(64 * 1024);
    expect(LIVE_SYNC_MAX_FRAME_BYTES).toBe(1024 * 1024);
    expect(liveSyncIdSchema.safeParse("pc-a.1").success).toBe(true);
    expect(liveSyncThreadIdSchema.safeParse("thread_1-a").success).toBe(true);

    const cursor = formatLiveSyncCursor("stream1", 42);
    expect(cursor).toBe("stream1:42");
    expect(parseLiveSyncCursor(cursor)).toEqual({ streamId: "stream1", seq: 42 });
    expect(parseLiveSyncCursor("bad")).toBeNull();
    expect(parseLiveSyncCursor("stream1:-1")).toBeNull();
    expect(parseLiveSyncCursor(undefined)).toBeNull();

    const progressEntry: LiveSyncThreadProgress = { botSyncId: "bot-1", threadId: "thread-1", seen: { "writer-a": 3 } };
    const hello: LiveSyncHelloFrame = {
      v: 1,
      kind: "hello",
      streamId: "stream1",
      cursor: "stream1:0",
      resumed: false,
      source: "pc-a",
      writerId: "writer-a",
      workspaceId: "ws-1",
      now: 1000,
      progress: [progressEntry],
    };
    const progress: LiveSyncProgressFrame = {
      v: 1,
      kind: "progress",
      source: "pc-a",
      writerId: "writer-a",
      threads: [progressEntry],
    };
    const delta: LiveSyncDeltaFrame = {
      v: 1,
      kind: "delta",
      source: "pc-a",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      offset: 0,
      text: "Hello",
    };
    const pkt1 = rawPacket(1, JSON.stringify({ seq: 1 }));
    const pkt2 = rawPacket(2, JSON.stringify({ seq: 2 }));
    const packets: LiveSyncPacketsFrame = {
      v: 1,
      kind: "packets",
      source: "pc-a",
      botSyncId: "bot-1",
      threadId: "thread-1",
      writerId: "writer-a",
      firstSeq: 1,
      lastSeq: 2,
      packets: [pkt1, pkt2],
    };
    const reason: LiveSyncPreviewClearReason = "aborted";
    const clear: LiveSyncPreviewClearFrame = {
      v: 1,
      kind: "preview.clear",
      source: "pc-a",
      threadId: "thread-1",
      turnId: "turn-1",
      reason,
    };
    const heartbeat: LiveSyncHeartbeatFrame = { v: 1, kind: "heartbeat", now: 2000 };

    const frames: LiveSyncFrame[] = [hello, progress, delta, packets, clear, heartbeat];
    for (const frame of frames) {
      expect(liveSyncFrameSchema.safeParse(frame).success).toBe(true);
      expect(parseLiveSyncFrame(JSON.stringify(frame))).toEqual(frame);
    }

    // Wrong version, disallowed kinds, and extra fields are rejected.
    expect(parseLiveSyncFrame(JSON.stringify({ ...heartbeat, v: 2 }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ v: 1, kind: "reasoning", text: "secret" }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ v: 1, kind: "memory", text: "fact" }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ v: 1, kind: "screen", png: "AAAA" }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ v: 1, kind: "command", run: "ls" }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ ...delta, streamKind: "reasoning_text" }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ ...delta, reasoning: "hidden" }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ ...delta, text: "" }))).toBeNull();

    // Non-contiguous, empty, mismatched range end, bad hash, bad base64, and oversized frames are rejected.
    expect(parseLiveSyncFrame(JSON.stringify({ ...packets, packets: [] }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ ...packets, lastSeq: 3 }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ ...packets, packets: [pkt1, rawPacket(3, "{}")] }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ ...packets, lastSeq: 1, packets: [{ seq: 1, hash: "not-hex", bytes: "e30=" }] }))).toBeNull();
    expect(parseLiveSyncFrame(JSON.stringify({ ...packets, lastSeq: 1, packets: [{ seq: 1, hash: sha256("{}"), bytes: "not*base64" }] }))).toBeNull();
    const tooMany = Array.from({ length: 129 }, (_, index) => rawPacket(index + 1, "{}"));
    expect(parseLiveSyncFrame(JSON.stringify({ ...packets, firstSeq: 1, lastSeq: 129, packets: tooMany }))).toBeNull();
    expect(parseLiveSyncFrame("x".repeat(LIVE_SYNC_MAX_FRAME_BYTES + 1))).toBeNull();
    expect(parseLiveSyncFrame("{broken")).toBeNull();
  });
});

describe("live-sync scoped peer auth", () => {
  function setupPair(options: { verifyOwnerProof?: LiveSyncAuthHost["verifyOwnerProof"] } = {}) {
    const dirA = tempDir("auth-a-");
    const dirB = tempDir("auth-b-");
    const clock = new FakeClock(1_000_000);
    const keyA = seatKey(dirA);
    let keyB: string | null = seatKey(dirB);
    let ownerA: string | null = "owner-sub-1";
    let workspaceA: string | null = "ws-alpha";
    let ownerB: string | null = "owner-sub-1";
    let workspaceB: string | null = "ws-alpha";
    let expectedHostKey: string | null = keyA;

    const host: LiveSyncAuthHost = {
      dataDir: dirA,
      deviceId: "pc-a",
      ownerSub: () => ownerA,
      workspaceId: () => workspaceA,
      peerPublicKey: (peerId) => (peerId === "pc-b" ? keyB : null),
      verifyOwnerProof: options.verifyOwnerProof,
      clock,
    };
    const auth: LiveSyncAuth = createLiveSyncAuth(host);
    const clientOptions: LiveSyncPeerClientOptions = {
      dataDir: dirB,
      deviceId: "pc-b",
      hostDeviceId: "pc-a",
      ownerSub: () => ownerB,
      workspaceId: () => workspaceB,
      hostPublicKey: () => expectedHostKey,
    };
    const client: LiveSyncPeerClient = createLiveSyncPeerClient(clientOptions);
    return {
      dirA, dirB, clock, auth, client, keyA,
      setKeyB: (next: string | null) => { keyB = next; },
      setOwnerA: (next: string | null) => { ownerA = next; },
      setWorkspaceA: (next: string | null) => { workspaceA = next; },
      setOwnerB: (next: string | null) => { ownerB = next; },
      setWorkspaceB: (next: string | null) => { workspaceB = next; },
      setExpectedHostKey: (next: string | null) => { expectedHostKey = next; },
    };
  }

  it("keeps the chat line's questions open while a page asks for many files at once", async () => {
    const pair = setupPair();
    const open = (scope?: string) => {
      const request = pair.client.createChallengeRequest(scope)!;
      const issued = pair.auth.issueChallenge(request);
      return issued.ok ? pair.client.completeChallenge(request, issued.response)!.header : "";
    };
    const chat = open();
    const parts = Array.from({ length: 200 }, (_, part) => linkScope(new URLSearchParams({ to: `/part-${part}` })));
    const asked = parts.map((scope) => [scope, open(scope)] as const);
    expect((await pair.auth.verifyHandshake(chat)).ok).toBe(true);
    const answered = await Promise.all(asked.map(([scope, header]) => pair.auth.verifyHandshake(header, undefined, scope)));
    expect(answered.filter(({ ok }) => ok)).toHaveLength(200);
  });

  it("turns new link questions away while full, so nobody pushes out one that waits", async () => {
    const pair = setupPair();
    const scope = linkScope(new URLSearchParams({ to: "/waits" }));
    const request = pair.client.createChallengeRequest(scope)!;
    const waiting = pair.auth.issueChallenge(request);
    if (!waiting.ok) throw new Error(waiting.error);
    const flood = pair.client.createChallengeRequest(linkScope(new URLSearchParams({ to: "/flood" })))!;
    let taken = 1;
    while (taken < 4_200 && pair.auth.issueChallenge(flood).ok) taken++;
    expect(taken).toBe(4_096);
    expect((await pair.auth.verifyHandshake(pair.client.completeChallenge(request, waiting.response)!.header, undefined, scope)).ok).toBe(true);
    expect(pair.auth.issueChallenge(flood).ok).toBe(true);
    expect(pair.auth.issueChallenge(flood).ok).toBe(false);
    pair.clock.advance(LIVE_SYNC_CHALLENGE_TTL_MS + 1);
    expect(pair.auth.issueChallenge(flood).ok).toBe(true);
  });

  it("authenticates mutually with one-time challenges and rejects replay, expiry, wrong workspace, wrong owner, and revocation", async () => {
    const pair = setupPair();
    const request: LiveSyncChallengeRequest = pair.client.createChallengeRequest()!;
    expect(request.scope).toBe(LIVE_SYNC_SCOPE);

    const issued = pair.auth.issueChallenge(request);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const response: LiveSyncChallengeResponse = issued.response;

    // Tampered host proof is rejected by the peer client before answering.
    expect(pair.client.completeChallenge(request, { ...response, hostProof: "0".repeat(response.hostProof.length) })).toBeNull();

    const completed = pair.client.completeChallenge(request, response);
    expect(completed).not.toBeNull();
    const verified = await pair.auth.verifyHandshake(completed!.header);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    const session: VerifiedPeerSession = verified.session;
    expect(session.peerDeviceId).toBe("pc-b");
    expect(session.scope).toBe("live-sync");
    expect(pair.auth.isSessionEligible(session)).toBe(true);

    // Replaying the same challenge header fails immediately.
    const replay = await pair.auth.verifyHandshake(completed!.header);
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      const code: LiveSyncAuthError = replay.error;
      expect(code).toBe("no-challenge");
    }

    // Expired challenge fails.
    const req2 = pair.client.createChallengeRequest()!;
    const issued2 = pair.auth.issueChallenge(req2);
    expect(issued2.ok).toBe(true);
    if (issued2.ok) {
      const answer2 = pair.client.completeChallenge(req2, issued2.response)!;
      pair.clock.advance(LIVE_SYNC_CHALLENGE_TTL_MS + 1);
      const expired = await pair.auth.verifyHandshake(answer2.header);
      expect(expired.ok).toBe(false);
      if (!expired.ok) expect(expired.error).toBe("expired");
    }

    // Wrong workspace, wrong owner, wrong scope, and self-device are rejected.
    const wrongWs = pair.auth.issueChallenge({ ...request, workspaceId: "ws-other" });
    expect(wrongWs.ok).toBe(false);
    if (!wrongWs.ok) expect(wrongWs.error).toBe("wrong-workspace");

    const wrongOwner = pair.auth.issueChallenge({ ...request, ownerHash: "x".repeat(43) });
    expect(wrongOwner.ok).toBe(false);
    if (!wrongOwner.ok) expect(wrongOwner.error).toBe("unauthorized");

    const wrongScope = pair.auth.issueChallenge({ ...request, scope: "admin" });
    expect(wrongScope.ok).toBe(false);
    if (!wrongScope.ok) expect(wrongScope.error).toBe("bad-scope");

    const selfDevice = pair.auth.issueChallenge({ ...request, peerDeviceId: "pc-a" });
    expect(selfDevice.ok).toBe(false);
    if (!selfDevice.ok) expect(selfDevice.error).toBe("bad-device");

    // Workspace change, key rotation, sign-out, or revocation invalidates an active session immediately.
    pair.setWorkspaceA("ws-beta");
    expect(pair.auth.isSessionEligible(session)).toBe(false);
    pair.setWorkspaceA("ws-alpha");
    expect(pair.auth.isSessionEligible(session)).toBe(true);

    pair.setOwnerA(null);
    expect(pair.auth.isSessionEligible(session)).toBe(false);
    pair.setOwnerA("owner-sub-1");
    expect(pair.auth.isSessionEligible(session)).toBe(true);

    pair.setKeyB(seatKey(tempDir("auth-c-")));
    expect(pair.auth.isSessionEligible(session)).toBe(false);
    pair.setKeyB(null);
    expect(pair.auth.isSessionEligible(session)).toBe(false);

    // Revocation between challenge and verify rejects cleanly.
    pair.setKeyB(seatKey(pair.dirB));
    const req3 = pair.client.createChallengeRequest()!;
    const issued3 = pair.auth.issueChallenge(req3);
    expect(issued3.ok).toBe(true);
    if (issued3.ok) {
      const answer3 = pair.client.completeChallenge(req3, issued3.response)!;
      pair.setKeyB(null);
      const revoked = await pair.auth.verifyHandshake(answer3.header);
      expect(revoked.ok).toBe(false);
      if (!revoked.ok) expect(revoked.error).toBe("revoked");
    }

    // Wrong host public key fails mutual auth on client side.
    pair.setKeyB(seatKey(pair.dirB));
    pair.setExpectedHostKey(seatKey(tempDir("auth-impostor-")));
    const req4 = pair.client.createChallengeRequest()!;
    const issued4 = pair.auth.issueChallenge(req4);
    expect(issued4.ok).toBe(true);
    if (issued4.ok) expect(pair.client.completeChallenge(req4, issued4.response)).toBeNull();
  });

  it("enforces optional owner proof and reads trusted peer keys from device records", async () => {
    const folder = tempDir("devices-");
    const dirA = tempDir("dev-a-");
    const dirB = tempDir("dev-b-");
    const keyB = seatKey(dirB);
    writeDeviceRecord(folder, { deviceId: "pc-a", name: "A", host: "a.example.ts.net", loadKey: seatKey(dirA) }, 100);
    writeDeviceRecord(folder, { deviceId: "pc-b", name: "B", host: "b.example.ts.net", loadKey: keyB }, 100);
    const listed = listDevices(folder, "pc-a", 120);
    expect(peerKeyFromDevices(listed, "pc-b")).toBe(keyB);
    expect(peerKeyFromDevices(listed, "pc-a")).toBeNull();

    // Removing pc-b hides its key.
    writeDeviceRecord(folder, { deviceId: "pc-a", name: "A", host: "a.example.ts.net", loadKey: seatKey(dirA), removed: { "pc-b": 200 } }, 200);
    expect(peerKeyFromDevices(listDevices(folder, "pc-a", 220), "pc-b")).toBeNull();

    const pair = setupPair({
      verifyOwnerProof: (proof, ctx) => proof === `ok:${ctx.challenge}:${ctx.ownerSub}:${ctx.workspaceId}`,
    });
    const req = pair.client.createChallengeRequest()!;
    const issued = pair.auth.issueChallenge(req);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const answer = pair.client.completeChallenge(req, issued.response)!;
    const missing = await pair.auth.verifyHandshake(answer.header, undefined);
    expect(missing.ok).toBe(false);

    const reqOk = pair.client.createChallengeRequest()!;
    const issuedOk = pair.auth.issueChallenge(reqOk);
    expect(issuedOk.ok).toBe(true);
    if (!issuedOk.ok) return;
    const answerOk = pair.client.completeChallenge(reqOk, issuedOk.response)!;
    const ok = await pair.auth.verifyHandshake(answerOk.header, `ok:${issuedOk.response.challenge}:owner-sub-1:ws-alpha`);
    expect(ok.ok).toBe(true);
  });

  it("never accepts browser cookies or pc-load proofs on the feed endpoint", async () => {
    const dirA = tempDir("load-a-");
    const dirB = tempDir("load-b-");
    const keyA = seatKey(dirA);
    const keyB = seatKey(dirB);
    const auth = createLiveSyncAuth({
      dataDir: dirA,
      deviceId: "pc-a",
      ownerSub: () => "owner-1",
      workspaceId: () => "ws-1",
      peerPublicKey: (id) => (id === "pc-b" ? keyB : null),
    });
    const source: LiveSyncPacketSource = { writerId: "writer-a", localPackets: () => null, progress: () => [] };
    const feed = createLiveSyncFeed({ auth, source, heartbeatMs: 0 });
    feeds.push(feed);

    const loadAuth = createPcLoadPeerAuth(dirB);
    const loadHeaders = loadAuth.headers("pc-b", "a.example.ts.net", keyA)!;
    expect(loadHeaders[PC_LOAD_PROOF_HEADER]).toBeTruthy();

    const cookieRes = new FakeResponse();
    await feed.handle(fakeRequest("GET", LIVE_SYNC_FEED_PATH, { cookie: `${PHONE_COOKIE}=session-token` }), asServerResponse(cookieRes));
    expect(cookieRes.statusCode).toBe(403);
    expect(cookieRes.recordedHeaders["content-type"]).toBe("application/json");

    const loadRes = new FakeResponse();
    await feed.handle(fakeRequest("GET", LIVE_SYNC_FEED_PATH, { [PC_LOAD_PROOF_HEADER]: loadHeaders[PC_LOAD_PROOF_HEADER] }), asServerResponse(loadRes));
    expect(loadRes.statusCode).toBe(403);

    const stuffedRes = new FakeResponse();
    await feed.handle(fakeRequest("GET", LIVE_SYNC_FEED_PATH, { [LIVE_SYNC_AUTH_HEADER]: loadHeaders[PC_LOAD_PROOF_HEADER] }), asServerResponse(stuffedRes));
    expect(stuffedRes.statusCode).toBe(403);
  });
});

async function connectPeer(feed: LiveSyncFeed, client: LiveSyncPeerClient, extraHeaders: Record<string, string> = {}, query = "", ownerProofFor?: (challenge: string) => string, feedRes = new FakeResponse()) {
  const reqBody = client.createChallengeRequest()!;
  const chalRes = new FakeResponse();
  const handledChal = await feed.handle(fakeRequest("POST", LIVE_SYNC_CHALLENGE_PATH, { "content-type": "application/json" }, JSON.stringify(reqBody)), asServerResponse(chalRes));
  expect(handledChal).toBe(true);
  expect(chalRes.statusCode).toBe(200);
  // SAFETY: The 200 challenge response payload conforms to LiveSyncChallengeResponse.
  const chal = JSON.parse(chalRes.chunks.join("")) as LiveSyncChallengeResponse;
  const completed = client.completeChallenge(reqBody, chal)!;
  const baseHeaders = { ...extraHeaders, [LIVE_SYNC_AUTH_HEADER]: completed.header };
  const headers = ownerProofFor
    ? { ...baseHeaders, [LIVE_SYNC_OWNER_PROOF_HEADER]: ownerProofFor(chal.challenge) }
    : baseHeaders;
  const handledFeed = await feed.handle(fakeRequest("GET", `${LIVE_SYNC_FEED_PATH}${query}`, headers), asServerResponse(feedRes));
  expect(handledFeed).toBe(true);
  return feedRes;
}

describe("live-sync feed redaction, backpressure, coalescing, resume, and revocation", () => {
  it("masks split secrets, drops reasoning deltas, coalesces under backpressure, evicts slow packet consumers, and cuts revoked peers before emitting", async () => {
    const dirA = tempDir("feed-a-");
    const dirB = tempDir("feed-b-");
    const clock = new FakeClock(2_000_000);
    let peerAllowed = true;
    const storedPackets: RawSyncPacket[] = [];
    const source: LiveSyncPacketSource = {
      writerId: "writer-a",
      localPackets: (threadId, afterSeq = 0): LocalPacketRange | null => {
        if (threadId !== "thread-1") return null;
        return {
          botSyncId: "bot-1",
          threadId,
          writerId: "writer-a",
          packets: storedPackets.filter((packet) => packet.seq > afterSeq),
        };
      },
      progress: () => [{ botSyncId: "bot-1", threadId: "thread-1", seen: { "writer-a": storedPackets.at(-1)?.seq ?? 0 } }],
    };
    const auth = createLiveSyncAuth({
      dataDir: dirA,
      deviceId: "pc-a",
      ownerSub: () => "owner-1",
      workspaceId: () => "ws-1",
      peerPublicKey: (id) => (id === "pc-b" && peerAllowed ? seatKey(dirB) : null),
      clock,
    });
    const client = createLiveSyncPeerClient({
      dataDir: dirB,
      deviceId: "pc-b",
      hostDeviceId: "pc-a",
      ownerSub: () => "owner-1",
      workspaceId: () => "ws-1",
      hostPublicKey: () => seatKey(dirA),
    });
    const options: LiveSyncFeedOptions = {
      auth,
      source,
      streamId: "s1",
      clock,
      heartbeatMs: 1_000,
      maxPendingFrames: 4,
      maxPendingBytes: 8_192,
      replayLimit: 8,
    };
    const feed = createLiveSyncFeed(options);
    feeds.push(feed);

    // Unmatched route returns false.
    expect(await feed.handle(fakeRequest("GET", "/api/other"), asServerResponse(new FakeResponse()))).toBe(false);

    // Before any peer ever connects, publishing is a no-op with zero work.
    expect(feed.publishDelta({ threadId: "thread-1", turnId: "t0", itemId: "i0", text: "ignored" })).toBe(false);

    const res = await connectPeer(feed, client);
    expect(res.statusCode).toBe(200);
    expect(parseSseFrames(res.chunks).map((entry) => entry.frame.kind)).toEqual(["hello"]);
    res.chunks = [];

    // Reasoning deltas are never emitted.
    const reasoning: LiveSyncDeltaInput = { threadId: "thread-1", turnId: "t1", itemId: "r1", text: "private thought", streamKind: "reasoning_text" };
    expect(feed.publishDelta(reasoning)).toBe(false);
    expect(res.chunks).toEqual([]);

    // Secrets split across chunks are held and redacted; raw secret never appears on the wire.
    const secret = "sk-ant-api03-1234567890abcdef123456";
    feed.publishDelta({ threadId: "thread-1", turnId: "t1", itemId: "a1", text: "Key is sk-ant" });
    feed.publishDelta({ threadId: "thread-1", turnId: "t1", itemId: "a1", text: "-api03-1234567890abcdef123456 done." });
    feed.clearPreview({ threadId: "thread-1", turnId: "t1", itemId: "a1", reason: "completed" });
    const joined = res.chunks.join("");
    expect(joined).not.toContain(secret);
    expect(joined).toContain("redacted");
    expect(joined).toContain("done.");
    res.chunks = [];

    // Backpressure coalesces contiguous deltas while draining.
    res.pauseWrites = true;
    feed.publishDelta({ threadId: "thread-1", turnId: "t2", itemId: "a2", text: "one " }); // flips draining=true
    res.chunks = [];
    feed.publishDelta({ threadId: "thread-1", turnId: "t2", itemId: "a2", text: "two " });
    feed.publishDelta({ threadId: "thread-1", turnId: "t2", itemId: "a2", text: "three " });
    feed.publishDelta({ threadId: "thread-1", turnId: "t2", itemId: "a2", text: "four" });
    expect(res.chunks).toEqual([]);
    const statsBeforeDrain: LiveSyncFeedStats = feed.stats();
    expect(statsBeforeDrain.coalescedDeltas).toBeGreaterThanOrEqual(2);
    res.releaseDrain();
    const drained = parseSseFrames(res.chunks).filter((entry) => entry.frame.kind === "delta");
    expect(drained).toHaveLength(1);
    expect(drained[0]?.frame.kind === "delta" ? drained[0].frame.text : "").toBe("two three four");
    expect(drained[0]?.frame.kind === "delta" ? drained[0].frame.offset : -1).toBe(4);
    res.chunks = [];

    // Clear removes stale queued deltas before drain.
    res.pauseWrites = true;
    feed.publishDelta({ threadId: "thread-1", turnId: "t3", itemId: "a3", text: "first" });
    res.chunks = [];
    feed.publishDelta({ threadId: "thread-1", turnId: "t3", itemId: "a3", text: "stale" });
    feed.clearPreview({ threadId: "thread-1", turnId: "t3", itemId: "a3", reason: "aborted" });
    res.releaseDrain();
    expect(parseSseFrames(res.chunks).map((entry) => entry.frame.kind)).toEqual(["preview.clear"]);
    res.chunks = [];

    // Heartbeat triggers on schedule.
    clock.advance(1_000);
    expect(parseSseFrames(res.chunks).map((entry) => entry.frame.kind)).toEqual(["heartbeat"]);
    res.chunks = [];

    // Explicit progress frame works.
    feed.publishProgress();
    expect(parseSseFrames(res.chunks).map((entry) => entry.frame.kind)).toEqual(["progress"]);
    res.chunks = [];

    // Overflowing durable packets evicts the slow consumer rather than blocking or growing unbounded.
    res.pauseWrites = true;
    feed.publishDelta({ threadId: "thread-1", turnId: "t4", itemId: "a4", text: "hold" });
    for (let seq = 1; seq <= 6; seq++) {
      const payload = JSON.stringify({ seq, padding: "p".repeat(128) });
      storedPackets.push(rawPacket(seq, payload));
      feed.publishCommit({ botSyncId: "bot-1", threadId: "thread-1", writerId: "writer-a", firstSeq: seq, lastSeq: seq });
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(res.wasDestroyed || res.ended).toBe(true);
    expect(feed.stats().evictedSlowClients).toBe(1);

    // Cursor resume prefers Last-Event-ID over stale ?since=.
    const replayCursor = formatLiveSyncCursor("s1", feed.stats().lastSeq - 1);
    const resumed = await connectPeer(feed, client, { "last-event-id": replayCursor }, "?since=s1:0");
    const resumedFrames = parseSseFrames(resumed.chunks);
    expect(resumedFrames[0]?.frame.kind === "hello" && resumedFrames[0].frame.resumed).toBe(true);
    expect(resumedFrames.filter((entry) => entry.frame.kind === "packets")).toHaveLength(1);

    // Cursor from an old streamId returns resumed: false with progress.
    const cold = await connectPeer(feed, client, { "last-event-id": "old-stream:99" }, `?since=${replayCursor}`);
    const coldHello = parseSseFrames(cold.chunks)[0]?.frame;
    expect(coldHello?.kind === "hello" && coldHello.resumed).toBe(false);
    expect(coldHello?.kind === "hello" && coldHello.progress?.length).toBe(1);

    // Revoking peer stops delivery before the next batch is written.
    resumed.chunks = [];
    peerAllowed = false;
    feed.publishDelta({ threadId: "thread-1", turnId: "t5", itemId: "a5", text: "must-not-leak" });
    expect(resumed.chunks.join("")).not.toContain("must-not-leak");
    expect(resumed.wasDestroyed || resumed.ended).toBe(true);
    expect(feed.recheckEligibility()).toBe(0);
  });

  it("refuses insecure non-HTTPS receiver URLs and non-loopback HTTP URLs", () => {
    const dirB = tempDir("recv-b-");
    const dirA = tempDir("recv-a-");
    const peerClient = createLiveSyncPeerClient({
      dataDir: dirB,
      deviceId: "pc-b",
      hostDeviceId: "pc-a",
      ownerSub: () => "owner-1",
      workspaceId: () => "ws-1",
      hostPublicKey: () => seatKey(dirA),
    });
    const sink: LiveSyncPacketSink = {
      ingestLivePackets: async () => ({ applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected: 0, staged: 0, duplicates: 0, deferred: false }),
    };
    const make = (url: string, allowInsecureHttp?: boolean) => {
      const opts: LiveSyncReceiverOptions = { url, allowInsecureHttp, peerClient, sink, hostWriterId: () => "writer-a" };
      return createLiveSyncReceiver(opts);
    };
    expect(() => make("http://127.0.0.1:9999")).toThrow(/https/i);
    expect(() => make("http://192.168.1.20:9999", true)).toThrow(/loopback/i);
    const ok = make("http://127.0.0.1:9999", true);
    receivers.push(ok);
    const state: LiveSyncReceiverState = ok.state();
    expect(state).toBe("idle");
  });
});

describe("direct validated v2 packet ingestion", () => {
  const scope = { botSyncId: "bot-1", threadId: "thread-1" };
  const msg = (id: string, text: string, parentId: string | null = null): Message => ({
    id, role: "user", kind: "text", at: 10, text, parentId,
  });

  it("ingests directly, holds missing parents, deduplicates equal bytes, quarantines mismatched bytes, supports fragments, and skips Drive metadata", () => {
    // Produce packets from engine A in its own DB file by temporarily opening a staging engine, then swap.
    const folderA = tempDir("eng-folder-a-");
    const folderB = tempDir("eng-folder-b-");
    const dirA = tempDir("eng-dir-a-");
    const dirB = tempDir("eng-dir-b-");
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });

    // Create engine B against the active test DB.
    const engineB = createSyncEngine({ folder: folderB, dataDir: dirB, deviceId: "pc-b", headBytes: 4096 });
    const writerA = "writer-a-unit";
    const writerC = "writer-c-unit";

    const v1 = JSON.stringify({ seq: 1, seen: {}, kind: "row", rowId: "m1", baseStamp: null, value: msg("m1", "first"), origin: "pc-a" });
    const v2 = JSON.stringify({ seq: 2, seen: { [writerA]: 1 }, kind: "row", rowId: "m2", baseStamp: null, value: msg("m2", "second", "m1"), origin: "pc-a" });
    const v3Cross = JSON.stringify({ seq: 3, seen: { [writerA]: 2, [writerC]: 1 }, kind: "row", rowId: "m3", baseStamp: null, value: msg("m3", "after-c", "mc"), origin: "pc-a" });
    const vc1 = JSON.stringify({ seq: 1, seen: { [writerA]: 2 }, kind: "row", rowId: "mc", baseStamp: null, value: msg("mc", "from-c", "m2"), origin: "pc-c" });

    // Register a pending Drive hold on folderB; live ingestion must not satisfy it.
    syncHold.feed(folderB, new Map([
      [`threads-v2/bot-1/thread-1/${writerA}/head.json`, [{
        id: "drive-file-1",
        name: "head.json",
        mimeType: "application/octet-stream",
        md5Checksum: "a".repeat(32),
        size: "100",
        createdTime: "2026-01-01T00:00:00.000Z",
        modifiedTime: "2026-01-01T00:00:00.000Z",
        trashed: false,
      }]],
    ]), { profileDeviceId: "pc-b", writerId: engineB.writerId, memoryDeviceId: "000000000001" });
    expect(syncHold.until("thread-1")).toBeDefined();

    // Deliver child (seq 2) before parent (seq 1): staged, not applied.
    const childFirst: LivePacketIngestResult = engineB.ingestLivePackets(scope, writerA, [rawPacket(2, v2)]);
    expect(childFirst).toMatchObject({ staged: 1, duplicates: 0, applied: 0, quarantined: 0, rejected: 0 });
    expect(engineB.seen("thread-1")).toEqual({});

    // Deliver parent (seq 1): both seq 1 and seq 2 apply in order.
    const parentNow = engineB.ingestLivePackets(scope, writerA, [rawPacket(1, v1)]);
    expect(parentNow).toMatchObject({ staged: 1, duplicates: 0, applied: 2, quarantined: 0, rejected: 0 });
    expect(engineB.seen("thread-1")).toEqual({ [writerA]: 2 });

    // Equal duplicate range is strictly idempotent.
    const dup = engineB.ingestLivePackets(scope, writerA, [rawPacket(1, v1), rawPacket(2, v2)]);
    expect(dup).toMatchObject({ staged: 0, duplicates: 2, applied: 0, quarantined: 0, rejected: 0 });

    // Unequal bytes for an existing (writer, seq) quarantine cleanly and do not insert later packets in the batch.
    const tampered = JSON.stringify({ seq: 2, seen: { [writerA]: 1 }, kind: "row", rowId: "m2", baseStamp: null, value: msg("m2", "TAMPERED", "m1"), origin: "pc-a" });
    const conflict = engineB.ingestLivePackets(scope, writerA, [rawPacket(2, tampered), rawPacket(3, v3Cross)]);
    expect(conflict).toMatchObject({ staged: 0, quarantined: 1, rejected: 1, applied: 0 });
    expect(engineB.state(scope).quarantined).toBe(1);
    expect(engineB.variants(scope, "row", "m2")[0]?.version.value).toMatchObject({ text: "second" });

    // Corrupt wire hash mismatch is rejected without adding quarantine or staging.
    const badHash = engineB.ingestLivePackets(scope, writerA, [{ seq: 3, hash: "0".repeat(64), bytes: Buffer.from(v3Cross).toString("base64") }]);
    expect(badHash).toMatchObject({ staged: 0, quarantined: 0, rejected: 1 });

    // Cross-writer dependency holds until writerC seq 1 arrives.
    const holdCross = engineB.ingestLivePackets(scope, writerA, [rawPacket(3, v3Cross)]);
    expect(holdCross).toMatchObject({ staged: 1, applied: 0, quarantined: 0, rejected: 0 });
    const releaseCross = engineB.ingestLivePackets(scope, writerC, [rawPacket(1, vc1)]);
    expect(releaseCross).toMatchObject({ staged: 1, applied: 2, quarantined: 0, rejected: 0 });
    expect(engineB.seen("thread-1")).toEqual({ [writerA]: 3, [writerC]: 1 });

    // Own-writer packets are rejected.
    const ownReject = engineB.ingestLivePackets(scope, engineB.writerId, [rawPacket(1, v1)]);
    expect(ownReject.rejected).toBeGreaterThan(0);

    // Local packet reads emit only local writer's rows.
    const localCommit = engineB.commit(scope, [{ kind: "row", value: msg("local-big", "x".repeat(3000), "m3") }]);
    expect(localCommit.applied).toBeGreaterThan(1); // fragmented under headBytes=4096
    const localRange = engineB.localPackets("thread-1", 0);
    expect(localRange.length).toBe(localCommit.applied);
    expect(JSON.parse(Buffer.from(localRange[0]!.bytes, "base64").toString("utf8")).kind).toBe("fragment");

    // Multi-fragment large row from writerC spans separate frames under headBytes=4096 and assembles once complete.
    const bigRow = msg("c-big", "y".repeat(3000), "mc");
    const encoded = Buffer.from(JSON.stringify({ seq: 3, seen: { [writerC]: 1 }, kind: "row", rowId: "c-big", baseStamp: null, value: bigRow, origin: "pc-c" }), "utf8");
    const checksum = createHash("sha256").update(encoded).digest("hex");
    const half = Math.ceil(encoded.length / 2);
    const frag1 = JSON.stringify({ seq: 2, seen: { [writerC]: 1 }, kind: "fragment", rowId: "c-big", baseStamp: null, value: { firstSeq: 2, index: 0, count: 2, hash: checksum, data: encoded.subarray(0, half).toString("base64") }, origin: "pc-c" });
    const frag2 = JSON.stringify({ seq: 3, seen: { [writerC]: 1 }, kind: "fragment", rowId: "c-big", baseStamp: null, value: { firstSeq: 2, index: 1, count: 2, hash: checksum, data: encoded.subarray(half).toString("base64") }, origin: "pc-c" });
    const fragRes1 = engineB.ingestLivePackets(scope, writerC, [rawPacket(2, frag1)]);
    expect(fragRes1).toMatchObject({ staged: 1, applied: 1, quarantined: 0, rejected: 0 });
    expect(engineB.variants(scope, "row", "c-big")).toEqual([]);
    const fragRes2 = engineB.ingestLivePackets(scope, writerC, [rawPacket(3, frag2)]);
    expect(fragRes2).toMatchObject({ staged: 1, applied: 1, quarantined: 0, rejected: 0 });
    expect(engineB.variants(scope, "row", "c-big")[0]?.version.value).toMatchObject({ text: "y".repeat(3000) });

    // Drive heads, seen files, Drive hold, and mirror folder remain completely untouched.
    const db: DatabaseSync = messageDatabase();
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_heads").get()!.n)).toBe(0);
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_files").get()!.n)).toBe(0);
    expect(syncHold.until("thread-1")).toBeDefined();
    expect(readdirSync(folderB)).toEqual([]);
    expect(existsSync(join(folderB, "threads-v2"))).toBe(false);
    expect(existsSync(join(dirA, "messages.db"))).toBe(false);
  });
});

function feedPair(feedOptions: Partial<LiveSyncFeedOptions> = {}) {
  const dirA = tempDir("pair-a-");
  const dirB = tempDir("pair-b-");
  const keyB = seatKey(dirB);
  const auth = createLiveSyncAuth({
    dataDir: dirA,
    deviceId: "pc-a",
    ownerSub: () => "owner-1",
    workspaceId: () => "ws-1",
    peerPublicKey: (peerId) => (peerId === "pc-b" ? keyB : null),
  });
  const source: LiveSyncPacketSource = { writerId: "writer-a", localPackets: () => null, progress: () => [] };
  const feed = createLiveSyncFeed({ auth, source, heartbeatMs: 0, ...feedOptions });
  feeds.push(feed);
  const client = createLiveSyncPeerClient({
    dataDir: dirB,
    deviceId: "pc-b",
    hostDeviceId: "pc-a",
    ownerSub: () => "owner-1",
    workspaceId: () => "ws-1",
    hostPublicKey: () => seatKey(dirA),
  });
  return { feed, client };
}

it("only sends a permission to a PC that understands it and never replays it", async () => {
  const { feed, client } = feedPair();
  const frame = { v: 1, source: "pc-a", kind: "card.decision", threadId: "chat", cardId: "ask", behavior: "allow" } as const;
  for (const extra of [{ behavior: "answer" }, { message: "yes" }, { requestId: "another" }]) {
    expect(parseLiveSyncFrame(JSON.stringify({ ...frame, ...extra }))).toBeNull();
  }
  const old = await connectPeer(feed, client, { "x-wink-card-claims": "1" });
  expect(feed.sendDecision("pc-b", frame)).toBe("forbidden");
  expect(parseSseFrames(old.chunks).map(item => item.frame.kind)).toEqual(["hello"]);
  const headers = { "x-wink-card-claims": "1", "x-wink-card-decisions": "1" };
  const now = await connectPeer(feed, client, headers);
  expect(feed.sendDecision("pc-b", frame)).toBe("forwarded");
  const [hello, sent] = parseSseFrames(now.chunks);
  expect(sent?.frame).toEqual(frame);
  const again = await connectPeer(feed, client, { ...headers, "last-event-id": hello?.frame.kind === "hello" ? hello.frame.cursor : "" });
  expect(parseSseFrames(again.chunks).map(item => item.frame)).toEqual([expect.objectContaining({ kind: "hello", resumed: true })]);
});

it("keeps a held card reply for the replacement feed when the old socket closes", async () => {
  const closed: string[] = [];
  const { feed, client } = feedPair({ cardPeerClosed: peer => closed.push(peer) });
  const headers = { "x-wink-card-claims": "1" };
  const old = await connectPeer(feed, client, headers);
  const latest = await connectPeer(feed, client, headers);
  const card = { v: 1, source: "pc-a", threadId: "thread-1", cardId: "question", seq: 1 } as const;
  feed.sendCard("pc-b", { ...card, kind: "card.claim" });
  old.emit("close");
  expect(closed).toEqual([]);
  expect(old.wasDestroyed).toBe(true);
  feed.sendCard("pc-b", { ...card, kind: "card.reply", choice: 0 });
  expect(parseSseFrames(latest.chunks).map(entry => entry.frame.kind)).toEqual(["hello", "card.claim", "card.reply"]);
  latest.emit("close");
  expect(closed).toEqual(["pc-b"]);
});

describe("live-sync answers to a PC that lacks lines", () => {
  const asks = { "x-wink-live-missing": "1" };
  const kinds = (res: FakeResponse) => parseSseFrames(res.chunks).map(({ frame }) => frame.kind);
  const packetSeqs = (res: FakeResponse) => parseSseFrames(res.chunks).flatMap(({ frame }) => frame.kind === "packets" ? [frame.packets.map(({ seq }) => seq)] : []);
  const ask = { v: 1, kind: "missing.ask", source: "pc-b", threadId: "thread-1", first: 3, last: 400 } as const;

  function rowsFeed(seqs: number[], extra: Partial<LiveSyncFeedOptions> = {}) {
    const packets = seqs.map((seq) => rawPacket(seq, JSON.stringify({ seq })));
    return feedPair({ source: {
      writerId: "writer-a",
      progress: () => [{ botSyncId: "bot-1", threadId: "thread-1", seen: { "writer-a": seqs.at(-1) ?? 0 } }],
      localPackets: (threadId, afterSeq = 0, limit = 128) => ({ botSyncId: "bot-1", threadId, writerId: "writer-a", packets: packets.filter(({ seq }) => seq > afterSeq).slice(0, limit) }),
    }, ...extra });
  }

  it("sends the question before a reply that starts in the same tick", async () => {
    const { feed, client } = rowsFeed([1]);
    const res = await connectPeer(feed, client);
    feed.publishCommit({ botSyncId: "bot-1", threadId: "thread-1", writerId: "writer-a", firstSeq: 1, lastSeq: 1 });
    feed.publishDelta({ threadId: "thread-1", turnId: "t1", itemId: "a1", text: "Looking now " });
    await new Promise((resolve) => setImmediate(resolve));
    expect(kinds(res)).toEqual(["hello", "packets", "delta"]);
  });

  it("tells a returning PC how far each chat is, after what it missed, and an older one nothing new", async () => {
    const { feed, client } = rowsFeed([1, 2, 3]);
    const first = await connectPeer(feed, client, asks);
    const [hello] = parseSseFrames(first.chunks);
    first.emit("close");
    feed.publishCommit({ botSyncId: "bot-1", threadId: "thread-1", writerId: "writer-a", firstSeq: 1, lastSeq: 3 });
    await new Promise((resolve) => setImmediate(resolve));
    const since = { "last-event-id": hello!.frame.kind === "hello" ? hello!.frame.cursor : "" };
    expect(kinds(await connectPeer(feed, client, { ...asks, ...since }))).toEqual(["hello", "packets", "progress"]);
    expect(kinds(await connectPeer(feed, client, since))).toEqual(["hello", "packets"]);
  });

  it("answers with the lines asked for, one page an ask, and never past a line it does not have", async () => {
    const { feed, client } = rowsFeed([...Array.from({ length: 200 }, (_, index) => index + 1), 203, 204]);
    const res = await connectPeer(feed, client, asks);
    feed.answerMissing("pc-b", { ...ask, first: 3, last: 7 });
    feed.answerMissing("pc-b", ask);
    feed.answerMissing("pc-b", { ...ask, first: 195 });
    expect(packetSeqs(res).map((seqs) => [seqs[0], seqs.at(-1)])).toEqual([[3, 7], [3, 130], [195, 200]]);
    expect(parseSseFrames(res.chunks).filter(({ frame }) => frame.kind === "packets").every(({ id }) => id === undefined)).toBe(true);
    res.chunks = [];
    feed.answerMissing("pc-b", { ...ask, first: 201 });
    feed.answerMissing("pc-b", { ...ask, first: 9, last: 8 });
    expect(parseSseFrames(res.chunks).map(({ frame }) => frame.kind === "missing.none" ? frame.first : frame.kind)).toEqual([201, 9]);
  });

  it("gives no line of a chat it does not share", async () => {
    const { feed, client } = rowsFeed([1, 2, 3], { isThreadEligible: () => false });
    const res = await connectPeer(feed, client, asks);
    feed.answerMissing("pc-b", { ...ask, first: 1 });
    expect(kinds(res)).toEqual(["hello", "missing.none"]);
  });

  it("keeps an answer out of the way of new lines on a slow link", async () => {
    const { feed, client } = rowsFeed(Array.from({ length: 300 }, (_, index) => index + 1), { maxPendingFrames: 2 });
    const res = await connectPeer(feed, client, asks);
    res.chunks = [];
    res.pauseWrites = true;
    feed.sendMissing("pc-b", ask);
    feed.answerMissing("pc-b", ask);
    feed.clearPreview({ threadId: "thread-2", reason: "aborted" });
    feed.clearPreview({ threadId: "thread-3", reason: "aborted" });
    res.releaseDrain();
    expect(res.wasDestroyed).toBe(false);
    expect(kinds(res)).toEqual(["missing.ask", "packets", "preview.clear", "preview.clear"]);
  });

  it("sends an older PC neither the question nor an answer", async () => {
    const { feed, client } = rowsFeed([1, 2, 3]);
    const older = await connectPeer(feed, client);
    expect(feed.sendMissing("pc-b", ask)).toBe(false);
    feed.answerMissing("pc-b", ask);
    expect(kinds(older)).toEqual(["hello"]);
    expect(older.wasDestroyed).toBe(false);
  });
});

// Same stitching rules as applyPeerPreviewDelta in src/lib/live-sync-preview.ts: never stitch across missing characters.
function previewTextFrom(chunks: readonly string[]): string {
  let text = "";
  let end: number | null = null;
  for (const { frame } of parseSseFrames(chunks)) {
    if (frame.kind !== "delta" || frame.threadId !== "thread-1") continue;
    const frameEnd = frame.offset + frame.text.length;
    if (frame.replace || (end === null && frame.offset === 0)) {
      text = frame.text;
      end = frameEnd;
    } else if (end !== null && frame.offset <= end && frameEnd > end) {
      text += frame.text.slice(end - frame.offset);
      end = frameEnd;
    }
  }
  return text;
}

describe("live-sync peer previews keep up after a missed update", () => {
  const say = (feed: LiveSyncFeed, text: string) => feed.publishDelta({ threadId: "thread-1", turnId: "t1", itemId: "a1", text });

  it("withholds a long answer from a peer that joined after its opening left the buffer", async () => {
    const { feed, client } = feedPair();
    const steady = await connectPeer(feed, client);
    say(feed, "Do not " + "x".repeat(LIVE_SYNC_MAX_DELTA_CHARS) + "\n");
    const late = await connectPeer(feed, client);
    say(feed, "publish.\n");
    expect(previewTextFrom(steady.chunks)).toMatch(/^Do not /);
    expect(previewTextFrom(late.chunks)).toBe("");
  });

  it("catches a slow peer up after one of its updates was dropped under backpressure", async () => {
    const { feed, client } = feedPair({ maxPendingFrames: 1 });
    const steady = await connectPeer(feed, client);
    const slow = await connectPeer(feed, client);
    steady.chunks = [];
    slow.chunks = [];

    slow.pauseWrites = true;
    say(feed, "Hello ");
    say(feed, "there ");
    // A clear for another chat fills the slow peer's one-slot queue and evicts the queued update.
    feed.clearPreview({ threadId: "thread-2", reason: "aborted" });
    say(feed, "my ");
    slow.releaseDrain();
    expect(feed.stats().droppedPreviews).toBeGreaterThan(0);
    say(feed, "friend, ");
    say(feed, "how are you?\n");

    const full = previewTextFrom(steady.chunks);
    expect(full).toContain("Hello there my friend,");
    expect(previewTextFrom(slow.chunks)).toBe(full);
  });

  it("shows the reply so far to a peer that reconnects in the middle of it", async () => {
    const { feed, client } = feedPair();
    const steady = await connectPeer(feed, client);
    steady.chunks = [];
    const first = await connectPeer(feed, client);
    say(feed, "Hello ");
    say(feed, "there ");
    first.destroy();

    const again = await connectPeer(feed, client);
    again.chunks = [];
    say(feed, "my ");
    say(feed, "friend\n");

    const full = previewTextFrom(steady.chunks);
    expect(full).toContain("Hello there my");
    expect(previewTextFrom(again.chunks)).toBe(full);
  });
});

describe("live-sync progress on accounts with thousands of chats", () => {
  function manyThreads(count: number): LiveSyncThreadProgress[] {
    return Array.from({ length: count }, (_, index) => ({
      botSyncId: `bot-${index % 40}`,
      threadId: `thread-${String(index).padStart(6, "0")}-${"x".repeat(80)}`,
      seen: { "1a000000-0000-4000-8000-000000000000": 1_000 + index, "fc000000-0000-4000-8000-000000000000": index },
    }));
  }

  function sseDataSizes(chunks: readonly string[]): number[] {
    return chunks.join("").split("\n\n").filter((block) => block.trim()).map((block) =>
      block.split("\n").filter((line) => line.startsWith("data: ")).reduce((sum, line) => sum + Buffer.byteLength(line.slice(6), "utf8") + 1, 0));
  }

  it("sends every chat's progress in frames a receiver accepts, on connect and on later progress updates", async () => {
    const threads = manyThreads(6_000);
    expect(Buffer.byteLength(JSON.stringify(threads), "utf8")).toBeGreaterThan(LIVE_SYNC_MAX_FRAME_BYTES);
    const { feed, client } = feedPair({ source: { writerId: "writer-a", localPackets: () => null, progress: () => threads } });

    const res = await connectPeer(feed, client);
    expect(Math.max(...sseDataSizes(res.chunks))).toBeLessThanOrEqual(LIVE_SYNC_MAX_FRAME_BYTES);
    const frames = parseSseFrames(res.chunks).map((entry) => entry.frame);
    expect(frames[0]?.kind).toBe("hello");
    const onConnect = frames.flatMap((frame) => frame.kind === "hello" ? frame.progress ?? [] : frame.kind === "progress" ? frame.threads : []);
    expect(onConnect.map((thread) => thread.threadId)).toEqual(threads.map((thread) => thread.threadId));

    res.chunks = [];
    feed.publishProgress();
    expect(Math.max(...sseDataSizes(res.chunks))).toBeLessThanOrEqual(LIVE_SYNC_MAX_FRAME_BYTES);
    const later = parseSseFrames(res.chunks).flatMap((entry) => entry.frame.kind === "progress" ? entry.frame.threads : []);
    expect(later).toHaveLength(threads.length);
  });

  it("catches up a peer whose progress is several frames long while its connection is slow", async () => {
    const threads = manyThreads(16_000);
    expect(Buffer.byteLength(JSON.stringify(threads), "utf8")).toBeGreaterThan(3 * 1024 * 1024);
    const { feed, client } = feedPair({ source: { writerId: "writer-a", localPackets: () => null, progress: () => threads } });
    const slow = new FakeResponse();
    slow.pauseWrites = true;
    await connectPeer(feed, client, {}, "", undefined, slow);
    const received = () => parseSseFrames(slow.chunks).flatMap((entry) =>
      entry.frame.kind === "hello" ? entry.frame.progress ?? [] : entry.frame.kind === "progress" ? entry.frame.threads : []);
    for (let turn = 0; turn < 64 && received().length < threads.length && !slow.wasDestroyed; turn++) {
      slow.releaseDrain();
      slow.pauseWrites = true;
    }
    expect(slow.wasDestroyed).toBe(false);
    expect(feed.stats().evictedSlowClients).toBe(0);
    expect(received().map((thread) => thread.threadId)).toEqual(threads.map((thread) => thread.threadId));
    expect(Math.max(...sseDataSizes(slow.chunks))).toBeLessThanOrEqual(LIVE_SYNC_MAX_FRAME_BYTES);

    // A later progress update while the connection is still slow replaces, not piles up.
    slow.chunks = [];
    slow.pauseWrites = true;
    feed.publishProgress();
    feed.publishProgress();
    feed.publishProgress();
    for (let turn = 0; turn < 64 && !slow.wasDestroyed; turn++) {
      if (parseSseFrames(slow.chunks).filter((entry) => entry.frame.kind === "progress").length >= 4 && turn > 8) break;
      slow.releaseDrain();
      slow.pauseWrites = true;
    }
    expect(slow.wasDestroyed).toBe(false);
    expect(feed.stats().clients).toBe(1);
  });
});

describe("live-sync receiver recovers from a host or PC that is not ready yet", () => {
  async function serveFeed(feed: LiveSyncFeed): Promise<string> {
    const server = createServer((req, res) => {
      void feed.handle(req, res).then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    // SAFETY: The server listens on an IPv4 loopback TCP port.
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function setup() {
    const dirA = tempDir("ready-a-");
    const dirB = tempDir("ready-b-");
    const keyB = seatKey(dirB);
    const keyA = seatKey(dirA);
    const state = {
      hostOwner: null as string | null,
      hostKnowsPeer: true,
      peerKnowsHost: true,
      peerEligible: true,
    };
    const auth = createLiveSyncAuth({
      dataDir: dirA,
      deviceId: "pc-a",
      ownerSub: () => state.hostOwner,
      workspaceId: () => "ws-1",
      peerPublicKey: (peerId) => (peerId === "pc-b" && state.hostKnowsPeer ? keyB : null),
    });
    const feed = createLiveSyncFeed({ auth, source: { writerId: "writer-a", localPackets: () => null, progress: () => [] }, heartbeatMs: 0 });
    feeds.push(feed);
    const url = await serveFeed(feed);
    const rejections: Array<{ reason: string; status: number }> = [];
    const receiver = createLiveSyncReceiver({
      url,
      allowInsecureHttp: true,
      peerClient: createLiveSyncPeerClient({
        dataDir: dirB,
        deviceId: "pc-b",
        hostDeviceId: "pc-a",
        ownerSub: () => "owner-1",
        workspaceId: () => "ws-1",
        hostPublicKey: () => (state.peerKnowsHost ? keyA : null),
      }),
      hostWriterId: () => "writer-a",
      sink: { ingestLivePackets: async () => ({ applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected: 0, staged: 0, duplicates: 0, deferred: false }) },
      isEligible: () => state.peerEligible,
      onRejected: (reason, status) => rejections.push({ reason, status }),
      staleMs: 0,
      retryMinMs: 5,
      retryMaxMs: 20,
    });
    receivers.push(receiver);
    return { state, feed, receiver, rejections };
  }

  it("connects once the host has loaded its owner after boot", async () => {
    const { state, receiver, rejections } = await setup();
    receiver.start();
    await vi.waitFor(() => expect(rejections).toContainEqual({ reason: "forbidden", status: 403 }));
    state.hostOwner = "owner-1";
    await vi.waitFor(() => expect(receiver.state()).toBe("connected"));
  });

  it("keeps its place on a full PC once it proved itself, not before", async () => {
    const { state, receiver, rejections } = await setup();
    const sockets: Socket[] = [];
    servers.at(-1)!.on("connection", (socket) => sockets.push(socket));
    receiver.start();
    await vi.waitFor(() => expect(rejections).toContainEqual({ reason: "forbidden", status: 403 }));
    expect(sockets.some(keepsRelayPlace)).toBe(false);
    state.hostOwner = "owner-1";
    await vi.waitFor(() => expect(receiver.state()).toBe("connected"));
    expect(sockets.some(keepsRelayPlace)).toBe(true);
  });

  it("connects once the host learns about a newly added PC", async () => {
    const { state, receiver, rejections } = await setup();
    state.hostOwner = "owner-1";
    state.hostKnowsPeer = false;
    receiver.start();
    await vi.waitFor(() => expect(rejections).toContainEqual({ reason: "forbidden", status: 403 }));
    state.hostKnowsPeer = true;
    await vi.waitFor(() => expect(receiver.state()).toBe("connected"));
  });

  it("connects once this newly added PC learns the host's key", async () => {
    const { state, receiver, rejections } = await setup();
    state.hostOwner = "owner-1";
    state.peerKnowsHost = false;
    receiver.start();
    await vi.waitFor(() => expect(rejections.length).toBeGreaterThan(0));
    state.peerKnowsHost = true;
    await vi.waitFor(() => expect(receiver.state()).toBe("connected"));
  });

  it("drops the feed while this PC is not eligible and picks it up again when it is", async () => {
    const { state, feed, receiver } = await setup();
    state.hostOwner = "owner-1";
    receiver.start();
    await vi.waitFor(() => expect(receiver.state()).toBe("connected"));
    state.peerEligible = false;
    feed.publishProgress();
    await vi.waitFor(() => expect(receiver.state()).not.toBe("connected"));
    await vi.waitFor(() => expect(feed.stats().clients).toBe(0));
    state.peerEligible = true;
    await vi.waitFor(() => expect(receiver.state()).toBe("connected"));
  });
});

describe("live-sync takes packets only from the writer a PC publishes in its device record", () => {
  it("refuses a host claiming another PC's writer, so that PC's real packets later are not quarantined", async () => {
    const folder = tempDir("writer-folder-");
    const dirB = tempDir("writer-recv-");
    const dirL = tempDir("writer-host-");
    const dirC = tempDir("writer-c-");
    const writerL = "d0000000-0000-4000-8000-000000000000";
    const writerC = "c0000000-0000-4000-8000-000000000000";
    const now = Date.now();
    writeDeviceRecord(folder, { deviceId: "pc-L", name: "L", host: "l.example.ts.net", loadKey: seatKey(dirL), syncWriter: writerL }, now);
    writeDeviceRecord(folder, { deviceId: "pc-c", name: "C", host: "c.example.ts.net", loadKey: seatKey(dirC), syncWriter: writerC }, now);
    const engineB = createSyncEngine({ folder: tempDir("writer-mirror-"), dataDir: dirB, deviceId: "pc-b", headBytes: 4096 });
    const scope = { botSyncId: "bot-w", threadId: "thread-w" };
    const row = (text: string) => JSON.stringify({ seq: 1, seen: {}, kind: "row", rowId: "c1", baseStamp: null, value: { id: "c1", role: "user", kind: "text", at: 10, text, parentId: null }, origin: "pc-c" });
    const forged = rawPacket(1, row("forged by L"));
    const real = rawPacket(1, row("written on C"));

    // L (another PC) signs in as itself but names C's writer and serves a packet as C.
    const auth = createLiveSyncAuth({
      dataDir: dirL,
      deviceId: "pc-L",
      ownerSub: () => "owner-1",
      workspaceId: () => "ws-1",
      peerPublicKey: (peerId) => (peerId === "pc-b" ? seatKey(dirB) : null),
    });
    const feed = createLiveSyncFeed({
      auth,
      source: { writerId: writerC, localPackets: () => ({ ...scope, writerId: writerC, packets: [forged] }), progress: () => [] },
      heartbeatMs: 0,
    });
    feeds.push(feed);
    const server = createServer((req, res) => {
      void feed.handle(req, res).then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const ingested: string[] = [];
    const rejections: string[] = [];
    const recordOf = (id: string) => listDevices(folder, "pc-b", Date.now()).find((device) => device.deviceId === id);
    const receiver = createLiveSyncReceiver({
      // SAFETY: The server listens on an IPv4 loopback TCP port.
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      allowInsecureHttp: true,
      peerClient: createLiveSyncPeerClient({
        dataDir: dirB,
        deviceId: "pc-b",
        hostDeviceId: "pc-L",
        ownerSub: () => "owner-1",
        workspaceId: () => "ws-1",
        hostPublicKey: () => recordOf("pc-L")?.loadKey ?? null,
      }),
      hostWriterId: () => recordOf("pc-L")?.syncWriter ?? null,
      sink: {
        ingestLivePackets: async (input) => {
          ingested.push(input.writerId);
          return { ...engineB.ingestLivePackets(scope, input.writerId, [...input.packets]), rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, deferred: false };
        },
      },
      onRejected: (reason) => rejections.push(reason),
      staleMs: 0,
      retryMinMs: 5,
      retryMaxMs: 20,
    });
    receivers.push(receiver);
    receiver.start();
    await vi.waitFor(() => expect(rejections).toContain("writer-mismatch"));
    feed.publishCommit({ ...scope, writerId: writerC, firstSeq: 1, lastSeq: 1 });
    await vi.waitFor(() => expect(rejections.filter((reason) => reason === "writer-mismatch").length).toBeGreaterThan(2));
    expect(receiver.state()).not.toBe("connected");
    expect(ingested).toEqual([]);

    // C's real packet arrives later the normal way and lands cleanly.
    const landed = engineB.ingestLivePackets(scope, writerC, [real]);
    expect(landed).toMatchObject({ applied: 1, quarantined: 0, rejected: 0 });
    expect(engineB.state(scope).quarantined).toBe(0);
  });
});
