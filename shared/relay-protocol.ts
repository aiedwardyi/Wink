/**
 * Wink phone relay wire protocol, shared by the relay and the PC harness.
 * See docs/phone-relay-design.md sections 3, 4 and 7.
 *
 * Frames: 4 byte big-endian length, then UTF-8 JSON, at most 16 KiB of JSON.
 * Keys: Ed25519 through node:crypto only. Public keys travel as base64url of
 * the raw 32 bytes, signatures as base64url.
 */

import { createHash, createPublicKey, sign, verify, randomBytes, type KeyObject } from "node:crypto";
import { z } from "zod";

import { LINK_CODE_ALPHABET, LINK_NAME_MAX, LINK_TAG_RE } from "./link-name.ts";
import { RELAY_BASE_RE } from "./relay-host.mjs";
import { relayCodes, roomAlphabet, roomCode, roomLengths, setupCode } from "./wink-codes.mjs";

// ---------------------------------------------------------------------------
// ALPN ids

export const ALPN_CONTROL = "wink-ctl/1";
export const ALPN_DATA = "wink-data/1";
export const ALPN_ACME = "acme-tls/1";

// ---------------------------------------------------------------------------
// Messages

export const PROTOCOL_VERSION = 1;

const count = z.int().min(0);

/** Relay to PC: first frame on a control channel. */
const helloMessageSchema = z.object({ type: z.literal("hello"), v: count, nonce: z.string() });
/** Display name a PC may attach to its account directory entry. */
export const PC_NAME_MAX = 200;
/** Wink profile name a PC may attach. Older relays strip this field. */
export const PERSON_NAME_MAX = 64;

/** PC to relay: `sig` covers authPayload(nonce, label). `account` is a wka1, or null to drop it. */
export const authMessageSchema = z.object({
  type: z.literal("auth"),
  label: z.string(),
  pk: z.string(),
  ticket: z.string(),
  sig: z.string(),
  account: z.string().min(1).max(4096).nullable().optional(),
  name: z.string().max(PC_NAME_MAX).optional(),
  person: z.string().max(PERSON_NAME_MAX).optional(),
  /** The PC takes `poked` frames. Older relays strip this field. */
  pokes: z.literal(true).optional(),
  /** The PC can answer a short guest link. Without it the relay drops the ones it had. Not `links`: 1.0.360 says that and writes a # into its links. */
  shortLinks: z.literal(true).optional(),
});
/** Relay to PC: session accepted. `ticket` and `account` are refreshes past half life. */
export const readyMessageSchema = z.object({
  type: z.literal("ready"),
  session: z.string(),
  poolToken: z.string(),
  pool: z.object({ min: count, max: count }).refine((pool) => pool.min <= pool.max, "pool.min exceeds pool.max"),
  ticket: z.string().optional(),
  account: z.string().optional(),
  /** The relay takes `snag` frames. Older PCs strip this field. */
  snags: z.literal(true).optional(),
  /** The relay takes `active` frames. Older PCs strip this field. */
  active: z.literal(true).optional(),
  reportOwner: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** The relay takes `roomcode` frames. Older PCs strip this field. */
  roomCodes: z.literal(true).optional(),
  /** The relay takes `poke` frames. Older PCs strip this field. */
  pokes: z.literal(true).optional(),
  /** The relay takes `links` frames, and the site has the page for them. Older PCs strip this field, 1.0.361 too. */
  shortLinks: z.literal(true).optional(),
});
/** Relay to PC: a phone waits on an empty pool. */
const wantMessageSchema = z.object({ type: z.literal("want"), n: count });
const pingMessageSchema = z.object({ type: z.literal("ping") });
const pongMessageSchema = z.object({ type: z.literal("pong") });
const noticeCodeSchema = z.enum(["superseded", "draining", "revoked"]);
const noticeMessageSchema = z.object({ type: z.literal("notice"), code: noticeCodeSchema });
/** PC to relay: parks this data channel in the pool. */
const joinMessageSchema = z.object({ type: z.literal("join"), session: z.string(), poolToken: z.string() });
/** Relay to PC: a phone arrived. Raw bytes follow; neither side frames again. */
const goMessageSchema = z.object({ type: z.literal("go"), peer: z.string() });
/** PC to relay, only after a ready with `snags`. The relay validates `data` with teamSnagSchema and drops a bad one. */
const snagMessageSchema = z.object({ type: z.literal("snag"), data: z.unknown() });
/** Relay to PC: the snag with this id is stored or dropped for good. */
const snaggedMessageSchema = z.object({ type: z.literal("snagged"), id: z.string() });
/** PC to relay, only after a ready with `active`: its person used Wink just now. */
const activeMessageSchema = z.object({ type: z.literal("active") });
/** PC to relay, only after a ready with `pokes`: this PC uploaded a change. Not `ping`, which is the keepalive. */
const pokeMessageSchema = z.object({ type: z.literal("poke") });
/** Relay to PC, only after an auth with `pokes`: another PC of the same Google account uploaded a change. */
const pokedMessageSchema = z.object({ type: z.literal("poked") });

