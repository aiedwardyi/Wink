// Opt-in phone access over the user's Tailscale tailnet.
//
// The harness is loopback-only by default: a non-loopback Host or Origin is
// rejected and every /api/* call needs the per-boot COMMS_TOKEN. Setting
// ORBIT_REMOTE_HOST to a tailnet hostname (served via Tailscale Serve)
// widens exactly three checks to that one hostname: the Host gate, the
// Origin gate, and /api/* auth, which also accepts a cookie minted by a
// one-time GET /remote?key=<link key> handshake. Each phone, browser or PC
// window gets its own cookie, kept as a hash in phone-devices.json. The link
// key is kept in DATA_DIR/remote-link.json, never logged, and replaced once a
// new phone used it; setting ORBIT_REMOTE_ROTATE_KEY at boot regenerates it
// and signs every one of them out. remote-key.json is 1.0.351's, only read here.
// Unset, a running logged-in Tailscale supplies the hostname and its Serve
// rule instead; ORBIT_REMOTE_AUTO=0 turns that off. Never Funnel.
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { join, resolve } from "node:path";

import { z } from "zod";

import { remoteLink } from "../shared/wink-codes.mjs";
import { retryingBusy, writeFileAtomic } from "./atomic.ts";
import { steadyNow } from "../shared/steady-time.ts";
import type { PhoneAccess } from "./phone-access.ts";
import { TAILNET_PREFIX, mintToken, sameText, sha256, type PublicPhone } from "./phone-devices.ts";
import { parseJson } from "./schema.ts";
import { loginText, signInTailscale, tailnetDevices, tailscaleCommands, tailscaleStatusSchema, winkPeers } from "./tailscale-setup.ts";
import { WINK_COOKIES } from "./wink-cookies.ts";

/** The one key every phone shared up to 1.0.351. Never written, so going back there keeps its phones in. */
const REMOTE_KEY_FILE = "remote-key.json";
const REMOTE_LINK_FILE = "remote-link.json";
const REMOTE_COOKIE = WINK_COOKIES.remote;
const REMOTE_KEY_RE = /^[a-f0-9]{64}$/;
const remoteKeyFileSchema = z.object({
  key: z.string().regex(REMOTE_KEY_RE),
  shared: z.object({ hash: z.string().regex(REMOTE_KEY_RE), until: z.number() }).nullable().optional(),
});

export interface RemoteKeys {
  /** The link's key, good for one new phone. */
  key: string;
  /** The one key every phone held before each got its own, while a browser can still hold it. */
  shared: { hash: string; until: number } | null;
}
// Anything a DNS hostname cannot contain; such a value fails closed to off.
const NOT_A_HOSTNAME = /[\s/:?#@[\]]/;

/** Tailnet hostname remote mode is bound to, or undefined when off. */
export function resolveRemoteHost(env: NodeJS.ProcessEnv): string | undefined {
  return cleanHost(env.ORBIT_REMOTE_HOST);
}

function cleanHost(value: string | undefined): string | undefined {
  const raw = value?.trim().toLowerCase();
  if (!raw || NOT_A_HOSTNAME.test(raw)) return undefined;
  return raw;
}

/** Host-header hostname with any :port stripped; undefined when malformed. */
function stripPort(host: string): string | undefined {
  if (host.startsWith("[")) return undefined;
  const first = host.indexOf(":");
  if (first < 0) return host;
  if (first !== host.lastIndexOf(":") || !/^\d+$/.test(host.slice(first + 1))) return undefined;
  return host.slice(0, first);
}

/** Exact tailnet-hostname match on the Host header, ignoring any :port. */
export function hostMatchesRemote(host: string | undefined, remoteHost: string | undefined): boolean {
  if (!host || !remoteHost) return false;
  return stripPort(host.trim().toLowerCase()) === remoteHost;
}

/** Origin must be exactly https://<tailnet host>: cookies ignore ports, so no http or explicit port. */
export function originAllowedByRemote(origin: string | undefined | null, remoteHost: string | undefined): boolean {
  if (!origin || !remoteHost) return false;
  return origin.trim().toLowerCase() === `https://${remoteHost}`;
}

const newLinkKey = () => randomBytes(32).toString("hex");

function readRemoteKeys(dataDir: string, file: string) {
  try {
    return remoteKeyFileSchema.parse(parseJson(retryingBusy(() => readFileSync(join(dataDir, file), "utf8"))));
  } catch {
    return null;
  }
}

/** A failed save never stops this PC: the keys work from memory, and the next start or save writes them. */
function saveRemoteKeys(dataDir: string, keys: RemoteKeys): RemoteKeys {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileAtomic(join(dataDir, REMOTE_LINK_FILE), `${JSON.stringify(keys)}\n`, { mode: 0o600 });
  } catch (error) {
    console.error("Could not save the phone link:", error);
  }
  return keys;
}

