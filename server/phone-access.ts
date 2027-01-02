// Phone access from anywhere, inside the harness (docs/phone-relay-design.md
// sections 7 to 9): relay lifecycle, the gate in front of every relay request,
// pairing by code or Google sign-in, and the PC-only management routes. Relay requests are known by
// socket identity; no header can make a request look like one.
import { readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { z } from "zod";

import { googleDiscoveryKeySource, type GoogleKeySource } from "../shared/google-id-token.ts";
import { relayHost } from "../shared/relay-host.mjs";
import { VISITOR_DOOR } from "../shared/visitors.ts";
import { PHONE_RELAY_OFF, ROOM_CODE_RE, SETUP_PREFIX, labelFromHost, parseSetupCode, type GuestLinkName, type PhoneRelayStatus, type SetupCodeProblem, type TeamSnag } from "../shared/relay-protocol.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { HarnessHandler } from "./early-listen.ts";
import { linkedFileGrant } from "./linked-files.ts";
import { refuseLiveSync } from "./live-sync/auth.ts";
import {
  PHONE_CLEAR_COOKIE,
  RateLimiter,
  enrollError,
  ownerRoute,
  phoneCookieToken,
  phoneSetCookie,
  rateKey,
  relayProblem,
  relayVerdict,
  safeRelayError,
  shellNavigation,
  type EnrollError,
  type RelayProblem,
} from "./phone-auth.ts";
import { PhoneDevices, TAILNET_PREFIX, type PairError, type PairingReceipt, type PublicPhone } from "./phone-devices.ts";
import { APP_KEY_RE, APP_NONCE_RE, APP_PROOF_RE, GPAIR_CLEAR_COOKIE, PhoneGoogle, gpairCookie, type AppReturn, type AppSignIn, type GoogleSignInError } from "./phone-google.ts";
import { realClock, type Clock } from "./phone-relay/clock.ts";
import type { GoogleEnrollOptions, GoogleJoinResult } from "./phone-relay/google-enroll.ts";
import type { PhoneRelay, PhoneRelayConfig, PhoneRelayEnrollOptions, PhoneRelayOptions } from "./phone-relay/index.ts";
import { frontDoorHost, relayMode } from "./phone-relay/mode.ts";
import { createSyncRelay } from "./phone-relay/live-sync.ts";
import { relayDir } from "./phone-relay/store.ts";
import { isRelayRequest, keepRelayPlace } from "./phone-relay/via.ts";
import { parseJson } from "./schema.ts";
import { visitorCard } from "./visitor-card.ts";
import { removePhonePushSubscriptions } from "./web-push.ts";

const MINUTE_MS = 60_000;
/** A held short code with less than a day left is swapped for a fresh one. */
const OPEN_CODE_REFRESH_MS = 24 * 60 * MINUTE_MS;
const OPEN_CODE_FILE = "open-code.json";
const openCodeSchema = z.object({ code: z.string().regex(ROOM_CODE_RE), exp: z.number(), host: z.string() });
const MAX_BODY_BYTES = 4096;
/** Somebody outside the team writes into what this page shows, so nothing on it runs or loads but its own files. */
const GUEST_PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'";
/** Room for a Google ID token, which runs to a few KB. */
const GOOGLE_BODY_BYTES = 16 * 1024;
/** States in which this PC holds a ticket for its relay host. */
const ENROLLED = new Set<PhoneRelayStatus["state"]>(["connected", "certifying", "reconnecting", "cert-error"]);
const PAIR_STATUS = {
  "no-pairing": 409,
  "wrong-credential": 401,
  "too-many-attempts": 401,
  "save-failed": 500,
} satisfies Record<PairError, number>;
const GOOGLE_STATUS = {
  unavailable: 409,
  "no-challenge": 401,
  "wrong-account": 403,
  malformed: 401,
  "unsupported-alg": 401,
  "bad-signature": 401,
  "unknown-kid": 401,
  "bad-issuer": 401,
  "bad-audience": 401,
  expired: 401,
  "not-yet-valid": 401,
  "nonce-mismatch": 401,
  "key-source": 503,
} satisfies Record<GoogleSignInError, number>;
const DEVICE_ROUTE = /^\/api\/phone\/devices\/([\w-]{1,64})$/;
const MANAGEMENT_ROUTES = new Set(["/api/phone-relay", "/api/phone-relay/status", "/api/phone-relay/enroll", "/api/phone-relay/setup", "/api/phone-relay/google-enroll", "/api/phone-relay/code", "/api/phone/pairing", "/api/phone/devices"]);

const cancelPairingSchema = z.object({ id: z.string().max(200) });
const openPairingSchema = z.object({ bot: z.string().min(1).max(200) });
const pairBodySchema = z.object({
  credential: z.string(),
  name: z.string().max(200).optional(),
  requestId: z.string().max(200).optional(),
});
const googleBodySchema = z.object({ credential: z.string().max(8192), name: z.string().max(200).optional() });
const appClaimBodySchema = z.object({ code: z.string().regex(APP_KEY_RE), nonce: z.string().regex(APP_NONCE_RE), proof: z.string().regex(APP_PROOF_RE), name: z.string().max(200).optional() });
const toggleBodySchema = z.object({ enabled: z.boolean() });
const enrollBodySchema = z.object({ invite: z.string().trim().min(1).max(4096) });
const setupBodySchema = z.object({ code: z.string().trim().min(1).max(4096) });
const SETUP_ERROR = {
  malformed: "that is not a setup code",
  "bad-base": "the setup code names an invalid relay address",
  "bad-invite": "the setup code holds an invalid invite",
} satisfies Record<SetupCodeProblem, string>;

export interface PhoneAccessOptions {
  dataDir: string;
  env: NodeJS.ProcessEnv;
  staticDir: string | null;
  config(): PhoneRelayConfig | undefined;
  saveEnabled(enabled: boolean): void;
  /** Saves `phoneRelay.base` with `enabled: true` and reloads the config. Without it, setup codes are refused. */
  saveSetup?(base: string): void;
  /** The relay status changed. */
  onChange?(): void;
  clock?: Clock;
  start?(options: PhoneRelayOptions): PhoneRelay;
  enroll?(options: PhoneRelayEnrollOptions): Promise<void>;
  googleEnroll?(options: GoogleEnrollOptions): Promise<GoogleJoinResult>;
  /** The relay this build joins with Google when none is saved. */
  teamBase?: string | null;
  setupCode?: string;
  onSyncHost?(host: string | null): void;
  loadClient?(): Promise<RelayClient>;
  /** Phone sign-in with Google. Without it, or without a Web client id, the Google button stays hidden. */
  google?: PhoneGoogleAccount;
  /** The team room door. Without it, every /room path is 404. */
  room?(req: IncomingMessage, res: ServerResponse, relay: { host: string; peer: string | null }): Promise<void>;
  /** Live chat sync from another PC of the owner; it answers every request itself. */
  liveSync?(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Another PC of this Google account uploaded a change. */
  onPoked?(): void;
  /** The short guest links open on this PC. */
  links?(): GuestLinkName[];
  /** A phone of the Tailscale link was removed. */
  onTailnetRemoved?(): void;
  /** A phone was signed out or removed. */
  onCut?(): void;
}

/** This PC's Google sign-in, as phone sign-in needs it. */
export interface PhoneGoogleAccount {
  webClientId: string | null;
  /** The signed-in sub, null when signed out, undefined until the desktop says which. */
  sub(): string | null | undefined;
  /** The newest Desktop ID token, for the relay's account directory. */
  idToken(): string | null;
  freshIdToken(): Promise<string | null>;
  /** The PC name phones see in the directory. */
  name(): string;
  /** Wink profile name sent with the relay auth. */
  person?(): string;
  keys?: GoogleKeySource;
}

interface RelayClient {
  start(options: PhoneRelayOptions): PhoneRelay;
  enroll(options: PhoneRelayEnrollOptions): Promise<void>;
  googleEnroll(options: GoogleEnrollOptions): Promise<GoogleJoinResult>;
  peer(req: IncomingMessage): string | null;
}

/** Loaded only once the relay is on, so a PC without it never loads the client. */
export async function loadRelayClient(): Promise<RelayClient> {
  const [client, ingress] = await Promise.all([import("./phone-relay/index.ts"), import("./phone-relay/ingress.ts")]);
  return { start: client.startPhoneRelay, enroll: client.enrollPhoneRelay, googleEnroll: client.enrollPhoneRelayWithGoogle, peer: ingress.relayPeerForRequest };
}

export type RelayGate = { handled: true } | { handled: false; phone: PublicPhone | null };
const HANDLED: RelayGate = { handled: true };

/** GET /api/phone-relay/status: the section 7 status plus what Settings needs. Never keys, tickets or invites. */
export interface PhoneAccessStatus extends PhoneRelayStatus {
  /** False when ORBIT_RELAY=0: Settings shows nothing, not even the setup card. */
  available: boolean;
  configured: boolean;
  /** The configured relay base domain. */
  base: string | null;
  enabled: boolean;
  problem: RelayProblem | null;
  /** No relay saved, but this PC can join the team relay with its Google sign-in. */
  joinable: boolean;
}

function driveFull(cause: unknown) {
  return cause instanceof Error && "code" in cause && cause.code === "ENOSPC";
}

type Reply =
  | { error: string }
  | { ok: true; phone?: Pick<PublicPhone, "id" | "name">; app?: AppReturn; token?: string; bot?: string }
  | PhoneAccessStatus
  | { phones: PublicPhone[]; paired: PairingReceipt | null }
  | { id: string; url: string; code: string; expiresAt: number; remainingMs: number }
  | { code: string | null };

function send(res: ServerResponse, status: number, body: Reply, headers: Record<string, string | string[]> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

/** The request body parsed by `schema`, or null when it is too large, not JSON or the wrong shape. */
function readBody<T>(req: IncomingMessage, schema: z.ZodType<T>, maxBytes = MAX_BODY_BYTES): Promise<T | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: T | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) return finish(null);
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = schema.safeParse(parseJson(Buffer.concat(chunks).toString("utf8")));
        finish(parsed.success ? parsed.data : null);
      } catch {
        finish(null);
      }
    });
    req.on("error", () => finish(null));
  });
}

