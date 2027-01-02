// Phone sign-in with Google. The PC checks the phone's ID token itself: the
// Web client audience, this PC's own Google account, and a nonce bound both
// to a one-time cookie on this browser and to this PC's relay label. The
// sign-in page computes that nonce for the label it forwards to, so a token
// only ever works at that origin. No Allow tap: the nonce is the guard.
// The Wink app's PC window rides the same sign-in, the loopback way native
// apps sign in: it opens the browser with a public key it holds the private
// half of and a port on its own loopback. The browser brings a one-time code
// back to that port, so only the Wink on the PC that finished the sign-in
// gets it, and the code claims only with the key's signature.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";

import { GoogleIdTokenError, verifyGoogleIdToken, type GoogleIdTokenErrorCode, type GoogleKeySource } from "../shared/google-id-token.ts";
import { singleCookie } from "./phone-auth.ts";
import type { Clock } from "./phone-relay/clock.ts";
import { WINK_COOKIES } from "./wink-cookies.ts";

const GPAIR_COOKIE = WINK_COOKIES.googlePair;
export const GPAIR_TTL_MS = 10 * 60_000;
const GPAIR_CONTEXT = "wink-gpair/1\0";
/** Open challenges kept in memory; the oldest goes first. */
export const MAX_CHALLENGES = 64;
/** How long the Wink app has to claim a finished browser sign-in. */
export const HANDOFF_TTL_MS = 2 * 60_000;
/** The app's Ed25519 public key as `app` carries it, and the one-time code: 32 bytes, base64url. */
export const APP_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
/** A claim's one-time nonce, 16 bytes, and its Ed25519 signature, 64 bytes, base64url. */
export const APP_NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
export const APP_PROOF_RE = /^[A-Za-z0-9_-]{86}$/;

export type GoogleSignInError = "unavailable" | "no-challenge" | "wrong-account" | GoogleIdTokenErrorCode;

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("base64url");

/** What the app signs to claim `code` at `host`. Same text as electron/device-window.cjs. */
export function appClaimMessage(host: string, code: string, nonce: string): string {
  return `wink-app-claim/1\0${host}\0${code}\0${nonce}`;
}

/** The Wink app waiting on this sign-in: its public key and its loopback port. */
export interface AppSignIn {
  key: string;
  port: number;
}

/** Where the browser takes the code: the app's loopback port. */
export interface AppReturn {
  port: number;
  code: string;
}

/** `m` in the sign-in link: names this browser's challenge without revealing it. */
export function challengeMark(challenge: string): string {
  return digest(GPAIR_CONTEXT + challenge);
}

/** The nonce the sign-in page asks Google for, bound to the label it forwards the token to. */
export function pairNonce(label: string, mark: string): string {
  return digest(`${GPAIR_CONTEXT}${label}\0${mark}`);
}

function gpairSetCookie(challenge: string): string {
  return `${GPAIR_COOKIE}=${challenge}; Path=/; Max-Age=${GPAIR_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Lax`;
}

