// Phones paired for relay access (docs/phone-relay-design.md section 8) or the Tailscale link,
// ported from the companion's DeviceRegistry. Tokens live on disk only as
// SHA-256 digests; every check runs synchronously, so concurrent requests
// cannot redeem one window twice or race a guess counter.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { deviceCodes, pairingDigits } from "../shared/wink-codes.mjs";
import { retryingBusy, writeFileAtomic } from "./atomic.ts";
import { realClock, type Cancel, type Clock } from "./phone-relay/clock.ts";
import { parseJson } from "./schema.ts";

export const PHONES_FILE = "phone-devices.json";
export const PAIRING_TTL_MS = 120_000;
export const MAX_PAIRING_ATTEMPTS = 5;
const DAY_MS = 24 * 60 * 60_000;
export const PHONE_IDLE_MS = 90 * DAY_MS;
export const COOKIE_REFRESH_MS = 7 * DAY_MS;
/** lastSeen is a Settings nicety, not an audit log. */
const LAST_SEEN_WRITE_MS = 60_000;
const TOKEN_PREFIX = deviceCodes.phone;
/** Its own prefix, so a relay session never opens the Tailscale door, nor the reverse. */
export const TAILNET_PREFIX = deviceCodes.tailnet;
/** 1.0.351 drops a `via` it does not know but keeps ids, so the id says it too. */
const TAILNET_ID = "tail-";
const MAX_CREDENTIAL_LENGTH = 128;
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{16,128}$/;

const storedTime = z.number().positive().optional().catch(undefined);
/** Only id and tokenHash decide whether a stored record is a phone; the rest is display and gets defaults. */
const storedPhoneSchema = z.object({
  id: z.string().min(1),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().optional().catch(undefined),
  createdAt: storedTime,
  lastSeenAt: storedTime,
  cookieAt: storedTime,
  via: z.enum(["code", "google", "tailnet"]).optional().catch(undefined),
  sub: z.string().min(1).optional().catch(undefined),
});
const phonesFileSchema = z.object({ phones: z.array(z.unknown()) });

/** How a phone proved itself: a pairing code or QR, this PC's Google account, or the Tailscale link. */
export type PhoneVia = "code" | "google" | "tailnet";

interface PhoneRecord {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  cookieAt: number;
  via?: PhoneVia;
  /** The Google account that admitted it. */
  sub?: string;
  /** Refused, but kept until a write leaves it out, so a failed removal can be retried. */
  revoked?: boolean;
}

export interface PublicPhone {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  /** Signed in over the Tailscale link, so it stays listed with the relay off. */
  tailnet?: true;
}

export interface PairingWindow {
  id: string;
  code: string;
  token: string;
  expiresAt: number;
}

export interface PairingReceipt {
  id: string;
  phone: PublicPhone;
}

export type PairError = "no-pairing" | "wrong-credential" | "too-many-attempts" | "save-failed";
/** An empty token: the phone keeps the one it has. */
export type PairResult = { ok: true; phone: PublicPhone; token: string; bot?: string } | { ok: false; error: PairError };
export type AdmitResult = { ok: true; phone: PublicPhone; token: string } | { ok: false; error: "save-failed" };

interface Replay {
  requestId: string;
  credentialHash: string;
  expiresAt: number;
  result: PairResult;
}

export const mintToken = (kind: keyof typeof deviceCodes) => `${deviceCodes[kind]}${randomBytes(32).toString("base64url")}`;

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Phone-supplied display text: no control characters, bounded. */
function cleanPhoneName(raw: string | undefined): string {
  const name = (raw ?? "").replace(/\p{Cc}/gu, " ").trim().slice(0, 60);
  return name || "Phone";
}

function storedPhone(entry: z.infer<typeof storedPhoneSchema>, now: number): PhoneRecord {
  const createdAt = entry.createdAt ?? now;
  return {
    id: entry.id,
    name: cleanPhoneName(entry.name),
    tokenHash: entry.tokenHash,
    createdAt,
    lastSeenAt: entry.lastSeenAt ?? createdAt,
    cookieAt: entry.cookieAt ?? createdAt,
    via: entry.id.startsWith(TAILNET_ID) ? "tailnet" : entry.via,
    sub: entry.sub,
  };
}

/** Past the cutoff. A browser drops its Tailscale cookie itself after 30 days unused, so a wrong PC clock never ends that one. */
const idle = (phone: PhoneRecord, now: number) => phone.via !== "tailnet" && now - phone.lastSeenAt >= PHONE_IDLE_MS;