/** A short room join code: 8 characters with no 0, O, 1 or I. 6-character codes minted earlier stay valid until they expire. */
export const ROOM_CODE_ALPHABET = roomAlphabet;
export const [SHORT_ROOM_CODE_LENGTH, ROOM_CODE_LENGTH] = roomLengths;
export const ROOM_CODE_RE = roomCode;
export const ROOM_CODE_TTL_MS = 7 * 24 * 60 * 60_000;
/** PC to relay, only after a ready with `roomCodes`: a new short code that points at this PC.
 * `long` asks for 8 characters; an older relay drops it and mints 6, and an older PC never sends it because it can't read 8. */
const roomCodeMessageSchema = z.object({ type: z.literal("roomcode"), id: z.string().max(64), long: z.literal(true).optional() });
/** Relay to PC: the code and when it expires, or neither when the relay refused. */
const roomCodedMessageSchema = z.object({ type: z.literal("roomcoded"), id: z.string(), code: z.string().regex(ROOM_CODE_RE).optional(), exp: count.optional() });

export const GUEST_LINKS_PER_PC = 64;
/** A PC tries the next tag when another PC holds this one under the same name. */
export const LINK_TAG_TRIES = 8;
const guestLinkSchema = z.object({ name: z.string().max(LINK_NAME_MAX), tag: z.string().regex(LINK_TAG_RE) });
export type GuestLinkName = z.infer<typeof guestLinkSchema>;
/** PC to relay, only after a ready with `shortLinks`: every short guest link open on this PC. */
const linksMessageSchema = z.object({ type: z.literal("links"), id: z.string().max(64), links: z.array(guestLinkSchema).max(GUEST_LINKS_PER_PC) });
/** Relay to PC: the ones that lead here now. */
const linkedMessageSchema = z.object({ type: z.literal("linked"), id: z.string(), links: z.array(guestLinkSchema) });

/** The first two characters of a link's code. They follow from the PC, so nobody picks the ones of somebody else's link. */
export function linkTag(name: string, label: string, turn: number): string {
  const [a, b] = createHash("sha256").update(JSON.stringify(["wink-link/1", name, label, turn])).digest();
  return [a!, b!].map((byte) => LINK_CODE_ALPHABET[byte % LINK_CODE_ALPHABET.length]).join("");
}

export const relayMessageSchema = z.discriminatedUnion("type", [
  helloMessageSchema,
  authMessageSchema,
  readyMessageSchema,
  wantMessageSchema,
  pingMessageSchema,
  pongMessageSchema,
  noticeMessageSchema,
  joinMessageSchema,
  goMessageSchema,
  snagMessageSchema,
  snaggedMessageSchema,
  activeMessageSchema,
  roomCodeMessageSchema,
  roomCodedMessageSchema,
  pokeMessageSchema,
  pokedMessageSchema,
  linksMessageSchema,
  linkedMessageSchema,
]);