export class PhoneAccess {
  readonly syncRelay: ReturnType<typeof createSyncRelay>;
  private readonly options: PhoneAccessOptions;
  private readonly clock: Clock;
  private handler: HarnessHandler | null = null;
  private relay: PhoneRelay | null = null;
  private queue: Promise<void> = Promise.resolve();
  private registry: PhoneDevices | null = null;
  private client: RelayClient | null = null;
  /** Why the relay client last failed to load or start. */
  private failure: string | null = null;
  private readonly sockets = new Map<string, Set<Duplex | ServerResponse>>();
  private readonly peerLimit: RateLimiter;
  private readonly pcLimit: RateLimiter;
  private readonly startLimit: RateLimiter;
  private readonly claimLimit: RateLimiter;
  private readonly google: PhoneGoogle | null;
  /** The Google sub last seen, so a new ID token does not drop a lost sign-in. */
  private seenGoogleSub: string | null | undefined;
  private openCodeMint: Promise<string | null> | null = null;

  constructor(options: PhoneAccessOptions) {
    this.options = options;
    this.syncRelay = createSyncRelay(options, () => this.relayClient());
    this.clock = options.clock ?? realClock;
    const now = () => this.clock.now();
    this.peerLimit = new RateLimiter(10, MINUTE_MS, now);
    this.pcLimit = new RateLimiter(30, MINUTE_MS, now);
    this.startLimit = new RateLimiter(10, MINUTE_MS, now);
    this.claimLimit = new RateLimiter(60, MINUTE_MS, now);
    const google = options.google;
    this.google = google?.webClientId
      ? new PhoneGoogle({
          clock: this.clock,
          webClientId: google.webClientId,
          owner: () => {
            const sub = google.sub();
            return sub ? { sub } : null;
          },
          keys: google.keys ?? googleDiscoveryKeySource(),
        })
      : null;
    this.seenGoogleSub = options.google?.sub();
  }