const publicPhone = ({ id, name, createdAt, lastSeenAt, via }: PhoneRecord): PublicPhone => ({ id, name, createdAt, lastSeenAt, tailnet: via === "tailnet" ? true : undefined });

export class PhoneDevices {
  private readonly dataDir: string;
  private readonly clock: Clock;
  private phones: PhoneRecord[] = [];
  private window: (PairingWindow & { attemptsLeft: number; bot?: string }) | null = null;
  private receipt: PairingReceipt | null = null;
  private replay: Replay | null = null;
  private replayTimer: Cancel | null = null;
  private readonly lastSeenWrites = new Map<string, number>();
  private saving: Cancel | null = null;

  constructor(dataDir: string, clock: Clock = realClock) {
    this.dataDir = dataDir;
    this.clock = clock;
    try {
      const file = phonesFileSchema.safeParse(parseJson(retryingBusy(() => readFileSync(join(dataDir, PHONES_FILE), "utf8"))));
      const now = clock.now();
      for (const entry of file.success ? file.data.phones : []) {
        const parsed = storedPhoneSchema.safeParse(entry);
        if (parsed.success) this.phones.push(storedPhone(parsed.data, now));
      }
    } catch {
      // First run, or unreadable: no paired phones.
    }
  }

  /** Writes `next` and only then adopts it, so a failed write leaves memory as the file still has it. */
  private persist(next = this.phones): void {
    const phones = next.filter((phone) => !phone.revoked);
    mkdirSync(this.dataDir, { recursive: true });
    writeFileAtomic(join(this.dataDir, PHONES_FILE), `${JSON.stringify({ phones }, null, 2)}\n`, { mode: 0o600 });
    this.phones = phones;
  }

  /** The list in memory is ahead of the file: written again until that works. */
  private persistLater(): void {
    this.saving?.();
    this.saving = this.clock.schedule(LAST_SEEN_WRITE_MS, () => {
      try {
        this.persist();
      } catch {
        this.persistLater();
      }
    });
  }

  list(): PublicPhone[] {
    return this.phones.filter((phone) => !(phone.revoked && phone.via === "tailnet")).map(publicPhone);
  }

  /** Still signed in: not revoked (even if that write failed) and not idle past the cutoff. `tailnet` asks for one door only. */
  paired(id: string, tailnet?: boolean): boolean {
    const record = this.phones.find((phone) => phone.id === id);
    return !!record && !record.revoked && (tailnet === undefined || (record.via === "tailnet") === tailnet) && !idle(record, this.clock.now());
  }

  /** Admitted by the Google account this PC is signed in to now (`sub`), so it may add and remove devices. */
  owner(id: string, sub: string | null | undefined): boolean {
    const record = this.phones.find((phone) => phone.id === id);
    return !!sub && this.paired(id) && record?.via === "google" && record.sub === sub;
  }

  /** Opens a fresh window, replacing any open one. */
  openPairing(bot?: string): PairingWindow {
    this.clearReplay();
    this.receipt = null;
    const window = {
      id: randomUUID(),
      code: String(randomInt(0, 10 ** pairingDigits)).padStart(pairingDigits, "0"),
      token: mintToken("pairing"),
      expiresAt: this.clock.now() + PAIRING_TTL_MS,
      attemptsLeft: MAX_PAIRING_ATTEMPTS,
      bot,
    };
    this.window = window;
    return { id: window.id, code: window.code, token: window.token, expiresAt: window.expiresAt };
  }

  /** The open code leads to a chat, also a phone that is in already. */
  opensChat(): boolean {
    return !!this.window?.bot && this.window.expiresAt > this.clock.now();
  }

  /** Ends window `id` and its receipt; a newer window stays open. */
  closePairing(id: string): void {
    if (this.window?.id === id || this.receipt?.id === id) this.endPairing();
  }

  private endPairing(): void {
    this.window = null;
    this.receipt = null;
    this.clearReplay();
  }

  /** Phone admitted by the last code/QR pairing window, if any; Google sign-ins never set this. */
  pairingReceipt(): PairingReceipt | null {
    return this.receipt;
  }

  private clearReplay(): void {
    this.replay = null;
    this.replayTimer?.();
    this.replayTimer = null;
  }