type HelloMessage = z.infer<typeof helloMessageSchema>;
export type AuthMessage = z.infer<typeof authMessageSchema>;
export type ReadyMessage = z.infer<typeof readyMessageSchema>;
type WantMessage = z.infer<typeof wantMessageSchema>;
type PingMessage = z.infer<typeof pingMessageSchema>;
type PongMessage = z.infer<typeof pongMessageSchema>;
export type NoticeCode = z.infer<typeof noticeCodeSchema>;
type NoticeMessage = z.infer<typeof noticeMessageSchema>;
type JoinMessage = z.infer<typeof joinMessageSchema>;
export type GoMessage = z.infer<typeof goMessageSchema>;
export type SnagMessage = z.infer<typeof snagMessageSchema>;
type SnaggedMessage = z.infer<typeof snaggedMessageSchema>;
type ActiveMessage = z.infer<typeof activeMessageSchema>;
type RoomCodeMessage = z.infer<typeof roomCodeMessageSchema>;
type RoomCodedMessage = z.infer<typeof roomCodedMessageSchema>;
type PokeMessage = z.infer<typeof pokeMessageSchema>;
type PokedMessage = z.infer<typeof pokedMessageSchema>;
type LinksMessage = z.infer<typeof linksMessageSchema>;
type LinkedMessage = z.infer<typeof linkedMessageSchema>;

export type ControlMessage =
  | HelloMessage
  | AuthMessage
  | ReadyMessage
  | WantMessage
  | PingMessage
  | PongMessage
  | NoticeMessage
  | SnagMessage
  | SnaggedMessage
  | ActiveMessage
  | RoomCodeMessage
  | RoomCodedMessage
  | PokeMessage
  | PokedMessage
  | LinksMessage
  | LinkedMessage;
export type DataMessage = JoinMessage | GoMessage;
export type RelayMessage = ControlMessage | DataMessage;

/** True for messages that belong on a control channel (ALPN wink-ctl/1). */
export function isControlMessage(message: RelayMessage): message is ControlMessage {
  return message.type !== "join" && message.type !== "go";
}

/** True for messages that belong on a data channel (ALPN wink-data/1). */
export function isDataMessage(message: RelayMessage): message is DataMessage {
  return message.type === "join" || message.type === "go";
}

// ---------------------------------------------------------------------------
// Team snags: stuck-worker reports from a teammate PC to the relay owner

export const SNAG_EVENTS = ["stalled", "note-lost", "wake-failed", "reply-unwoken"] as const;
/** Bytes of the `snag` frame's JSON. */
export const SNAG_MAX_BYTES = 8 * 1024;
const SNAG_TAIL_CHARS = 3000;
export const SNAG_DETAIL_CHARS = 300;
export const SNAG_NOTES_MAX = 12;
export const SNAG_ID_RE = /^[0-9a-f]{32}$/;

const short = (max: number) => z.string().max(max);
export const teamSnagSchema = z.strictObject({
  id: z.string().regex(SNAG_ID_RE),
  at: z.int().nonnegative(),
  event: z.enum(SNAG_EVENTS),
  build: short(40),
  os: short(20),
  teacher: short(120),
  worker: short(20),
  pane8: z.string().regex(/^[0-9a-zA-Z_-]{0,8}$/),
  label: short(40),
  minutes: z.int().min(0).max(100_000),
  notes: z.array(z.tuple([short(20), z.int().min(0).max(100_000)])).max(SNAG_NOTES_MAX),
  detail: short(SNAG_DETAIL_CHARS),
  tail: short(SNAG_TAIL_CHARS),
});
export type TeamSnag = z.infer<typeof teamSnagSchema>;

// ---------------------------------------------------------------------------
// Frame codec

const FRAME_HEADER_BYTES = 4;
export const MAX_FRAME_BYTES = 16 * 1024;

export class FrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameError";
  }
}