  /** Created on first use, so a PC no phone uses never reads or writes phone files. */
  private get phones(): PhoneDevices {
    this.registry ??= new PhoneDevices(this.options.dataDir, this.clock);
    return this.registry;
  }

  private async relayClient() {
    if (this.client) return this.client;
    const client = await (this.options.loadClient ?? loadRelayClient)();
    this.client = {
      ...client,
      start: this.options.start ?? client.start,
      enroll: this.options.enroll ?? client.enroll,
      googleEnroll: this.options.googleEnroll ?? client.googleEnroll,
    };
    return this.client;
  }

  /** Starts the relay, once the real request handler exists. */
  start(handler: HarnessHandler): Promise<void> {
    this.handler = handler;
    return this.restart();
  }

  stop(): Promise<void> {
    this.handler = null;
    this.options.onChange?.();
    return this.restart();
  }

  /** Stops the running relay before starting one for the current config. */
  restart(): Promise<void> {
    const next = this.queue.then(() => this.swap());
    this.queue = next.catch(() => {});
    return next;
  }

  private async swap(): Promise<void> {
    const old = this.relay;
    this.relay = null;
    this.failure = null;
    this.options.onChange?.();
    const config = this.options.config() ?? {};
    const handler = this.handler;
    const off = relayMode(config, this.options.env).kind === "off";
    if (old) {
      if (off) await old.announceLinks?.([]);
      await old.stop();
    }
    await this.syncRelay.running(!!handler && off);
    if (!handler || off) return;
    try {
      const client = await this.relayClient();
      const relayOptions: PhoneRelayOptions = {
        dataDir: this.options.dataDir,
        config,
        handler,
        onStatus: () => {
          if (this.relay === relay) this.options.onChange?.();
        },
        frontDoor: this.options.teamBase,
        onPoked: this.options.onPoked,
        links: this.options.links,
      };
      const google = this.options.google;
      if (this.google && google) {
        relayOptions.account = {
          sub: () => google.sub(),
          idToken: () => google.idToken(),
          freshIdToken: () => google.freshIdToken(),
          name: () => google.name(),
          person: () => google.person?.() ?? "",
        };
      }
      const relay: PhoneRelay = client.start(relayOptions);
      this.relay = relay;
    } catch (cause) {
      this.failure = driveFull(cause) ? "disk_full" : cause instanceof Error ? cause.message : String(cause);
      console.error(`[phone-relay] start failed: ${this.failure}`);
    }
    this.options.onChange?.();
  }

  relayEnabled(): boolean {
    return relayMode(this.options.config() ?? {}, this.options.env).kind !== "off";
  }

  status(): PhoneRelayStatus {
    return this.relay?.status() ?? { ...PHONE_RELAY_OFF, lastError: this.failure };
  }

  /** This PC's Google sign-in changed or brought a new ID token. */
  googleChanged(): void {
    const sub = this.options.google?.sub();
    if (sub !== this.seenGoogleSub) {
      this.seenGoogleSub = sub;
      this.google?.dropReplays();
    }
    if (this.google) this.relay?.syncAccount?.();
  }

  sendSnag(snag: TeamSnag): Promise<boolean> {
    return this.relay?.sendSnag?.(snag) ?? Promise.resolve(false);
  }

  mintRoomCode(long = false): Promise<{ code: string; exp: number } | null> {
    return this.relay?.mintRoomCode?.(long) ?? Promise.resolve(null);
  }

