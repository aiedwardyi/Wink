// Scoped mutual peer handshake for live chat sync.
// Uses each PC's X25519 device key under a dedicated HKDF context plus the
// owner account hash, workspace ID, both device IDs, a one-time challenge, and
// the read-only `live-sync` scope. Never reuses browser cookies or load proofs.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import { z } from "zod";

import { googleSubHash } from "../../shared/google-id-token.ts";
import type { DeviceListItem } from "../device-sync.ts";
import { realClock, type Clock } from "../phone-relay/clock.ts";
import { deviceSharedKey, isSeatKey, seatKey } from "../rooms/seat-key.ts";
import { parseJson } from "../schema.ts";
import { LIVE_SYNC_PROTOCOL_VERSION, LIVE_SYNC_SCOPE, liveSyncIdSchema } from "./protocol.ts";

export const LIVE_SYNC_CHALLENGE_PATH = "/api/live-sync/challenge";
export const LIVE_SYNC_FEED_PATH = "/api/live-sync/feed";
export const LIVE_SYNC_LINK_PATH = "/api/live-sync/link";
export const LIVE_SYNC_AUTH_HEADER = "x-wink-live-sync";
export const LIVE_SYNC_OWNER_PROOF_HEADER = "x-wink-live-sync-owner";
export const LIVE_SYNC_CHALLENGE_TTL_MS = 30_000;

/** The one answer for every live sync request that does not start a stream: a plain 403 that tells nothing. */
export function refuseLiveSync(res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end('{"error":"forbidden"}');
}

const HKDF_CONTEXT = "wink live sync v1";
const CLIENT_DOMAIN = "wink-live-sync/client/1";
const HOST_DOMAIN = "wink-live-sync/host/1";
const HEADER_PREFIX = "wls1";
const MAX_CHALLENGES = 64;
const MAX_LINK_CHALLENGES = 4096;
const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;
const HASH_RE = /^[A-Za-z0-9_-]{43}$/;
const LINK_SCOPE_RE = /^link:[A-Za-z0-9_-]{43}$/;
const HEADER_RE = /^wls1\.([A-Za-z0-9][A-Za-z0-9._-]{0,95})\.([A-Za-z0-9_-]{22,64})\.([A-Za-z0-9_-]{22,64})\.([A-Za-z0-9_-]{43})$/;

const challengeRequestSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  scope: z.string().min(1).max(64),
  peerDeviceId: liveSyncIdSchema,
  hostDeviceId: liveSyncIdSchema,
  workspaceId: liveSyncIdSchema,
  ownerHash: z.string().regex(HASH_RE),
  clientNonce: z.string().regex(TOKEN_RE),
}).strict();

const challengeResponseSchema = z.object({
  v: z.literal(LIVE_SYNC_PROTOCOL_VERSION),
  scope: z.string().min(1).max(64),
  hostDeviceId: liveSyncIdSchema,
  challenge: z.string().regex(TOKEN_RE),
  expiresAt: z.number().int().positive(),
  hostProof: z.string().regex(HASH_RE),
}).strict();

export type LiveSyncAuthError =
  | "bad-request"
  | "bad-scope"
  | "bad-device"
  | "unauthorized"
  | "wrong-workspace"
  | "revoked"
  | "no-challenge"
  | "expired"
  | "bad-proof"
  | "busy";

export type LiveSyncChallengeRequest = z.infer<typeof challengeRequestSchema>;
export type LiveSyncChallengeResponse = z.infer<typeof challengeResponseSchema>;

export interface VerifiedPeerSession {
  peerDeviceId: string;
  hostDeviceId: string;
  workspaceId: string;
  ownerHash: string;
  peerPublicKey: string;
  scope: string;
  establishedAt: number;
}

export interface LiveSyncAuthHost {
  dataDir: string;
  deviceId: string;
  ownerSub(): string | null;
  workspaceId(): string | null;
  /** Returns the peer's current X25519 public key while authorized, or null when unknown or revoked. */
  peerPublicKey(peerDeviceId: string): string | null;
  /** Optional extra check when an owner attestation token accompanies the handshake. */
  verifyOwnerProof?(
    proof: string,
    context: { peerDeviceId: string; ownerSub: string; workspaceId: string; challenge: string },
  ): Promise<boolean> | boolean;
  clock?: Clock;
  challengeTtlMs?: number;
}