/** The link key, reused across boots until a phone uses it. */
export function loadOrCreateRemoteKeys(dataDir: string, now = steadyNow()): RemoteKeys {
  const saved = readRemoteKeys(dataDir, REMOTE_LINK_FILE);
  const old = readRemoteKeys(dataDir, REMOTE_KEY_FILE);
  const hash = old && sha256(old.key);
  if (saved && (!hash || saved.shared?.hash === hash)) return { key: saved.key, shared: saved.shared ?? null };
  // From now on no reply hands this key out, so by `until` every browser has moved or dropped its cookie itself.
  // A clock before the release is wrong and must not end it sooner.
  const shared = hash ? { hash, until: Math.max(now, SHARED_KEY_RELEASE) + REMOTE_COOKIE_MAX_AGE_S * 1000 } : null;
  return saveRemoteKeys(dataDir, { key: saved?.key ?? newLinkKey(), shared });
}

/** Constant-time handshake-key compare. */
export function remoteKeyMatches(provided: string | undefined | null, expected: string): boolean {
  if (!provided) return false;
  const got = Buffer.from(provided);
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Every value of the remote cookie in a Cookie header: a page on another port of this host can set one of that name, too. */
function remoteCookieValues(cookieHeader = ""): string[] {
  return cookieHeader.split(";").flatMap((part) => {
    const eq = part.indexOf("=");
    return eq >= 0 && part.slice(0, eq).trim() === REMOTE_COOKIE ? [part.slice(eq + 1).trim()] : [];
  });
}

const REMOTE_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;
/** The day the first version that gives each phone its own sign-in came out. */
const SHARED_KEY_RELEASE = Date.UTC(2026, 11, 24);
/** Phones in daily use have moved a week after the update, so from then on Remove ends the shared key too. */
const SHARED_KEY_KEPT_S = 7 * 24 * 60 * 60;

/** Set-Cookie value minting remote access. Max-Age so it outlives the phone browser. */
export function buildRemoteSetCookie(key: string): string {
  return `${REMOTE_COOKIE}=${key}; Path=/; Max-Age=${REMOTE_COOKIE_MAX_AGE_S}; HttpOnly; Secure; SameSite=Lax`;
}

/** Full one-time phone link for this host, or undefined when remote mode is off. */
export function remoteLinkUrl(host: string | undefined, key: string | undefined): string | undefined {
  if (!host || !key) return undefined;
  return `https://${host}/${remoteLink}${key}`;
}

/** True when the request carries the remote cookie with the current key. */
export function remoteCookieAuthorized(cookieHeader: string | undefined, remoteKey: string | undefined): boolean {
  if (remoteKey === undefined) return false;
  return remoteCookieValues(cookieHeader).some((value) => remoteKeyMatches(value, remoteKey));
}

/** Set-Cookie dropping a sign-in this PC no longer knows, so its page leaves once instead of on every reply. */
export function endedRemoteCookie(cookieHeader: string | undefined): string | undefined {
  return remoteCookieValues(cookieHeader).some((value) => value.startsWith(TAILNET_PREFIX)) ? `${REMOTE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` : undefined;
}

/** What the browser says it runs on, in its own language: the names phoneName() in public/pair.html gives. */
function browserName(headers: IncomingHttpHeaders): string {
  const ua = headers["user-agent"] ?? "";
  const ko = /^ko\b/i.test(headers["accept-language"] ?? "");
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return ko ? "Android 휴대폰" : "Android phone";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Linux/.test(ua)) return "Linux PC";
  return ko ? "휴대폰" : "Phone";
}

/** Who a request's remote cookie belongs to; no phone while it still holds the old shared key. */
export interface RemoteSignIn {
  key: string;
  phone: PublicPhone | null;
}