  /** This PC's label while the relay takes short guest links. */
  linkLabel(): string | null {
    const host = this.presenceHost();
    return host && this.relay?.takesLinks?.() ? host.slice(0, host.indexOf(".")) : null;
  }

  announceLinks(): Promise<GuestLinkName[] | null> {
    return this.relay?.announceLinks?.() ?? Promise.resolve(null);
  }

  linkLeads(link: GuestLinkName): boolean {
    return this.relay?.linkLeads?.(link) ?? true;
  }

  sendActive(): void {
    this.relay?.sendActive?.();
  }

  poke(): void {
    this.relay?.poke?.();
  }

  private get openCodeFile(): string {
    return join(relayDir(this.options.dataDir), OPEN_CODE_FILE);
  }

  /** The short code saved for `host`, while it lives. */
  private heldOpenCode(host: string): { code: string; exp: number } | null {
    try {
      const held = openCodeSchema.safeParse(parseJson(readFileSync(this.openCodeFile, "utf8")));
      return held.success && held.data.host === host && held.data.exp > this.clock.now() ? held.data : null;
    } catch {
      return null;
    }
  }

  /** This PC's short code for the sign-in page, minted like a room code; null while phone access is off or not connected. */
  openCode(): Promise<string | null> {
    const host = this.status().state === "connected" ? this.status().host : null;
    if (!host || !this.describe().enabled) return Promise.resolve(null);
    const held = this.heldOpenCode(host);
    if (held && held.exp > this.clock.now() + OPEN_CODE_REFRESH_MS) return Promise.resolve(held.code);
    this.openCodeMint ??= this.mintRoomCode().then((minted) => {
      // Turned off or moved during the mint: that code never goes out.
      if (!minted || !ROOM_CODE_RE.test(minted.code) || minted.exp <= this.clock.now() || !this.describe().enabled || this.status().host !== host) return held?.code ?? null;
      writeFileAtomic(this.openCodeFile, JSON.stringify({ code: minted.code, exp: minted.exp, host }));
      return minted.code;
    }).catch(() => held?.code ?? null).finally(() => {
      this.openCodeMint = null;
    });
    return this.openCodeMint;
  }

  private dropOpenCode(): void {
    rmSync(this.openCodeFile, { force: true });
  }

  /** The name phones see changed, so the relay authenticates again. */
  nameChanged(): void {
    this.relay?.reauth?.();
  }

  /** This PC's relay host while it holds a ticket, for the device picker. */
  presenceHost(): string | null {
    const status = this.status();
    return status.host && ENROLLED.has(status.state) ? status.host : null;
  }

  keepAwake(): boolean {
    return this.handler !== null && relayMode(this.options.config() ?? {}, this.options.env).kind === "on" && this.presenceHost() !== null;
  }

  /** A phone still signed in, over the relay or (`tailnet`) the Tailscale link. */
  paired(id: string, tailnet?: boolean): boolean {
    return this.phones.paired(id, tailnet);
  }

  /** The base a relay phone's device picker is limited to. */
  base(): string | null {
    const mode = relayMode(this.options.config() ?? {}, this.options.env);
    return mode.kind === "on" ? mode.base : null;
  }

  private describe(): PhoneAccessStatus {
    const config = this.options.config() ?? {};
    const available = this.options.env.ORBIT_RELAY !== "0";
    const base = relayHost(config.base);
    const configured = Boolean(base) && available;
    const status = this.status();
    let error = status.lastError;
    if (error && status.host && base) {
      const name = this.options.google?.name() || "Wink";
      const door = frontDoorHost(status.host, base, this.options.teamBase);
      error = error.replaceAll(status.host, () => name);
      if (door) error = error.replaceAll(door, () => name);
    }
    return {
      available,
      configured,
      base: configured ? base : null,
      enabled: configured && config.enabled === true,
      ...status,
      lastError: safeRelayError(error),
      problem: relayProblem(status.state, status.lastError),
      joinable: available && !configured && Boolean(this.options.saveSetup && this.google && this.options.teamBase),
    };
  }