  /** Redeems the QR token or the 6 digit code. A repeat with the same request id and credential gets the same phone. */
  redeem(credential: string, name: string | undefined, requestId: string | undefined, known: PublicPhone | null = null): PairResult {
    const now = this.clock.now();
    const presented = credential.length <= MAX_CREDENTIAL_LENGTH ? credential : "";
    const id = requestId !== undefined && REQUEST_ID_RE.test(requestId) ? requestId : null;
    if (this.replay && this.replay.expiresAt <= now) this.clearReplay();
    if (id && this.replay && sameText(this.replay.requestId, id) && sameText(this.replay.credentialHash, sha256(presented))) {
      return this.replay.result;
    }
    const window = this.window && this.window.expiresAt > now ? this.window : null;
    if (!window) {
      this.window = null;
      return { ok: false, error: "no-pairing" };
    }
    if (!presented || (!sameText(window.code, presented) && !sameText(window.token, presented))) {
      window.attemptsLeft -= 1;
      if (window.attemptsLeft > 0) return { ok: false, error: "wrong-credential" };
      this.endPairing();
      return { ok: false, error: "too-many-attempts" };
    }
    this.window = null;
    const admitted: PairResult = known ? { ok: true, phone: known, token: "" } : this.admit(name, "code");
    if (!admitted.ok) return admitted;
    const result = { ...admitted, bot: window.bot };
    this.receipt = { id: window.id, phone: result.phone };
    if (id) {
      this.replay = { requestId: id, credentialHash: sha256(presented), expiresAt: window.expiresAt, result };
      this.replayTimer = this.clock.schedule(window.expiresAt - now, () => this.clearReplay());
    }
    return result;
  }

  /** Adds a phone and mints its cookie token. The caller has already checked its proof. `unsaved` lets it in although the list cannot be written now. */
  admit(name: string | undefined, via: PhoneVia, sub?: string, token = mintToken(via === "tailnet" ? "tailnet" : "phone"), unsaved = false): AdmitResult {
    const now = this.clock.now();
    const record: PhoneRecord = {
      id: `${via === "tailnet" ? TAILNET_ID : ""}${randomUUID()}`,
      name: cleanPhoneName(name),
      tokenHash: sha256(token),
      createdAt: now,
      lastSeenAt: now,
      cookieAt: now,
      via,
      sub,
    };
    this.phones.push(record);
    try {
      this.persist();
    } catch {
      if (!unsaved) {
        this.phones.pop();
        return { ok: false, error: "save-failed" };
      }
      this.persistLater();
    }
    return { ok: true, phone: publicPhone(record), token };
  }

  /** The phone holding `token`, or null. `refreshCookie` asks the caller to re-set the cookie (weekly). */
  authenticate(token: string | null | undefined, prefix = TOKEN_PREFIX): { phone: PublicPhone; refreshCookie: boolean } | null {
    if (!token?.startsWith(prefix)) return null;
    const hash = sha256(token);
    const record = this.phones.find((phone) => sameText(phone.tokenHash, hash));
    if (!record || record.revoked) return null;
    const now = this.clock.now();
    if (idle(record, now)) {
      this.phones = this.phones.filter((phone) => phone !== record);
      this.lastSeenWrites.delete(record.id);
      this.persistQuietly();
      return null;
    }
    const refreshCookie = now - record.cookieAt >= COOKIE_REFRESH_MS;
    if (refreshCookie) record.cookieAt = now;
    if (refreshCookie || now - (this.lastSeenWrites.get(record.id) ?? record.lastSeenAt) > LAST_SEEN_WRITE_MS) {
      record.lastSeenAt = now;
      this.lastSeenWrites.set(record.id, now);
      this.persistQuietly();
    }
    return { phone: publicPhone(record), refreshCookie };
  }

  /** A failed timestamp write must never stop a valid phone from working. */
  private persistQuietly(): void {
    try {
      this.persist();
    } catch {
      // The record stays valid in memory; the timestamp can wait.
    }
  }

  /** A browser signing itself out: a failed write leaves it signed in and a retry finds it. Its id, or null. */
  signOut(token: string | null): string | null {
    if (!token?.startsWith(TOKEN_PREFIX)) return null;
    const hash = sha256(token);
    const record = this.phones.find((phone) => sameText(phone.tokenHash, hash));
    if (!record || record.revoked || idle(record, this.clock.now())) return null;
    this.persist(this.phones.filter((phone) => phone !== record));
    this.lastSeenWrites.delete(record.id);
    return record.id;
  }

  revoke(id: string): boolean {
    const record = this.phones.find((phone) => phone.id === id);
    if (!record) return false;
    record.revoked = true;
    this.lastSeenWrites.delete(id);
    try {
      this.persist();
    } catch (error) {
      if (record.via !== "tailnet") throw error;
      this.persistLater();
    }
    return true;
  }
}