/** Sign-ins over the Tailscale link: one per phone, browser or PC window, let in by a link that works once. */
export class RemoteSignIns {
  private readonly dataDir: string;
  private readonly phones: Pick<PhoneAccess, "tailnetPhone" | "admitTailnet" | "signOutTailnet">;
  private readonly onLink: () => void;
  private readonly now: () => number;
  private keys: RemoteKeys | null = null;
  /** Let in by the current link but not back yet, by name: a lost reply or a chat app's link preview uses up no link and lists no phone. */
  private readonly waiting = new Map<string, string>();
  /** What a phone that came with the shared key was given, by its address and browser: asking again before the first reply arrived gets the same. */
  private readonly moved = new Map<string, string>();

  constructor(dataDir: string, phones: RemoteSignIns["phones"], onLink: () => void, now: () => number = steadyNow) {
    this.dataDir = dataDir;
    this.phones = phones;
    this.onLink = onLink;
    this.now = now;
  }

  use({ keys, rotated }: { keys: RemoteKeys | null; rotated?: boolean }): void {
    this.keys = null;
    this.waiting.clear();
    if (rotated) this.phones.signOutTailnet();
    this.keys = keys;
  }

  get linkKey(): string | undefined {
    return this.keys?.key;
  }

  /** `app`: the app itself asks. A bare page load can be a link preview, which must not use the link up. */
  open(cookieHeader: string | undefined, app = false): RemoteSignIn | null {
    for (const value of remoteCookieValues(cookieHeader)) {
      const signIn = value ? this.signIn(value, app) : null;
      if (signIn) return signIn;
    }
    return null;
  }

  private signIn(value: string, app: boolean): RemoteSignIn | null {
    if (!this.keys) return null;
    const hash = sha256(value);
    const name = app ? this.waiting.get(hash) : undefined;
    if (name !== undefined) {
      this.phones.admitTailnet(name, value, true);
      this.renewLink();
    }
    const phone = this.phones.tailnetPhone(value);
    if (phone) return { key: value, phone };
    const { shared } = this.keys;
    return shared && this.now() < shared.until && sameText(hash, shared.hash) ? { key: value, phone: null } : null;
  }

  /** Set-Cookie for a page load: the same sign-in again, so its Max-Age slides with use, or its own in place of the shared key. */
  pageCookie(signIn: RemoteSignIn, headers: IncomingHttpHeaders): string | undefined {
    if (signIn.phone) return buildRemoteSetCookie(signIn.key);
    // Tailscale Serve puts the phone's own address here; without it two phones could look like one.
    const from = headers["x-forwarded-for"];
    const browser = from && `${from} ${headers["user-agent"]}`;
    const given = browser && this.moved.get(browser);
    if (given && this.phones.tailnetPhone(given)) return buildRemoteSetCookie(given);
    const token = mintToken("tailnet");
    if (!this.phones.admitTailnet(browserName(headers), token)) return undefined;
    if (browser) this.moved.set(browser, token);
    return buildRemoteSetCookie(token);
  }

  /** Set-Cookie for a new phone holding the current link; undefined for any other key. */
  redeem(key: string | null, headers: IncomingHttpHeaders): string | undefined {
    if (!this.keys || !remoteKeyMatches(key, this.keys.key)) return undefined;
    const token = mintToken("tailnet");
    this.waiting.set(sha256(token), browserName(headers));
    return buildRemoteSetCookie(token);
  }

  /** A removed phone may have copied the link, opened it without coming back yet, or hold the shared key in a second browser. */
  phoneRemoved(): void {
    const shared = this.keys?.shared;
    // Ended, not forgotten: the next start would take the key in remote-key.json for a new one.
    if (this.keys && shared && this.now() >= shared.until - (REMOTE_COOKIE_MAX_AGE_S - SHARED_KEY_KEPT_S) * 1000) this.keys = { ...this.keys, shared: { ...shared, until: 0 } };
    this.renewLink();
  }

  /** Whoever opened the old link and is not back yet has to open the new one. */
  private renewLink(): void {
    this.waiting.clear();
    if (!this.keys) return;
    this.keys = { ...this.keys, key: newLinkKey() };
    saveRemoteKeys(this.dataDir, this.keys);
    this.onLink();
  }
}

/** /api/* accepts the boot token or, when remote mode is on, the cookie; /api/internal/* is for agents and refuses the cookie. */
export function apiRequestAuthorized(
  bearerOk: boolean,
  cookieHeader: string | undefined,
  remoteKey: string | undefined,
  path = "",
): boolean {
  return bearerOk || (path !== "/api/remote-link" && !path.startsWith("/api/internal/") && remoteCookieAuthorized(cookieHeader, remoteKey));
}