  /** Runs before any route for a relay request. `phone` is null only for public files and linked page grants. */
  async gate(req: IncomingMessage, res: ServerResponse): Promise<RelayGate> {
    const own = this.relay?.status().host ?? null;
    if (!own) {
      send(res, 503, { error: "phone access is off" });
      return HANDLED;
    }
    const host = this.servedHost(req, own);
    const verdict = relayVerdict(req, host);
    // A browser signing in for the Wink app goes on to Google even when it has its own session.
    // Bare /pair may carry #k=<token> in the fragment, which never reaches the server; pair.html handles signed-in visits.
    if ((verdict.kind === "pair-page" || verdict.kind === "google-start") && !this.forApp(req) && this.session(req, res)) {
      if (verdict.kind === "pair-page" && !req.url?.includes("?")) {
        this.openPage(res, "pair.html", {}, (page) => page.replace("<body>", '<body data-signed-in="1">'));
        return HANDLED;
      }
      res.writeHead(302, { location: "/", "cache-control": "no-store" });
      res.end();
      return HANDLED;
    }
    switch (verdict.kind) {
      case "deny":
        send(res, verdict.status, { error: verdict.error });
        return HANDLED;
      case "health":
        send(res, 200, { ok: true });
        return HANDLED;
      case "pair-page":
        this.openPage(res, "pair.html");
        return HANDLED;
      case "guest-page":
        this.openPage(res, "guest.html", { "content-security-policy": `${GUEST_PAGE_POLICY}; frame-src https://${host}${VISITOR_DOOR}page/`, "x-robots-tag": "noindex" }, (page) => visitorCard(page, req.headers));
        return HANDLED;
      case "pair":
        await this.pair(req, res);
        return HANDLED;
      case "google-start":
        this.googleStart(req, res, host);
        return HANDLED;
      case "google":
        await this.googleSignIn(req, res, host);
        return HANDLED;
      case "app-claim":
        await this.appClaim(req, res, host);
        return HANDLED;
      case "open-code":
        this.checkOpenCode(req, res, host, own);
        return HANDLED;
      case "sign-out":
        this.signOut(req, res);
        return HANDLED;
      case "room":
        if (this.options.room) await this.options.room(req, res, { host, peer: this.client?.peer(req) ?? null });
        else send(res, 404, { error: "not found" });
        return HANDLED;
      case "live-sync":
        if (this.options.liveSync) await this.options.liveSync(req, res);
        else refuseLiveSync(res);
        return HANDLED;
      case "owner": {
        const phone = this.session(req, res);
        if (phone && this.owner(phone.id)) return { handled: false, phone };
        send(res, 404, { error: "not found" });
        return HANDLED;
      }
    }
    const phone = this.session(req, res);
    if (phone) return { handled: false, phone };
    const path = new URL(req.url ?? "/", "https://relay.invalid").pathname;
    if (linkedFileGrant(req.method, path, (holder) => this.phones.paired(holder, false))) return { handled: false, phone: null };
    if (path.startsWith("/api/")) {
      send(res, 401, { error: "unauthorized", code: "SIGNED_OUT" });
      return HANDLED;
    }
    if (shellNavigation(req.method ?? "GET", path)) {
      res.writeHead(302, { location: "/pair", "cache-control": "no-store" });
      res.end();
      return HANDLED;
    }
    return { handled: false, phone: null };
  }

  /** A sign-in the Wink app will claim: `?app=` on the way out, or its challenge on the way back from Google. */
  private forApp(req: IncomingMessage): boolean {
    return appSignIn(req) !== null || Boolean(this.google?.appChallenge(gpairCookie(req.headers.cookie)));
  }

  /** 204 when `?c=` is this PC's live short code, else 404. Readable only by the sign-in page on this host's base. */
  private checkOpenCode(req: IncomingMessage, res: ServerResponse, host: string, own: string): void {
    const cors = { "access-control-allow-origin": `https://${host.slice(host.indexOf(".") + 1)}`, vary: "Origin" };
    if (!this.startLimit.take(rateKey(this.client?.peer(req) ?? null))) return send(res, 429, { error: "rate-limited" }, cors);
    const code = new URL(req.url ?? "/", "https://relay.invalid").searchParams.get("c")?.trim().toUpperCase();
    const held = this.describe().enabled ? this.heldOpenCode(own) : null;
    if (!code || code !== held?.code) return send(res, 404, { error: "not found" }, cors);
    res.writeHead(204, { "cache-control": "no-store", ...cors });
    res.end();
  }

  private session(req: IncomingMessage, res: ServerResponse): PublicPhone | null {
    const token = phoneCookieToken(req.headers.cookie);
    const auth = token ? this.phones.authenticate(token) : null;
    if (!token || !auth) return null;
    this.track(auth.phone.id, req.socket);
    keepRelayPlace(res);
    if (auth.refreshCookie) res.setHeader("set-cookie", phoneSetCookie(token));
    return auth.phone;
  }

  /** A browser's own Sign Out: it stays signed in until the file drops it, then loses this site's cookie, storage and cache. */
  private signOut(req: IncomingMessage, res: ServerResponse): void {
    let id: string | null;
    try {
      id = this.phones.signOut(phoneCookieToken(req.headers.cookie));
    } catch {
      return send(res, 500, { error: "save-failed" });
    }
    if (!id) return send(res, 401, { error: "unauthorized", code: "SIGNED_OUT" });
    try {
      this.cut(id, req.socket);
    } catch {
      // The file already dropped this browser, so it still gets its clearing reply.
    }
    // "cookies" would clear every PC host under the shared base, not just this one.
    send(res, 200, { ok: true }, { "set-cookie": PHONE_CLEAR_COOKIE, "clear-site-data": '"cache", "storage"', connection: "close" });
  }

  private revoke(id: string, answering?: Duplex): boolean {
    const tailnet = this.phones.paired(id, true);
    try {
      return this.phones.revoke(id);
    } finally {
      // A revoke whose write failed still refuses the phone, so cut it either way.
      if (tailnet) this.options.onTailnetRemoved?.();
      this.cut(id, answering, tailnet);
    }
  }

  /** The phone, browser or PC window whose Tailscale sign-in is `token`. */
  tailnetPhone(token: string): PublicPhone | null {
    return this.phones.authenticate(token, TAILNET_PREFIX)?.phone ?? null;
  }

  /** Lists a phone of the Tailscale link under `token`; false when that could not be saved, unless `unsaved` lets it in all the same. */
  admitTailnet(name: string, token: string, unsaved?: boolean): boolean {
    return this.phones.admit(name, "tailnet", undefined, token, unsaved).ok;
  }