export interface LiveSyncAuth {
  readonly deviceId: string;
  parseChallengeRequest(raw: string): LiveSyncChallengeRequest | null;
  issueChallenge(input: LiveSyncChallengeRequest):
    | { ok: true; response: LiveSyncChallengeResponse }
    | { ok: false; status: 400 | 401 | 403; error: LiveSyncAuthError };
  verifyHandshake(header: string | undefined, ownerProof?: string, scope?: string): Promise<
    | { ok: true; session: VerifiedPeerSession }
    | { ok: false; status: 401 | 403; error: LiveSyncAuthError }
  >;
  isSessionEligible(session: VerifiedPeerSession): boolean;
  clear(): void;
}

export interface LiveSyncPeerClientOptions {
  dataDir: string;
  deviceId: string;
  hostDeviceId: string;
  ownerSub(): string | null;
  workspaceId(): string | null;
  /** Pinned X25519 public key of the host PC from its verified device record. */
  hostPublicKey(): string | null;
  ownerProof?(context: { challenge: string; hostDeviceId: string; workspaceId: string }): Promise<string | null> | string | null;
}

export interface LiveSyncPeerClient {
  readonly deviceId: string;
  readonly hostDeviceId: string;
  createChallengeRequest(scope?: string): LiveSyncChallengeRequest | null;
  completeChallenge(
    request: LiveSyncChallengeRequest,
    response: LiveSyncChallengeResponse,
  ): { header: string; workspaceId: string; ownerHash: string; hostPublicKey: string; challenge: string } | null;
  parseChallengeResponse(raw: string): LiveSyncChallengeResponse | null;
  isHostStillEligible(binding: { workspaceId: string; ownerHash: string; hostPublicKey: string }): boolean;
  ownerProof?(context: { challenge: string; hostDeviceId: string; workspaceId: string }): Promise<string | null> | string | null;
}