const FALSY_FLAG = new Set(["", "0", "false", "no", "off"]);

/** Resolves remote mode at boot, rotating the key on request; the log line never carries the key. */
export function initRemoteAccess(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  log: (line: string) => void = console.log,
  host = resolveRemoteHost(env),
): { host: string | undefined; keys: RemoteKeys | null; rotated: boolean } {
  if (host === undefined) return { host, keys: null, rotated: false };
  const path = resolve(dataDir, REMOTE_LINK_FILE);
  const rotated = !FALSY_FLAG.has(env.ORBIT_REMOTE_ROTATE_KEY?.trim().toLowerCase() ?? "");
  if (rotated) for (const file of [resolve(dataDir, REMOTE_KEY_FILE), path]) rmSync(file, { force: true });
  const keys = loadOrCreateRemoteKeys(dataDir);
  log(`Remote mode on: https://${host}/remote?key=<redacted> (key in ${path})`);
  return { host, keys, rotated };
}

/** stdout of a finished command; rejects with its stderr (or stdout) on failure. */
export type ExecText = (file: string, args: string[]) => Promise<string>;

export const execText: ExecText = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const detail = `${stderr}`.trim() || `${stdout}`.trim() || error.message;
      reject(Object.assign(new Error(detail.replace(/\s+/g, " ").slice(0, 300)), { stdout, stderr, code: error.code }));
    });
  });

const serveStatusSchema = z.object({
  TCP: z.record(z.string(), z.unknown()).optional(),
  Web: z.record(z.string(), z.object({
    Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })).optional(),
  })).optional(),
});

function proxiesToPort(proxy: string | undefined, port: number): boolean {
  const match = proxy?.match(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\/?$/);
  return Number(match?.[1]) === port;
}

export interface RemoteSetup {
  state: "checking" | "disabled" | "missing" | "not-running" | "serve-disabled" | "error" | "ready";
  enableUrl?: string;
  backendState?: string;
  haveNodeKey?: boolean;
  account?: string;
  phoneJoined?: boolean;
  https?: boolean;
  pcs?: { name: string; host: string }[];
}

export function remoteLinkSetup(host: string | undefined, setup: RemoteSetup, open: boolean): RemoteSetup {
  return host && (!open || setup.state === "disabled") ? { state: "ready" } : setup;
}

function commandOutput(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return [error.message, "stdout" in error ? error.stdout : "", "stderr" in error ? error.stderr : ""].join("\n");
}