/** Encodes one message. Throws FrameError when the JSON is over MAX_FRAME_BYTES. */
export function encodeFrame(message: RelayMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > MAX_FRAME_BYTES) throw new FrameError(`frame of ${body.length} bytes exceeds ${MAX_FRAME_BYTES}`);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Streaming decoder. push() bytes as they arrive, then call next() until it
 * returns undefined. next() hands out one frame at a time so a caller can
 * stop right after `go` and take the raw bytes behind it with rest(): the
 * phone's ClientHello may share a read with the `go` frame.
 *
 * next() throws FrameError on an oversize length, invalid JSON or an unknown
 * message; the channel is unusable after that.
 */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
    this.chunks.push(buf);
    this.size += buf.length;
  }

  /** Bytes received and not yet consumed by next(). */
  get buffered(): number {
    return this.size;
  }

  /** Next complete message, or undefined when more bytes are needed. */
  next(): RelayMessage | undefined {
    if (this.size < FRAME_HEADER_BYTES) return undefined;
    const head = this.peek(FRAME_HEADER_BYTES);
    const length = head.readUInt32BE(0);
    if (length > MAX_FRAME_BYTES) throw new FrameError(`frame of ${length} bytes exceeds ${MAX_FRAME_BYTES}`);
    if (this.size < FRAME_HEADER_BYTES + length) return undefined;
    const frame = this.take(FRAME_HEADER_BYTES + length);
    const message = relayMessageSchema.safeParse(parseJson(frame.toString("utf8", FRAME_HEADER_BYTES)));
    if (!message.success) throw new FrameError("frame is not a relay message");
    return message.data;
  }

  /** Returns every unconsumed byte and empties the decoder. */
  rest(): Buffer {
    const out = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size);
    this.chunks = [];
    this.size = 0;
    return out;
  }

  private peek(n: number): Buffer {
    if (this.chunks[0].length < n) this.chunks = [Buffer.concat(this.chunks, this.size)];
    return this.chunks[0].subarray(0, n);
  }

  private take(n: number): Buffer {
    if (this.chunks[0].length < n) this.chunks = [Buffer.concat(this.chunks, this.size)];
    const first = this.chunks[0];
    if (first.length === n) this.chunks.shift();
    else this.chunks[0] = first.subarray(n);
    this.size -= n;
    return first.subarray(0, n);
  }
}

// ---------------------------------------------------------------------------
// Labels

const LABEL_LENGTH = 16;
export const LABEL_RE = /^[a-z2-7]{16}$/;

export function relayPcName(label: string, name?: string): string {
  const value = name?.trim();
  if (value && value !== label && !value.startsWith(`${label}.`)) return value;
  return LABEL_RE.test(label) ? "Wink" : label;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase, no padding. */
export function base32lower(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** base32lower(sha256(raw 32 byte Ed25519 public key)), first 16 chars. */
export function labelForPublicKey(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.length !== ED25519_KEY_BYTES) throw new Error("Ed25519 public key must be 32 bytes");
  return base32lower(createHash("sha256").update(rawPublicKey).digest()).slice(0, LABEL_LENGTH);
}

function normalizeBase(base: string): string {
  return base.toLowerCase();
}

export function hostFor(label: string, base: string): string {
  if (!LABEL_RE.test(label)) throw new Error("invalid relay label");
  return `${label}.${normalizeBase(base)}`;
}

/** The label of `<label>.<base>`, or null for any other host. Case-insensitive. */
export function labelFromHost(host: string, base: string): string | null {
  const suffix = `.${normalizeBase(base)}`;
  if (suffix.length < 2) return null;
  const lower = host.toLowerCase();
  if (!lower.endsWith(suffix)) return null;
  const label = lower.slice(0, lower.length - suffix.length);
  return LABEL_RE.test(label) ? label : null;
}

// ---------------------------------------------------------------------------
// Ed25519 helpers

const ED25519_KEY_BYTES = 32;
export const ED25519_SIG_BYTES = 64;
const NONCE_BYTES = 32;
/** Allowed clock difference between signer and verifier, in seconds. */
export const CLOCK_SKEW_SEC = 300;

export const TICKET_PREFIX = relayCodes.pc;
export const ACCOUNT_TICKET_PREFIX = relayCodes.account;
/** base64url(sha256(utf8 Google sub)), no padding. */
const SUB_HASH_RE = /^[A-Za-z0-9_-]{43}$/;
export const INVITE_PREFIX = relayCodes.invite;
const AUTH_CONTEXT = "wink-relay-auth/1";
const MEMBER_CONTEXT = "wink-room-member/1";

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

function fromB64url(text: string): Buffer | null {
  return B64URL_RE.test(text) ? Buffer.from(text, "base64url") : null;
}

/** JSON.parse that yields undefined on bad input; callers validate with a schema. */
function parseJson(text: string): z.core.util.JSONType | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Raw 32 byte public key of an Ed25519 public or private KeyObject. */
export function rawPublicKey(key: KeyObject): Buffer {
  const pub = key.type === "private" ? createPublicKey(key) : key;
  if (pub.asymmetricKeyType !== "ed25519") throw new Error("not an Ed25519 key");
  const x = pub.export({ format: "jwk" }).x;
  if (!x) throw new Error("not an Ed25519 key");
  return Buffer.from(x, "base64url");
}

/** Ed25519 public KeyObject from the base64url of its raw 32 bytes (the wire `pk`), or null. */
export function publicKeyFromRaw(pk: string): KeyObject | null {
  const bytes = fromB64url(pk);
  if (!bytes || bytes.length !== ED25519_KEY_BYTES) return null;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pk }, format: "jwk" });
  } catch {
    return null;
  }
}