export const GPAIR_CLEAR_COOKIE = `${GPAIR_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export function gpairCookie(cookieHeader: string | undefined): string | null {
  return singleCookie(cookieHeader, GPAIR_COOKIE);
}

function signedBy(key: string, message: string, proof: string): boolean {
  try {
    return verify(null, Buffer.from(message, "utf8"), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" }), Buffer.from(proof, "base64url"));
  } catch {
    return false;
  }
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A phone admitted by Google. The token is the cookie value, kept only in memory. */
export interface GoogleAdmission {
  phone: { id: string; name: string };
  token: string;
}

interface ReplayEntry {
  challengeHash: string;
  credentialHash: string;
  expiresAt: number;
  /** Null once the phone was revoked or this PC's Google account changed; `app` when the Wink app claims it. */
  admitted: GoogleAdmission | { app: AppReturn } | null;
}

interface HandOff {
  expiresAt: number;
  sub: string;
  /** The public key whose signature claims it. */
  key: string;
  /** Nonces already signed, each good once. */
  nonces: Set<string>;
  /** The phone the first claim got, kept for a claim whose reply was lost. */
  admitted: GoogleAdmission | null;
}

export interface PhoneGoogleOptions {
  clock: Clock;
  /** The Web client id this build carries, or null. */
  webClientId: string | null;
  /** This PC's signed-in Google account, or null. */
  owner(): { sub: string } | null;
  keys: GoogleKeySource;
}

export class PhoneGoogle {
  private readonly options: PhoneGoogleOptions;
  /** digest(challenge) to expiry. The challenge itself lives only in the phone's cookie. */
  private readonly challenges = new Map<string, number>();
  /** digest(challenge) to the expiry verify consumed, until remember takes it. */
  private readonly spent = new Map<string, number>();
  /** One admission per challenge, oldest first. Digests only, never the cookie or the credential. */
  private readonly replays = new Map<string, ReplayEntry>();
  /** digest(challenge) to the app waiting on it, for a sign-in the Wink app will claim. */
  private readonly apps = new Map<string, AppSignIn>();
  /** digest(code) to its finished sign-in, until it expires or its phone goes. */
  private readonly handOffs = new Map<string, HandOff>();

  constructor(options: PhoneGoogleOptions) {
    this.options = options;
  }

  /** A Web client and a signed-in account, the PC's half of being able to take a Google sign-in. */
  configured(): boolean {
    return Boolean(this.options.webClientId && this.options.owner());
  }

  /** A fresh challenge: the cookie to set and the sign-in page link for `label`. `app` hands the sign-in to the Wink app. */
  start(label: string, signinUrl: string, app: AppSignIn | null = null) {
    const now = this.options.clock.now();
    for (const [key, expiresAt] of this.challenges) if (expiresAt <= now) this.forget(key);
    if (this.challenges.size >= MAX_CHALLENGES) this.forget(this.challenges.keys().next().value!);
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(digest(challenge), now + GPAIR_TTL_MS);
    if (app) this.apps.set(digest(challenge), app);
    const url = new URL(signinUrl);
    url.searchParams.set("pc", label);
    url.searchParams.set("m", challengeMark(challenge));
    return { cookie: gpairSetCookie(challenge), location: url.toString() };
  }

  /** Checks a phone's ID token against this browser's challenge and consumes the challenge. */
  async verify(challenge: string | null, credential: string, label: string): Promise<{ ok: true; app?: AppSignIn } | { ok: false; error: GoogleSignInError }> {
    const { webClientId, clock } = this.options;
    if (!webClientId || !this.options.owner()) return { ok: false, error: "unavailable" };
    const key = challenge ? digest(challenge) : null;
    const expiresAt = key ? this.challenges.get(key) : undefined;
    if (!challenge || !key || expiresAt === undefined || expiresAt <= clock.now()) return { ok: false, error: "no-challenge" };
    let sub: string;
    try {
      const token = await verifyGoogleIdToken(credential, [webClientId], this.options.keys, {
        now: clock.now(),
        nonce: pairNonce(label, challengeMark(challenge)),
      });
      sub = token.sub;
    } catch (error) {
      if (error instanceof GoogleIdTokenError) return { ok: false, error: error.code };
      throw error;
    }
    // Read again: the account may have changed while the keys loaded.
    const owner = this.options.owner();
    if (!owner) return { ok: false, error: "unavailable" };
    if (!sameText(sub, owner.sub)) return { ok: false, error: "wrong-account" };
    // Once per challenge, even for requests that raced through the key fetch.
    if (!key || !this.challenges.delete(key)) return { ok: false, error: "no-challenge" };
    const app = this.apps.get(key);
    this.apps.delete(key);
    this.hold(key, expiresAt);
    return app ? { ok: true, app } : { ok: true };
  }

  /** Whether this browser's challenge is one the Wink app will claim. */
  appChallenge(challenge: string | null): boolean {
    if (!challenge) return false;
    const key = digest(challenge);
    const expiresAt = this.challenges.get(key);
    return this.apps.has(key) && expiresAt !== undefined && expiresAt > this.options.clock.now();
  }

  /** Keeps a verified sign-in for `app`'s key: the code the browser takes to the app's loopback, or null. */
  handOff(app: AppSignIn): AppReturn | null {
    const owner = this.options.owner();
    if (!owner) return null;
    const now = this.options.clock.now();
    for (const [key, entry] of this.handOffs) if (entry.expiresAt <= now) this.handOffs.delete(key);
    if (this.handOffs.size >= MAX_CHALLENGES) this.handOffs.delete(this.handOffs.keys().next().value!);
    const code = randomBytes(32).toString("base64url");
    this.handOffs.set(digest(code), { expiresAt: now + HANDOFF_TTL_MS, sub: owner.sub, key: app.key, nonces: new Set(), admitted: null });
    return { port: app.port, code };
  }

  /**
   * Checks a claim of `code`: in time, for the same account, signed by its key for `host` with an unused nonce.
   * Null when refused, else the phone an earlier claim got, so a claim whose reply was lost gets that one.
   */
  claim(code: string, nonce: string, proof: string, host: string): { admitted: GoogleAdmission | null } | null {
    const key = digest(code);
    const entry = this.handOffs.get(key);
    if (!entry) return null;
    const owner = this.options.owner();
    if (entry.expiresAt <= this.options.clock.now() || !owner || !sameText(owner.sub, entry.sub)) {
      this.handOffs.delete(key);
      return null;
    }
    if (entry.nonces.has(nonce) || !signedBy(entry.key, appClaimMessage(host, code, nonce), proof)) return null;
    entry.nonces.add(nonce);
    return { admitted: entry.admitted };
  }

  /** Keeps the phone a first claim of `code` got. */
  settle(code: string, admitted: GoogleAdmission): void {
    const entry = this.handOffs.get(digest(code));
    if (entry) entry.admitted = admitted;
  }

  /** Keeps a finished admission until the challenge's own expiry. */
  remember(challenge: string, credential: string, admitted: GoogleAdmission | { app: AppReturn }): void {
    const key = digest(challenge);
    const expiresAt = this.spent.get(key);
    if (expiresAt === undefined || expiresAt <= this.options.clock.now()) return;
    this.spent.delete(key);
    const now = this.options.clock.now();
    for (const [replayKey, entry] of this.replays) if (entry.expiresAt <= now) this.replays.delete(replayKey);
    if (this.replays.size >= MAX_CHALLENGES) this.replays.delete(this.replays.keys().next().value!);
    this.replays.set(key, { challengeHash: key, credentialHash: digest(credential), expiresAt, admitted });
  }

  /** The stored admission, no-challenge if it was dropped, or null if this is not a repeat. */
  replay(challenge: string | null, credential: string): ({ ok: true; app?: undefined } & GoogleAdmission) | { ok: true; app: AppReturn } | { ok: false; error: "no-challenge" } | null {
    if (!challenge) return null;
    const now = this.options.clock.now();
    const challengeHash = digest(challenge);
    const credentialHash = digest(credential);
    for (const [key, entry] of this.replays) {
      if (entry.expiresAt <= now) {
        this.replays.delete(key);
        continue;
      }
      if (!sameText(entry.challengeHash, challengeHash)) continue;
      if (!entry.admitted || !sameText(entry.credentialHash, credentialHash)) return { ok: false, error: "no-challenge" };
      if ("app" in entry.admitted) return { ok: true, app: entry.admitted.app };
      return { ok: true, phone: entry.admitted.phone, token: entry.admitted.token };
    }
    return null;
  }

  /** Forgets every admission. A repeat then answers no-challenge. */
  dropReplays(): void {
    for (const entry of this.replays.values()) entry.admitted = null;
    this.handOffs.clear();
  }

  /** Forgets the admission for one phone. */
  dropPhone(id: string): void {
    for (const [key, entry] of this.handOffs) if (entry.admitted?.phone.id === id) this.handOffs.delete(key);
    for (const entry of this.replays.values()) if (entry.admitted && "phone" in entry.admitted && entry.admitted.phone.id === id) entry.admitted = null;
  }

  private forget(key: string): void {
    this.challenges.delete(key);
    this.apps.delete(key);
  }

  private hold(key: string, expiresAt: number): void {
    const now = this.options.clock.now();
    for (const [spentKey, spentAt] of this.spent) if (spentAt <= now) this.spent.delete(spentKey);
    if (this.spent.size >= MAX_CHALLENGES) this.spent.delete(this.spent.keys().next().value!);
    this.spent.set(key, expiresAt);
  }
}