function serveEnableUrl(output: string): string | undefined {
  for (const value of output.match(/https?:\/\/[^\s<>"']+/g) ?? []) {
    if (!value.startsWith("https://login.tailscale.com/")) continue;
    try {
      const url = new URL(value);
      if (url.origin === "https://login.tailscale.com" && !url.username && !url.password) return value;
    } catch {}
  }
  return undefined;
}

/** Tailnet host from a running Tailscale, with 443 served to this port; undefined leaves remote off. */
export async function autoRemoteHost(
  env: NodeJS.ProcessEnv,
  port: number,
  exec: ExecText = execText,
  log: (line: string) => void = console.log,
  platform: NodeJS.Platform = process.platform,
  onSetup: (setup: RemoteSetup) => void = () => {},
  previous?: RemoteSetup,
): Promise<string | undefined> {
  const auto = env.ORBIT_REMOTE_AUTO?.trim().toLowerCase();
  if (auto !== undefined && FALSY_FLAG.has(auto)) {
    onSetup({ state: "disabled" });
    return undefined;
  }
  const manual = Boolean(env.ORBIT_REMOTE_HOST?.trim());
  let command: string | undefined;
  let status: z.infer<typeof tailscaleStatusSchema> | undefined;
  let installed = false;
  for (const candidate of tailscaleCommands(platform)) {
    try {
      status = tailscaleStatusSchema.parse(parseJson(await exec(candidate, ["status", "--json"])));
      command = candidate;
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) installed = true;
      // Not on PATH, daemon down, or unreadable: try the next location.
    }
  }
  if (!command || !status) {
    if (manual) {
      onSetup({ state: "disabled" });
      return undefined;
    }
    log("Remote auto: Tailscale not found, remote off");
    onSetup({ state: installed ? "not-running" : "missing" });
    return undefined;
  }
  const detection = tailnetDevices(status);
  // A configured host still lists this tailnet's PCs; it just never touches Serve.
  if (manual) {
    onSetup({ ...detection, state: "disabled" });
    return undefined;
  }
  const update = (value: RemoteSetup) => onSetup({ ...detection, ...value });
  const host = cleanHost(status.Self?.DNSName?.replace(/\.$/, ""));
  if (status.BackendState !== "Running" || !host) {
    log(`Remote auto: Tailscale not logged in (${status.BackendState}), remote off`);
    update({ state: "not-running" });
    return undefined;
  }
  if (previous?.state === "serve-disabled" && detection.https === false && previous.https === false) {
    update({ state: "serve-disabled", enableUrl: previous.enableUrl });
    return undefined;
  }
  try {
    const serve = serveStatusSchema.parse(parseJson((await exec(command, ["serve", "status", "--json"])).trim() || "{}"));
    const web = serve.Web?.[`${host}:443`];
    if (proxiesToPort(web?.Handlers?.["/"]?.Proxy, port)) {
      update({ state: "ready" });
      return host;
    }
    if (web || serve.TCP?.["443"] !== undefined) {
      log(`Remote auto: ${host}:443 already serves something else, remote off`);
      update({ state: "error" });
      return undefined;
    }
    await exec(command, ["serve", "--bg", "--https=443", `http://127.0.0.1:${port}`]);
    update({ state: "ready" });
    return host;
  } catch (error) {
    const output = commandOutput(error);
    if (/(?:Serve|HTTPS) is not enabled/i.test(output)) {
      const enableUrl = serveEnableUrl(output);
      update({ state: "serve-disabled", ...(enableUrl ? { enableUrl } : {}) });
    } else {
      update({ state: "error" });
    }
    log(`Remote auto: tailscale serve failed, remote off: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

const REMOTE_POLL_MS = 30_000;

export function remoteHostRetry(
  env: NodeJS.ProcessEnv,
  port: number,
  onHost: (host: string) => void,
  exec: ExecText = execText,
  log: (line: string) => void = console.log,
  platform: NodeJS.Platform = process.platform,
  now: () => number = Date.now,
) {
  let setup: RemoteSetup = { state: "checking" };
  let pending: Promise<void> | undefined;
  let nextRetryAt = 0;
  let poll: ReturnType<typeof setInterval> | undefined;
  let logged = "";
  let loginPending: Promise<{ url: string | null }> | undefined;
  let peersPending: Promise<{ name: string; host: string }[]> | undefined;
  let peersAt = 0;
  let peersKey = "";
  let peers: { name: string; host: string }[] = [];
  const logChange = (line: string) => {
    if (line !== logged) log(line);
    logged = line;
  };
  const retry = {
    status: () => setup,
    signIn() {
      if (env.ORBIT_REMOTE_HOST?.trim() || FALSY_FLAG.has(env.ORBIT_REMOTE_AUTO?.trim().toLowerCase() ?? "on")) return Promise.resolve({ url: null });
      loginPending ??= signInTailscale(exec, platform, exec === execText ? loginText : exec).finally(() => { loginPending = undefined; });
      return loginPending;
    },
    async devices() {
      if (setup.backendState !== "Running") return [];
      const key = JSON.stringify([setup.account, setup.pcs]);
      if (key !== peersKey) {
        peersAt = 0;
        peersKey = key;
      }
      if (now() >= peersAt) {
        peersPending ??= winkPeers(setup.pcs ?? []).then((value) => {
          peers = value;
          peersAt = now() + 2_000;
          return value;
        }).finally(() => { peersPending = undefined; });
        await peersPending;
      }
      return peers.filter((pc) => setup.pcs?.some((candidate) => candidate.host === pc.host));
    },
    refresh(open = false): Promise<void> {
      if (pending) return pending;
      if (!open && (setup.state === "disabled" || setup.state === "ready" || now() < nextRetryAt)) return Promise.resolve();
      nextRetryAt = now() + (open ? 6_000 : 5_000);
      pending = autoRemoteHost(env, port, exec, logChange, platform, (value) => { setup = value; }, open ? setup : undefined)
        .then((host) => {
          // Tailscale often starts after Wink at login, and only Phone Link would ask again.
          if (setup.state === "missing" || setup.state === "not-running" || setup.state === "error") poll ??= setInterval(() => void retry.refresh(), REMOTE_POLL_MS).unref();
          else {
            clearInterval(poll);
            poll = undefined;
          }
          if (host) onHost(host);
        })
        .finally(() => { pending = undefined; });
      return pending;
    },
  };
  return retry;
}