/** 32 random bytes, base64url: the hello nonce and the invite nonce. */
export function newNonce(): string {
  return randomBytes(NONCE_BYTES).toString("base64url");
}

function verifySig(publicKey: KeyObject, data: Buffer, sigText: string): boolean {
  const sig = fromB64url(sigText);
  if (!sig || sig.length !== ED25519_SIG_BYTES) return false;
  try {
    return verify(null, data, publicKey, sig);
  } catch {
    return false;
  }
}

const nowSec = (now: number | undefined) => Math.floor((now ?? Date.now()) / 1000);

export interface VerifyOptions {
  /** Current time in ms since epoch. Defaults to Date.now(). */
  now?: number;
}

export type VerifyResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Operator-signed proof that `pk` may hold `label`. Times are seconds since epoch. */
export const ticketClaimsSchema = z.object({
  label: z.string().regex(LABEL_RE),
  pk: z.string(),
  iat: z.int(),
  exp: z.int(),
});
export type TicketClaims = z.infer<typeof ticketClaimsSchema>;

/** Operator-signed enrollment invite. `exp` is seconds since epoch. `test` keeps the PC off the team page. */
const inviteClaimsSchema = z.object({ exp: z.int(), nonce: z.string().min(1), test: z.literal(true).optional() });
export type InviteClaims = z.infer<typeof inviteClaimsSchema>;