  signOutTailnet(): void {
    for (const phone of this.phones.list()) if (phone.tailnet) this.revoke(phone.id);
  }

  /** Checked against this PC's account now, so a later sign-out or account change ends it. */
  owner(id: string): boolean {
    return this.phones.owner(id, this.options.google?.sub());
  }

  /** Ends a phone everywhere it is open. `answering` is the socket still owed a reply. */
  private cut(id: string, answering?: Duplex, tailnet = false): void {
    this.google?.dropPhone(id);
    this.options.onCut?.();
    for (const socket of this.sockets.get(id) ?? []) if (socket !== answering) socket.destroy();
    this.sockets.delete(id);
    try {
      removePhonePushSubscriptions(this.options.dataDir, id, tailnet);
    } catch (error) {
      if (!tailnet) throw error;
      console.error("Could not save the notification addresses:", error);
    }
  }

  /** Remembers what a phone has open, so revoking it can cut that. Tailscale Serve may share a socket between phones, so there it is the response. */
  track(id: string, socket: Duplex | ServerResponse): void {
    let open = this.sockets.get(id);
    if (!open) {
      open = new Set();
      this.sockets.set(id, open);
    }
    if (open.has(socket)) return;
    const set = open;
    set.add(socket);
    socket.once("close", () => {
      set.delete(socket);
      if (!set.size && this.sockets.get(id) === set) this.sockets.delete(id);
    });
  }