interface PendingChallenge {
  scope: string;
  peerDeviceId: string;
  workspaceId: string;
  ownerHash: string;
  clientNonce: string;
  peerPublicKey: string;
  challenge: string;
  expiresAt: number;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

/** A proof for one question to another PC's links is good for that question alone. */
export const linkScope = (query: URLSearchParams): string => `link:${digest(query.toString())}`;

const knownScope = (scope: string) => scope === LIVE_SYNC_SCOPE || LINK_SCOPE_RE.test(scope);

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function proofMac(
  dataDir: string,
  otherPublicKey: string,
  domain: string,
  fields: {
    scope: string;
    ownerHash: string;
    workspaceId: string;
    hostDeviceId: string;
    peerDeviceId: string;
    hostPublicKey: string;
    peerPublicKey: string;
    challenge: string;
    clientNonce: string;
  },
): string | null {
  try {
    const key = deviceSharedKey(dataDir, otherPublicKey, HKDF_CONTEXT);
    const transcript = JSON.stringify([
      domain,
      fields.scope,
      fields.ownerHash,
      fields.workspaceId,
      fields.hostDeviceId,
      fields.peerDeviceId,
      fields.hostPublicKey,
      fields.peerPublicKey,
      fields.challenge,
      fields.clientNonce,
    ]);
    return createHmac("sha256", key).update(transcript, "utf8").digest("base64url");
  } catch {
    return null;
  }
}

/** Reads a non-current peer's validated X25519 device key from listed device records. */
export function peerKeyFromDevices(devices: readonly DeviceListItem[], peerDeviceId: string): string | null {
  const match = devices.find((device) => !device.current && device.deviceId === peerDeviceId);
  if (!match || !isSeatKey(match.loadKey)) return null;
  return match.loadKey;
}

export function createLiveSyncAuth(host: LiveSyncAuthHost): LiveSyncAuth {
  liveSyncIdSchema.parse(host.deviceId);
  const clock = host.clock ?? realClock;
  const challengeTtlMs = host.challengeTtlMs ?? LIVE_SYNC_CHALLENGE_TTL_MS;
  // Apart, since a page asks once for each of its files and would push the chat line's question out.
  const chatChallenges = new Map<string, PendingChallenge>();
  const linkChallenges = new Map<string, PendingChallenge>();
  const challengesFor = (scope: string) => scope === LIVE_SYNC_SCOPE ? chatChallenges : linkChallenges;

  function pruneExpired(challenges: Map<string, PendingChallenge>, now: number): void {
    for (const [key, entry] of challenges) {
      if (entry.expiresAt <= now) challenges.delete(key);
    }
  }

  function ownPublicKey(): string | null {
    try {
      const key = seatKey(host.dataDir);
      return isSeatKey(key) ? key : null;
    } catch {
      return null;
    }
  }

  function parseChallengeRequest(raw: string): LiveSyncChallengeRequest | null {
    try {
      const parsed = challengeRequestSchema.safeParse(parseJson(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function issueChallenge(input: LiveSyncChallengeRequest):
    | { ok: true; response: LiveSyncChallengeResponse }
    | { ok: false; status: 400 | 401 | 403; error: LiveSyncAuthError } {
    const parsed = challengeRequestSchema.safeParse(input);
    if (!parsed.success) return { ok: false, status: 400, error: "bad-request" };
    const req = parsed.data;
    if (!knownScope(req.scope)) return { ok: false, status: 401, error: "bad-scope" };
    if (req.hostDeviceId !== host.deviceId || req.peerDeviceId === host.deviceId) {
      return { ok: false, status: 401, error: "bad-device" };
    }
    const ownerSub = host.ownerSub();
    const workspaceId = host.workspaceId();
    const hostPublicKey = ownPublicKey();
    if (!ownerSub || !workspaceId || !hostPublicKey) return { ok: false, status: 403, error: "unauthorized" };
    const expectedOwnerHash = googleSubHash(ownerSub);
    if (!sameText(req.ownerHash, expectedOwnerHash)) return { ok: false, status: 403, error: "unauthorized" };
    if (!sameText(req.workspaceId, workspaceId)) return { ok: false, status: 403, error: "wrong-workspace" };
    const peerPublicKey = host.peerPublicKey(req.peerDeviceId);
    if (!peerPublicKey || !isSeatKey(peerPublicKey)) return { ok: false, status: 403, error: "revoked" };

    const now = clock.now();
    const challenges = challengesFor(req.scope);
    pruneExpired(challenges, now);
    if (linkChallenges.size >= MAX_LINK_CHALLENGES && challenges === linkChallenges) return { ok: false, status: 403, error: "busy" };
    if (chatChallenges.size >= MAX_CHALLENGES && challenges === chatChallenges) challenges.delete(challenges.keys().next().value!);

    const challenge = randomBytes(32).toString("base64url");
    const expiresAt = now + challengeTtlMs;
    const hostProof = proofMac(host.dataDir, peerPublicKey, HOST_DOMAIN, {
      scope: req.scope,
      ownerHash: expectedOwnerHash,
      workspaceId,
      hostDeviceId: host.deviceId,
      peerDeviceId: req.peerDeviceId,
      hostPublicKey,
      peerPublicKey,
      challenge,
      clientNonce: req.clientNonce,
    });
    if (!hostProof) return { ok: false, status: 403, error: "unauthorized" };

    challenges.set(digest(challenge), {
      scope: req.scope,
      peerDeviceId: req.peerDeviceId,
      workspaceId,
      ownerHash: expectedOwnerHash,
      clientNonce: req.clientNonce,
      peerPublicKey,
      challenge,
      expiresAt,
    });
    return {
      ok: true,
      response: {
        v: LIVE_SYNC_PROTOCOL_VERSION,
        scope: req.scope,
        hostDeviceId: host.deviceId,
        challenge,
        expiresAt,
        hostProof,
      },
    };
  }

  function isSessionEligible(session: VerifiedPeerSession): boolean {
    if (!knownScope(session.scope)) return false;
    if (session.hostDeviceId !== host.deviceId || session.peerDeviceId === host.deviceId) return false;
    const ownerSub = host.ownerSub();
    const workspaceId = host.workspaceId();
    const peerPublicKey = host.peerPublicKey(session.peerDeviceId);
    if (!ownerSub || !workspaceId || !peerPublicKey || !isSeatKey(peerPublicKey)) return false;
    return sameText(googleSubHash(ownerSub), session.ownerHash)
      && sameText(workspaceId, session.workspaceId)
      && sameText(peerPublicKey, session.peerPublicKey);
  }

  async function verifyHandshake(header: string | undefined, ownerProof?: string, scope: string = LIVE_SYNC_SCOPE): Promise<
    | { ok: true; session: VerifiedPeerSession }
    | { ok: false; status: 401 | 403; error: LiveSyncAuthError }
  > {
    if (!header) return { ok: false, status: 401, error: "unauthorized" };
    const match = HEADER_RE.exec(header.trim());
    if (!match) return { ok: false, status: 401, error: "bad-proof" };
    const [, peerDeviceId, challenge, clientNonce, clientProof] = match;
    const key = digest(challenge);
    const challenges = challengesFor(scope);
    const entry = challenges.get(key);
    if (!entry) return { ok: false, status: 401, error: "no-challenge" };
    // Consume the challenge immediately so it can never be replayed or raced.
    challenges.delete(key);

    const now = clock.now();
    if (entry.expiresAt <= now) return { ok: false, status: 401, error: "expired" };
    if (entry.scope !== scope) return { ok: false, status: 401, error: "bad-scope" };
    if (!sameText(entry.peerDeviceId, peerDeviceId) || !sameText(entry.clientNonce, clientNonce)) {
      return { ok: false, status: 401, error: "bad-proof" };
    }
    const ownerSub = host.ownerSub();
    const workspaceId = host.workspaceId();
    const hostPublicKey = ownPublicKey();
    if (!ownerSub || !workspaceId || !hostPublicKey) return { ok: false, status: 403, error: "unauthorized" };
    if (!sameText(googleSubHash(ownerSub), entry.ownerHash)) return { ok: false, status: 403, error: "unauthorized" };
    if (!sameText(workspaceId, entry.workspaceId)) return { ok: false, status: 403, error: "wrong-workspace" };
    const peerPublicKey = host.peerPublicKey(peerDeviceId);
    if (!peerPublicKey || !isSeatKey(peerPublicKey) || !sameText(peerPublicKey, entry.peerPublicKey)) {
      return { ok: false, status: 403, error: "revoked" };
    }

    const expected = proofMac(host.dataDir, peerPublicKey, CLIENT_DOMAIN, {
      scope,
      ownerHash: entry.ownerHash,
      workspaceId: entry.workspaceId,
      hostDeviceId: host.deviceId,
      peerDeviceId,
      hostPublicKey,
      peerPublicKey,
      challenge: entry.challenge,
      clientNonce: entry.clientNonce,
    });
    if (!expected || !sameText(expected, clientProof)) return { ok: false, status: 401, error: "bad-proof" };

    if (host.verifyOwnerProof) {
      if (!ownerProof) return { ok: false, status: 401, error: "unauthorized" };
      const valid = await host.verifyOwnerProof(ownerProof, { peerDeviceId, ownerSub, workspaceId, challenge: entry.challenge });
      if (!valid) return { ok: false, status: 403, error: "unauthorized" };
    }

    const session: VerifiedPeerSession = {
      peerDeviceId,
      hostDeviceId: host.deviceId,
      workspaceId: entry.workspaceId,
      ownerHash: entry.ownerHash,
      peerPublicKey,
      scope,
      establishedAt: now,
    };
    if (!isSessionEligible(session)) return { ok: false, status: 403, error: "revoked" };
    return { ok: true, session };
  }

  return {
    deviceId: host.deviceId,
    parseChallengeRequest,
    issueChallenge,
    verifyHandshake,
    isSessionEligible,
    clear() {
      chatChallenges.clear();
      linkChallenges.clear();
    },
  };
}

export function createLiveSyncPeerClient(options: LiveSyncPeerClientOptions): LiveSyncPeerClient {
  liveSyncIdSchema.parse(options.deviceId);
  liveSyncIdSchema.parse(options.hostDeviceId);

  function ownPublicKey(): string | null {
    try {
      const key = seatKey(options.dataDir);
      return isSeatKey(key) ? key : null;
    } catch {
      return null;
    }
  }

  function createChallengeRequest(scope: string = LIVE_SYNC_SCOPE): LiveSyncChallengeRequest | null {
    if (options.deviceId === options.hostDeviceId) return null;
    const ownerSub = options.ownerSub();
    const workspaceId = options.workspaceId();
    const hostPublicKey = options.hostPublicKey();
    if (!ownerSub || !workspaceId || !hostPublicKey || !isSeatKey(hostPublicKey) || !ownPublicKey()) return null;
    return {
      v: LIVE_SYNC_PROTOCOL_VERSION,
      scope,
      peerDeviceId: options.deviceId,
      hostDeviceId: options.hostDeviceId,
      workspaceId,
      ownerHash: googleSubHash(ownerSub),
      clientNonce: randomBytes(24).toString("base64url"),
    };
  }

  function parseChallengeResponse(raw: string): LiveSyncChallengeResponse | null {
    try {
      const parsed = challengeResponseSchema.safeParse(parseJson(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function isHostStillEligible(binding: { workspaceId: string; ownerHash: string; hostPublicKey: string }): boolean {
    const ownerSub = options.ownerSub();
    const workspaceId = options.workspaceId();
    const hostPublicKey = options.hostPublicKey();
    if (!ownerSub || !workspaceId || !hostPublicKey || !isSeatKey(hostPublicKey)) return false;
    return sameText(googleSubHash(ownerSub), binding.ownerHash)
      && sameText(workspaceId, binding.workspaceId)
      && sameText(hostPublicKey, binding.hostPublicKey);
  }

  function completeChallenge(request: LiveSyncChallengeRequest, response: LiveSyncChallengeResponse) {
    const parsed = challengeResponseSchema.safeParse(response);
    if (!parsed.success) return null;
    const res = parsed.data;
    if (res.hostDeviceId !== options.hostDeviceId || res.scope !== request.scope) return null;
    const ownerSub = options.ownerSub();
    const workspaceId = options.workspaceId();
    const hostPublicKey = options.hostPublicKey();
    const peerPublicKey = ownPublicKey();
    if (!ownerSub || !workspaceId || !hostPublicKey || !isSeatKey(hostPublicKey) || !peerPublicKey) return null;
    const ownerHash = googleSubHash(ownerSub);
    if (!sameText(ownerHash, request.ownerHash) || !sameText(workspaceId, request.workspaceId)) return null;

    const fields = {
      scope: request.scope,
      ownerHash,
      workspaceId,
      hostDeviceId: options.hostDeviceId,
      peerDeviceId: options.deviceId,
      hostPublicKey,
      peerPublicKey,
      challenge: res.challenge,
      clientNonce: request.clientNonce,
    };
    const expectedHost = proofMac(options.dataDir, hostPublicKey, HOST_DOMAIN, fields);
    if (!expectedHost || !sameText(expectedHost, res.hostProof)) return null;
    const clientProof = proofMac(options.dataDir, hostPublicKey, CLIENT_DOMAIN, fields);
    if (!clientProof) return null;

    return {
      header: `${HEADER_PREFIX}.${options.deviceId}.${res.challenge}.${request.clientNonce}.${clientProof}`,
      workspaceId,
      ownerHash,
      hostPublicKey,
      challenge: res.challenge,
    };
  }

  return {
    deviceId: options.deviceId,
    hostDeviceId: options.hostDeviceId,
    createChallengeRequest,
    completeChallenge,
    parseChallengeResponse,
    isHostStillEligible,
    ownerProof: options.ownerProof,
  };
}