/** Signed `<prefix>.<b64url json>.<b64url sig>`; the signature covers `<prefix>.<b64url json>`. */
function signToken(prefix: string, payload: TicketClaims | InviteClaims | AccountTicketClaims, privateKey: KeyObject): string {
  const signed = `${prefix}.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
  return `${signed}.${sign(null, Buffer.from(signed, "ascii"), privateKey).toString("base64url")}`;
}

function openToken<T>(prefix: string, token: string, publicKey: KeyObject, schema: z.ZodType<T>): VerifyResult<T> {
  if (token.length > MAX_FRAME_BYTES) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== prefix) return { ok: false, reason: "malformed" };
  const body = fromB64url(parts[1]);
  if (!body) return { ok: false, reason: "malformed" };
  if (!verifySig(publicKey, Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"), parts[2])) {
    return { ok: false, reason: "bad-signature" };
  }
  const claims = schema.safeParse(parseJson(body.toString("utf8")));
  return claims.success ? { ok: true, value: claims.data } : { ok: false, reason: "malformed" };
}

function checkTimes(iat: number, exp: number, now: number | undefined): string | null {
  const t = nowSec(now);
  if (exp + CLOCK_SKEW_SEC <= t) return "expired";
  if (iat - CLOCK_SKEW_SEC > t) return "not-yet-valid";
  return null;
}

export function signTicket(claims: TicketClaims, operatorPrivateKey: KeyObject): string {
  return signToken(TICKET_PREFIX, ticketClaimsSchema.parse(claims), operatorPrivateKey);
}

/** Operator-signed binding of one PC label to one Google account. Times are seconds since epoch. */
export const accountTicketClaimsSchema = z.object({
  label: z.string().regex(LABEL_RE),
  subHash: z.string().regex(SUB_HASH_RE),
  iat: z.int(),
  exp: z.int(),
});
export type AccountTicketClaims = z.infer<typeof accountTicketClaimsSchema>;

export function signAccountTicket(claims: AccountTicketClaims, operatorPrivateKey: KeyObject): string {
  return signToken(ACCOUNT_TICKET_PREFIX, accountTicketClaimsSchema.parse(claims), operatorPrivateKey);
}

/** Checks the operator signature and lifetime. The label inside must match the authenticated PC. */
export function verifyAccountTicket(
  ticket: string,
  operatorPublicKey: KeyObject,
  options: VerifyOptions = {},
): VerifyResult<AccountTicketClaims> {
  const opened = openToken(ACCOUNT_TICKET_PREFIX, ticket, operatorPublicKey, accountTicketClaimsSchema);
  if (!opened.ok) return opened;
  const timeError = checkTimes(opened.value.iat, opened.value.exp, options.now);
  return timeError ? { ok: false, reason: timeError } : opened;
}

/** Checks signature, label derived from pk, and lifetime with CLOCK_SKEW_SEC slack. */
export function verifyTicket(
  ticket: string,
  operatorPublicKey: KeyObject,
  options: VerifyOptions = {},
): VerifyResult<TicketClaims> {
  const opened = openToken(TICKET_PREFIX, ticket, operatorPublicKey, ticketClaimsSchema);
  if (!opened.ok) return opened;
  const claims = opened.value;
  const raw = fromB64url(claims.pk);
  if (!raw || raw.length !== ED25519_KEY_BYTES) return { ok: false, reason: "malformed" };
  if (labelForPublicKey(raw) !== claims.label) return { ok: false, reason: "label-mismatch" };
  const timeError = checkTimes(claims.iat, claims.exp, options.now);
  return timeError ? { ok: false, reason: timeError } : opened;
}

/** Mints an invite valid for `ttlSec` (7 days by default). */
export function mintInvite(
  operatorPrivateKey: KeyObject,
  options: { now?: number; ttlSec?: number; nonce?: string; test?: boolean } = {},
): string {
  const exp = nowSec(options.now) + (options.ttlSec ?? 7 * 24 * 60 * 60);
  const claims: InviteClaims = { exp, nonce: options.nonce ?? newNonce() };
  if (options.test) claims.test = true;
  return signToken(INVITE_PREFIX, inviteClaimsSchema.parse(claims), operatorPrivateKey);
}

/** Checks signature and expiry. Single use is the relay's job (it keeps used nonces). */
export function verifyInvite(
  invite: string,
  operatorPublicKey: KeyObject,
  options: VerifyOptions = {},
): VerifyResult<InviteClaims> {
  const opened = openToken(INVITE_PREFIX, invite, operatorPublicKey, inviteClaimsSchema);
  if (!opened.ok) return opened;
  if (opened.value.exp + CLOCK_SKEW_SEC <= nowSec(options.now)) return { ok: false, reason: "expired" };
  return opened;
}

// ---------------------------------------------------------------------------
// Setup codes

/**
 * What an operator sends a teammate: `wks1:<base>:<invite>`. It carries the
 * relay's base domain so no build has to name one. Neither part contains ":".
 */
export const SETUP_PREFIX = setupCode;
export { RELAY_BASE_RE };
const SETUP_INVITE_RE = new RegExp(`^${INVITE_PREFIX}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`);

export interface SetupCode {
  base: string;
  invite: string;
}

/** "malformed" covers a wrong prefix or part count. */
export type SetupCodeProblem = "malformed" | "bad-base" | "bad-invite";

export function parseSetupCode(code: string): { ok: true; value: SetupCode } | { ok: false; reason: SetupCodeProblem } {
  const parts = code.trim().split(":");
  if (parts.length !== 3 || parts[0] !== SETUP_PREFIX) return { ok: false, reason: "malformed" };
  const base = parts[1].toLowerCase();
  if (!RELAY_BASE_RE.test(base)) return { ok: false, reason: "bad-base" };
  const invite = parts[2];
  if (invite.length > MAX_FRAME_BYTES || !SETUP_INVITE_RE.test(invite)) return { ok: false, reason: "bad-invite" };
  return { ok: true, value: { base, invite } };
}

export function buildSetupCode(base: string, invite: string): string {
  const code = `${SETUP_PREFIX}:${base.trim().toLowerCase()}:${invite.trim()}`;
  const parsed = parseSetupCode(code);
  if (!parsed.ok) throw new Error(parsed.reason === "bad-base" ? "base is not a domain name" : "invalid invite");
  return code;
}

/** Bytes the control `auth` signature covers: "wink-relay-auth/1" | nonce | label. */
function authPayload(nonce: string, label: string): Buffer | null {
  const nonceBytes = fromB64url(nonce);
  if (!nonceBytes || nonceBytes.length !== NONCE_BYTES || !LABEL_RE.test(label)) return null;
  return Buffer.concat([Buffer.from(AUTH_CONTEXT, "ascii"), nonceBytes, Buffer.from(label, "ascii")]);
}

/** PC side: signs the relay's hello nonce for `label`, returns base64url. */
export function signAuth(privateKey: KeyObject, nonce: string, label: string): string {
  const payload = authPayload(nonce, label);
  if (!payload) throw new Error("invalid nonce or label");
  return sign(null, payload, privateKey).toString("base64url");
}

/** Relay side: `sig` is by `pk` over the nonce and label, and `label` derives from `pk`. */
export function verifyAuth(pk: string, nonce: string, label: string, sig: string): boolean {
  const publicKey = publicKeyFromRaw(pk);
  const payload = authPayload(nonce, label);
  if (!publicKey || !payload) return false;
  if (labelForPublicKey(rawPublicKey(publicKey)) !== label) return false;
  return verifySig(publicKey, payload, sig);
}

/** Bytes a group member's proof covers: context, the host's label, the group's id and the member's id, a line each. */
function memberPayload(hostLabel: string, roomId: string, personId: string): Buffer | null {
  if (!LABEL_RE.test(hostLabel) || ![roomId, personId].every((id) => /^[\w-]{1,64}$/.test(id))) return null;
  return Buffer.from([MEMBER_CONTEXT, hostLabel, roomId, personId].join("\n"), "ascii");
}

/** Member side: `<pk>.<sig>`, which proves this PC's label to that host for that member of that group only. */
export function signMember(privateKey: KeyObject, hostLabel: string, roomId: string, personId: string): string | null {
  const payload = memberPayload(hostLabel, roomId, personId);
  return payload && `${rawPublicKey(privateKey).toString("base64url")}.${sign(null, payload, privateKey).toString("base64url")}`;
}

/** Host side: the label of the PC that signed `proof`, or null when it does not hold for this host, group and member. */
export function provenMemberLabel(proof: string, hostLabel: string, roomId: string, personId: string): string | null {
  const [pk, sig, ...rest] = proof.split(".");
  const publicKey = publicKeyFromRaw(pk!);
  const payload = memberPayload(hostLabel, roomId, personId);
  if (!publicKey || !payload || !sig || rest.length || !verifySig(publicKey, payload, sig)) return null;
  return labelForPublicKey(rawPublicKey(publicKey));
}

// ---------------------------------------------------------------------------
// Settings status (section 7), GET /api/phone-relay/status

export type PhoneRelayState =
  | "off"
  | "enrolling"
  | "certifying"
  | "connected"
  | "reconnecting"
  | "rejected"
  | "cert-error";

export interface PhoneRelayStatus {
  state: PhoneRelayState;
  /** `<label>.<base>` once an identity exists. */
  host: string | null;
  relayRttMs: number | null;
  poolIdle: number;
  /** Certificate expiry, ms since epoch. */
  certNotAfter: number | null;
  lastError: string | null;
  /** Next reconnect attempt, ms since epoch. */
  nextRetryAt: number | null;
  /** The connected relay takes stuck-worker reports. */
  snags?: boolean;
  reportOwner?: string;
}

export const PHONE_RELAY_OFF: Readonly<PhoneRelayStatus> = Object.freeze({
  state: "off",
  host: null,
  relayRttMs: null,
  poolIdle: 0,
  certNotAfter: null,
  lastError: null,
  nextRetryAt: null,
});