  /** A page anyone may open, whoever they are. */
  private openPage(res: ServerResponse, name: "pair.html" | "guest.html", headers: Record<string, string> = {}, words = (page: string) => page): void {
    let page: string;
    try {
      if (!this.options.staticDir) throw new Error("no UI");
      page = words(readFileSync(join(this.options.staticDir, name), "utf8"));
    } catch {
      return send(res, 404, { error: "not found" });
    }
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      ...headers,
    });
    res.end(page);
  }

  private async pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The peer comes from the relay's authenticated go frame; it limits, never authorizes.
    if (!this.peerLimit.take(rateKey(this.client?.peer(req) ?? null)) || !this.pcLimit.take("pc")) {
      return send(res, 429, { error: "rate-limited" });
    }
    const body = await readBody(req, pairBodySchema);
    if (!body) return send(res, 400, { error: "bad-request" });
    const result = this.phones.redeem(body.credential, body.name, body.requestId, this.session(req, res));
    if (!result.ok) return send(res, PAIR_STATUS[result.error], { error: result.error });
    send(res, 200, { ok: true, phone: { id: result.phone.id, name: result.phone.name }, bot: result.bot }, result.token ? { "set-cookie": phoneSetCookie(result.token) } : {});
  }

  /** The relay host a request names: this PC's own, or its front-door name. */
  private servedHost(req: IncomingMessage, own: string): string {
    const base = this.base();
    const door = base ? frontDoorHost(own, base, this.options.teamBase) : null;
    return door && req.headers.host?.trim().toLowerCase() === door ? door : own;
  }

  /** This PC's label while it can take a Google sign-in: Web client, signed in, and listed in the relay directory. */
  private googleLabel(host: string): string | null {
    const base = this.base();
    if (!this.google?.configured() || !this.relay?.accountReady?.() || !base) return null;
    const door = this.options.teamBase;
    return labelFromHost(host, base) ?? (door ? labelFromHost(host, door) : null);
  }

  /** GET sends the phone to the sign-in page with a fresh challenge; HEAD only says whether it would. */
  private googleStart(req: IncomingMessage, res: ServerResponse, host: string): void {
    if (this.status().state !== "connected") return send(res, 503, { error: "phone access is unavailable" });
    const label = this.googleLabel(host);
    if (!this.google || !label) return send(res, 409, { error: "google-unavailable" });
    if (req.method === "HEAD") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    if (!this.startLimit.take(rateKey(this.client?.peer(req) ?? null))) return send(res, 429, { error: "rate-limited" });
    const { cookie, location } = this.google.start(label, `https://${host.slice(label.length + 1)}/signin`, appSignIn(req));
    res.writeHead(302, { location, "set-cookie": cookie, "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.end();
  }

  private async googleSignIn(req: IncomingMessage, res: ServerResponse, host: string): Promise<void> {
    if (!this.peerLimit.take(rateKey(this.client?.peer(req) ?? null)) || !this.pcLimit.take("pc")) {
      return send(res, 429, { error: "rate-limited" });
    }
    const body = await readBody(req, googleBodySchema, GOOGLE_BODY_BYTES);
    if (!body) return send(res, 400, { error: "bad-request" });
    // The challenge is already consumed, so a repeat has to be answered before verify.
    const challenge = gpairCookie(req.headers.cookie);
    const again = this.google?.replay(challenge, body.credential) ?? null;
    if (again?.ok === false) return send(res, GOOGLE_STATUS["no-challenge"], { error: "no-challenge" });
    if (again?.app) return send(res, 200, { ok: true, app: again.app }, { "set-cookie": GPAIR_CLEAR_COOKIE });
    if (again?.ok === true) {
      return send(res, 200, { ok: true, phone: { id: again.phone.id, name: again.phone.name } }, { "set-cookie": [phoneSetCookie(again.token), GPAIR_CLEAR_COOKIE] });
    }
    const label = this.googleLabel(host);
    if (!this.google || !label) return send(res, 409, { error: "unavailable" });
    const proof = await this.google.verify(challenge, body.credential, label);
    if (!proof.ok) return send(res, GOOGLE_STATUS[proof.error], { error: proof.error });
    // This browser keeps whatever session it had and takes a code to the app's loopback, which claims this sign-in.
    if (proof.app) {
      const app = this.google.handOff(proof.app);
      if (!app) return send(res, 409, { error: "unavailable" });
      if (challenge) this.google.remember(challenge, body.credential, { app });
      return send(res, 200, { ok: true, app }, { "set-cookie": GPAIR_CLEAR_COOKIE });
    }
    const result = this.phones.admit(body.name, "google", this.options.google?.sub() ?? undefined);
    if (!result.ok) return send(res, PAIR_STATUS[result.error], { error: result.error });
    if (challenge) this.google.remember(challenge, body.credential, { phone: { id: result.phone.id, name: result.phone.name }, token: result.token });
    send(res, 200, { ok: true, phone: { id: result.phone.id, name: result.phone.name } }, { "set-cookie": [phoneSetCookie(result.token), GPAIR_CLEAR_COOKIE] });
  }

  /**
   * HEAD says whether the Wink app can sign a window in here. POST trades the code the browser took to
   * the app, signed with the app's key, for a phone session, once; the token goes back to the app only.
   */
  private async appClaim(req: IncomingMessage, res: ServerResponse, host: string): Promise<void> {
    if (this.status().state !== "connected") return send(res, 503, { error: "phone access is unavailable" });
    if (!this.google || !this.googleLabel(host)) return send(res, 409, { error: "google-unavailable" });
    if (req.method === "HEAD") {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    if (!this.claimLimit.take(rateKey(this.client?.peer(req) ?? null))) return send(res, 429, { error: "rate-limited" });
    const body = await readBody(req, appClaimBodySchema);
    if (!body) return send(res, 400, { error: "bad-request" });
    // Unknown, expired, a nonce used before, or not signed by the key the sign-in was for.
    const held = this.google.claim(body.code, body.nonce, body.proof, host);
    if (!held) return send(res, 404, { error: "no-sign-in" });
    // The app asks again when a reply is lost: it gets the same phone, never a second.
    if (held.admitted) return send(res, 200, { ok: true, phone: held.admitted.phone, token: held.admitted.token });
    const result = this.phones.admit(body.name, "google", this.options.google?.sub() ?? undefined);
    if (!result.ok) return send(res, PAIR_STATUS[result.error], { error: result.error });
    const admitted = { phone: { id: result.phone.id, name: result.phone.name }, token: result.token };
    this.google.settle(body.code, admitted);
    send(res, 200, { ok: true, ...admitted });
  }

  /** Trades `invite` for a ticket. The failure reason, or null once enrolled. */
  /** `base` enrolls at a relay other than the saved one, before anything is saved. */
  private async enroll(invite: string, base?: string): Promise<EnrollError | null> {
    try {
      const client = await this.relayClient();
      const saved = this.options.config() ?? {};
      const config = base ? { ...saved, base, enabled: true } : saved;
      await client.enroll({ dataDir: this.options.dataDir, config, invite });
      return null;
    } catch (cause) {
      const reason = safeRelayError(cause instanceof Error ? cause.message : String(cause)) ?? "enrollment failed";
      console.error(`[phone-relay] enroll failed: ${reason}`);
      return enrollError(reason);
    }
  }

  private async googleEnroll(options: GoogleEnrollOptions): Promise<GoogleJoinResult | "disk_full"> {
    try {
      const client = await this.relayClient();
      return await client.googleEnroll(options);
    } catch (cause) {
      if (driveFull(cause)) return "disk_full";
      return { ok: false, error: "enroll-failed", reason: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  /** Whether this PC stored a ticket from some relay. Reads only; never creates a key. */
  private async holdsTicket(): Promise<boolean> {
    const { readTicket } = await import("./phone-relay/store.ts");
    return readTicket(this.options.dataDir).kind !== "missing";
  }

  /** Management routes: this PC's own token, or for the Devices ones a relay browser signed in with this PC's Google account. False when `path` is not one of them. */
  async handle(req: IncomingMessage, res: ServerResponse, path: string, method: string, bearerOk: boolean, phone: PublicPhone | null = null): Promise<boolean> {
    const device = DEVICE_ROUTE.exec(path);
    if (!MANAGEMENT_ROUTES.has(path) && !device) return false;
    const reply = (status: number, body: Reply) => {
      send(res, status, body);
      return true;
    };
    if (isRelayRequest(req)) {
      if (!phone || !ownerRoute(method, path) || !this.owner(phone.id)) return reply(404, { error: "not found" });
    } else if (!bearerOk) return reply(403, { error: "manage phone access on this PC" });

    if (method === "GET" && path === "/api/phone-relay/status") return reply(200, this.describe());
    if (method === "GET" && path === "/api/phone-relay/code") return reply(200, { code: await this.openCode() });
    if (method === "PUT" && path === "/api/phone-relay") {
      const body = await readBody(req, toggleBodySchema);
      if (!body) return reply(400, { error: "enabled must be a boolean" });
      if (!this.describe().configured) return reply(409, { error: "phone access is not set up on this PC" });
      if (!body.enabled) this.dropOpenCode();
      try {
        this.options.saveEnabled(body.enabled);
      } catch (cause) {
        if (driveFull(cause)) return reply(507, { error: "disk_full" });
        throw cause;
      }
      this.options.onChange?.();
      await this.restart();
      return reply(200, this.describe());
    }
    if (method === "POST" && path === "/api/phone-relay/enroll") {
      const body = await readBody(req, enrollBodySchema);
      if (!body) return reply(400, { error: "enter an invite" });
      const status = this.describe();
      if (!status.enabled) return reply(409, { error: "turn on phone access first" });
      let invite = body.invite;
      if (invite.startsWith(`${SETUP_PREFIX}:`)) {
        const code = parseSetupCode(invite);
        if (!code.ok) return reply(400, { error: SETUP_ERROR[code.reason] });
        if (code.value.base !== status.base) return reply(400, { error: `this setup code is for ${code.value.base}, but this PC uses ${status.base}` });
        invite = code.value.invite;
      }
      const failed = await this.enroll(invite);
      if (failed) return reply(400, { error: failed });
      await this.restart();
      return reply(200, this.describe());
    }
    if (method === "POST" && path === "/api/phone-relay/setup") {
      const body = await readBody(req, setupBodySchema);
      if (!body) return reply(400, { error: "enter a setup code" });
      if (this.options.env.ORBIT_RELAY === "0" || !this.options.saveSetup) return reply(409, { error: "phone access is turned off on this PC" });
      const code = parseSetupCode(body.code);
      if (!code.ok) return reply(400, { error: SETUP_ERROR[code.reason] });
      const current = this.describe().base;
      if (current && current !== code.value.base && (await this.holdsTicket())) {
        // A move: the new relay takes this PC first, so a refused code leaves the working setup alone.
        const refused = await this.enroll(code.value.invite, code.value.base);
        if (refused) return reply(400, { error: refused });
        this.options.saveSetup(code.value.base);
        await this.restart();
        return reply(200, this.describe());
      }
      this.options.saveSetup(code.value.base);
      // A failed enroll keeps the saved base, so Settings asks for a new code.
      const failed = await this.enroll(code.value.invite);
      await this.restart();
      return reply(failed ? 400 : 200, failed ? { error: failed } : this.describe());
    }
    if (method === "POST" && path === "/api/phone-relay/google-enroll") {
      const google = this.options.google;
      const current = this.describe().base;
      const base = current ?? this.options.teamBase ?? null;
      if (this.options.env.ORBIT_RELAY === "0" || !this.options.saveSetup || !this.google || !google || !base) return reply(409, { error: "relay-unavailable" });
      if (current && (await this.holdsTicket())) {
        return reply(409, { error: `this PC already uses the relay at ${current}` });
      }
      const joined = await this.googleEnroll({ dataDir: this.options.dataDir, base, sub: () => google.sub(), idToken: () => google.idToken(), freshIdToken: () => google.freshIdToken() });
      if (joined === "disk_full") return reply(507, { error: joined });
      if (!joined.ok) {
        console.error(`[phone-relay] Google join failed: ${safeRelayError(joined.reason)}`);
        return reply(409, { error: joined.error });
      }
      try {
        this.options.saveSetup(base);
      } catch (cause) {
        if (driveFull(cause)) return reply(507, { error: "disk_full" });
        throw cause;
      }
      await this.restart();
      return reply(200, this.describe());
    }
    if (path === "/api/phone/pairing") {
      if (method === "DELETE") {
        const body = await readBody(req, cancelPairingSchema);
        if (!body) return reply(400, { error: "id must be a string" });
        this.registry?.closePairing(body.id);
        return reply(200, { ok: true });
      }
      if (method !== "POST") return reply(405, { error: "method not allowed" });
      const status = this.status();
      if (status.state !== "connected" || !status.host) return reply(409, { error: "phone access is not connected" });
      const body = await readBody(req, openPairingSchema);
      const window = this.phones.openPairing(body?.bot);
      return reply(200, { id: window.id, url: `https://${status.host}/pair#k=${window.token}`, code: window.code, expiresAt: window.expiresAt, remainingMs: window.expiresAt - this.clock.now() });
    }
    if (method === "GET" && path === "/api/phone/devices") {
      const enabled = this.describe().enabled;
      return reply(200, { phones: this.phones.list(), paired: enabled ? this.phones.pairingReceipt() : null });
    }
    if (method === "DELETE" && device) return this.revoke(device[1]!, req.socket) ? reply(200, { ok: true }) : reply(404, { error: "no such phone" });
    return reply(405, { error: "method not allowed" });
  }
}

/** The Wink app on its way to Google: its public key and loopback port, both or neither. */
function appSignIn(req: IncomingMessage): AppSignIn | null {
  const query = new URL(req.url ?? "/", "https://relay.invalid").searchParams;
  const key = query.get("app") ?? "";
  const port = query.get("port") ?? "";
  return APP_KEY_RE.test(key) && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535 ? { key, port: Number(port) } : null;
}
