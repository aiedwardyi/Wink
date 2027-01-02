// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { en, ko } from "@/lib/i18n-catalog";
import { applyLocale, type LocaleId } from "@/lib/i18n";
import { endStartFlows } from "@/lib/start-flow";
import { resetRelay } from "./PhoneAccessSettings";
import { startWords } from "./start-words";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { PHONE_RELAY_OFF } from "../../shared/relay-protocol.ts";
import { PhoneAccess } from "../../server/phone-access.ts";
import { requestCredentials } from "../../server/phone-auth.ts";
import { PAIRING_TTL_MS } from "../../server/phone-devices.ts";
import { pairNonce } from "../../server/phone-google.ts";
import { FakeClock } from "../../server/phone-relay/testing/fake-clock.ts";
import { FakeGoogle, WEB_CLIENT } from "../../server/phone-relay/testing/google-issuer.ts";
import { listenLocal } from "../../server/phone-relay/testing/net.ts";
import { isRelayRequest, markRelaySocket } from "../../server/phone-relay/via.ts";

// Wrap QRCodeSVG only to expose the exact encoded string that a phone camera scans,
// while rendering the real QRCodeSVG component unchanged.
vi.mock("qrcode.react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("qrcode.react")>();
  return {
    ...actual,
    QRCodeSVG: (props: ComponentProps<typeof actual.QRCodeSVG>) =>
      createElement(actual.QRCodeSVG, {
        ...props,
        "data-qr-value": Array.isArray(props.value) ? props.value.join("") : props.value,
      } as ComponentProps<typeof actual.QRCodeSVG>),
  };
});

import App from "@/App";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BASE = "wink.test";
const HOST = "abcdefghijklmnop.wink.test";
const ORIGIN = `https://${HOST}`;
const COMMS = "c".repeat(48);
const APP_SHELL = "<!doctype html><title>WINK_APP_SHELL</title>";
const PHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const PC_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CLAUDE: InstanceInfo = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "claude-model", options: [{ id: "claude-model", label: "Claude" }] },
};

interface StoredBot {
  bot: Bot;
  threads: Map<string, Message[]>;
}

interface HttpReply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

class CookieJar {
  private readonly items = new Map<string, string>();

  header(): string {
    return [...this.items.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  ingest(setCookie: string | string[] | undefined): void {
    const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    for (const raw of list) {
      const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const expired = attrs.some((attr) => /^max-age=0$/i.test(attr));
      if (expired || !value) this.items.delete(name);
      else this.items.set(name, value);
    }
  }

  clear(): void {
    this.items.clear();
  }
}

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    queueMicrotask(() => {
      if (this.close.mock.calls.length > 0) return;
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "s:1" });
    });
  }
}

interface PhoneBrowser {
  cookies: CookieJar;
  local: Record<string, string>;
  session: Record<string, string>;
  locale: LocaleId;
}

function makePhone(locale: LocaleId = "en"): PhoneBrowser {
  return {
    cookies: new CookieJar(),
    local: locale === "ko" ? { "omb-locale": "ko" } : {},
    session: {},
    locale,
  };
}

function makeBot(id: string, name: string, opts: { threadId?: string; createdAt?: number; messages?: Message[]; tasks?: Bot["tasks"]; threads?: Record<string, Message[]> } = {}): StoredBot {
  const threadId = opts.threadId ?? `thread-${id}`;
  const messages = opts.messages ?? [];
  const threads = new Map<string, Message[]>([[threadId, messages]]);
  for (const [tid, list] of Object.entries(opts.threads ?? {})) threads.set(tid, list);
  const bot: Bot = {
    id,
    threadId,
    name,
    title: "",
    description: "",
    notifications: false,
    createdAt: opts.createdAt ?? 1_000,
    color: "blue",
    unread: false,
    busy: false,
    activity: "idle",
    modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" },
    messages,
    ...(opts.tasks ? { tasks: opts.tasks } : {}),
  };
  return { bot, threads };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function nodeHttp(port: number, method: string, path: string, headers: Record<string, string>, body?: Buffer): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (body && body.length > 0) req.write(body);
    req.end();
  });
}

interface World {
  clock: FakeClock;
  access: PhoneAccess;
  localPort: number;
  relayPort: number;
  bots: StoredBot[];
  googleIssuer?: FakeGoogle;
  readonly relayInFlight: number;
  readonly taskSwitches: number;
  deleteBot(id: string): void;
  renameBot(id: string, name: string): void;
  setBotThread(botId: string, threadId: string, extraMessages?: Record<string, Message[]>): void;
  close(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
let activeRoot: Root | null = null;
let activeHost: HTMLElement | null = null;

async function unmountApp(): Promise<void> {
  if (activeRoot) {
    const current = activeRoot;
    activeRoot = null;
    await act(async () => current.unmount());
  }
  activeHost?.remove();
  activeHost = null;
  document.body.innerHTML = "";
}

afterEach(async () => {
  await unmountApp();
  for (const close of cleanups.splice(0)) await close();
  endStartFlows();
  resetRelay();
  localStorage.clear();
  sessionStorage.clear();
  applyLocale("en");
  delete (window as { ogb?: unknown }).ogb;
  window.location.href = "http://localhost:5199/";
  window.history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function createWorld(initialBots: StoredBot[], opts: { google?: boolean } = {}): Promise<World> {
  const scratchBase = process.env.ORBIT_SCRATCH || tmpdir();
  const dataDir = mkdtempSync(join(scratchBase, "wink-phone-chat-look-"));
  const clock = new FakeClock();
  const config = { base: BASE, enabled: true };
  const bots = [...initialBots];
  let relayInFlight = 0;
  let taskSwitches = 0;
  const googleIssuer = opts.google ? new FakeGoogle() : undefined;

  const publicBot = (entry: StoredBot): Bot => ({
    ...entry.bot,
    messages: entry.threads.get(entry.bot.threadId) ?? entry.bot.messages,
  });

  const relay = {
    status: () => ({ ...PHONE_RELAY_OFF, state: "connected" as const, host: HOST }),
    ...(googleIssuer ? { accountReady: () => true } : {}),
    stop: async () => {},
  };

  const access = new PhoneAccess({
    dataDir,
    env: {},
    staticDir: join(ROOT, "public"),
    config: () => config,
    saveEnabled: (enabled) => {
      config.enabled = enabled;
    },
    clock,
    ...(googleIssuer
      ? {
          google: {
            webClientId: WEB_CLIENT,
            sub: () => "sub-owner",
            idToken: () => null,
            freshIdToken: async () => null,
            name: () => "Desk PC",
            keys: googleIssuer.keys,
          },
        }
      : {}),
    loadClient: async () => ({
      start: () => relay,
      enroll: async () => {},
      googleEnroll: async () => ({ ok: false, error: "enroll-failed", reason: "" }),
      peer: () => "127.0.0.1",
    }),
  });

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const isRelay = isRelayRequest(req);
    if (isRelay) {
      relayInFlight++;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        relayInFlight--;
      };
      res.once("finish", finish);
      res.once("close", finish);
    }
    let phone = null;
    if (isRelay) {
      const gate = await access.gate(req, res);
      if (gate.handled) return;
      phone = gate.phone;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const credentials = requestCredentials(isRelay, phone !== null, req.headers.authorization === `Bearer ${COMMS}`, undefined);

    if (path.startsWith("/api/") && !(method === "GET" && path === "/api/health") && !credentials.phoneSession && !credentials.bearerOk) {
      return sendJson(res, 401, { error: "unauthorized", code: "SIGNED_OUT" });
    }
    if (await access.handle(req, res, path, method, credentials.bearerOk, phone)) return;

    if (method === "GET" && path === "/api/health") return sendJson(res, 200, { app: "openmausbot", pid: 1 });
    if (method === "GET" && path === "/api/bots") {
      return sendJson(res, 200, { bots: bots.map(publicBot), groups: [], computerControl: {}, cursor: "s:1" });
    }
    const switchMatch = /^\/api\/bots\/([\w-]+)\/tasks\/([\w-]+)$/.exec(path);
    if (method === "POST" && switchMatch) {
      taskSwitches++;
      const entry = bots.find((candidate) => candidate.bot.id === switchMatch[1]);
      const targetThread = switchMatch[2]!;
      const hasTask = entry && (entry.bot.threadId === targetThread || entry.bot.tasks?.some((task) => task.threadId === targetThread) || entry.threads.has(targetThread));
      if (!entry || !hasTask) return sendJson(res, 404, { error: "no such task" });
      entry.bot = { ...entry.bot, threadId: targetThread, messages: entry.threads.get(targetThread) ?? [] };
      return sendJson(res, 200, { bot: publicBot(entry) });
    }
    if (method === "GET" && path === "/api/instances") return sendJson(res, 200, { instances: [CLAUDE] });
    if (method === "GET" && path === "/api/about-you") return sendJson(res, 200, { sources: [], declined: true, startCard: "show" });
    if (method === "GET" && path === "/api/google-account") return sendJson(res, 200, { connected: false });
    if (method === "GET" && path === "/api/config") return sendJson(res, 200, { profile: { name: "Alex" }, features: {} });
    if (method === "GET" && path === "/api/routines") return sendJson(res, 200, { routines: [], runs: [] });
    if (method === "GET" && path === "/api/remote-link") return sendJson(res, 200, { url: null, setup: { state: "missing" } });
    if (method === "GET" && path === "/api/devices") {
      return sendJson(res, 200, { devices: [{ deviceId: "pc-1", name: "Desk PC", host: HOST, current: true, offline: false }] });
    }
    if (path === "/api/analytics") return sendJson(res, 200, { enabled: false, chosen: true });
    if (method === "GET" && !path.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(APP_SHELL);
      return;
    }
    return sendJson(res, 200, { ok: true });
  };

  const localServer: Server = createServer(handler);
  const relayServer: Server = createServer(handler);
  relayServer.on("connection", (socket) => markRelaySocket(socket));
  const [localPort, relayPort] = await Promise.all([listenLocal(localServer), listenLocal(relayServer)]);
  await access.start(handler);

  const close = async () => {
    await access.stop();
    localServer.closeAllConnections();
    relayServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => localServer.close(() => resolve())),
      new Promise<void>((resolve) => relayServer.close(() => resolve())),
    ]);
    rmSync(dataDir, { recursive: true, force: true });
  };
  cleanups.push(close);

  return {
    clock,
    access,
    localPort,
    relayPort,
    bots,
    googleIssuer,
    get relayInFlight() {
      return relayInFlight;
    },
    get taskSwitches() {
      return taskSwitches;
    },
    deleteBot(id: string) {
      const index = bots.findIndex((entry) => entry.bot.id === id);
      if (index >= 0) bots.splice(index, 1);
    },
    renameBot(id: string, name: string) {
      const entry = bots.find((candidate) => candidate.bot.id === id);
      if (!entry) throw new Error(`missing bot ${id}`);
      entry.bot = { ...entry.bot, name };
    },
    setBotThread(botId: string, threadId: string, extraMessages?: Record<string, Message[]>) {
      const entry = bots.find((candidate) => candidate.bot.id === botId);
      if (!entry) throw new Error(`missing bot ${botId}`);
      for (const [tid, list] of Object.entries(extraMessages ?? {})) entry.threads.set(tid, list);
      entry.bot = { ...entry.bot, threadId, messages: entry.threads.get(threadId) ?? [] };
    },
    close,
  };
}

interface BridgeStats {
  inFlight: number;
  snapshots: number;
}

function makeBridgeFetch(world: World, side: "pc" | "phone", phone?: PhoneBrowser, stats?: BridgeStats) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl, ORIGIN);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers: Record<string, string> = {};
    const copyHeaders = (source?: HeadersInit) => {
      if (!source) return;
      new Headers(source).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    };
    if (input instanceof Request) copyHeaders(input.headers);
    copyHeaders(init?.headers);

    let body: Buffer | undefined;
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") body = Buffer.from(init.body, "utf8");
      else if (init.body instanceof Uint8Array) body = Buffer.from(init.body);
      else body = Buffer.from(String(init.body), "utf8");
    } else if (input instanceof Request && method !== "GET" && method !== "HEAD") {
      const bytes = await input.arrayBuffer();
      if (bytes.byteLength > 0) body = Buffer.from(bytes);
    }

    if (side === "pc") {
      headers.authorization = `Bearer ${COMMS}`;
      headers.host = `127.0.0.1:${world.localPort}`;
    } else {
      headers.host = HOST;
      headers.origin = ORIGIN;
      const cookie = phone?.cookies.header();
      if (cookie) headers.cookie = cookie;
    }
    if (body) headers["content-length"] = String(body.length);

    if (stats) stats.inFlight++;
    try {
      const reply = await nodeHttp(side === "pc" ? world.localPort : world.relayPort, method, `${parsed.pathname}${parsed.search}`, headers, body);
      if (side === "phone") phone?.cookies.ingest(reply.headers["set-cookie"]);
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");

      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(reply.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
        else responseHeaders.set(key, value);
      }
      if (stats && method === "GET" && parsed.pathname === "/api/bots" && parsed.searchParams.get("messages") !== "0") {
        stats.snapshots++;
      }
      const emptyBodyStatus = reply.status === 204 || reply.status === 304;
      return new Response(emptyBodyStatus ? null : new Uint8Array(reply.body), { status: reply.status, headers: responseHeaders });
    } finally {
      if (stats) stats.inFlight--;
    }
  });
}

function setupBrowserEnv(opts: { side: "pc" | "phone"; locale: LocaleId; url: string; world: World; phone?: PhoneBrowser; stats?: BridgeStats }) {
  const isPhone = opts.side === "phone";
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const originalError = console.error.bind(console);
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("not wrapped in act(")) return;
    originalError(...args);
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", makeBridgeFetch(opts.world, opts.side, opts.phone, opts.stats));
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(isPhone ? PHONE_UA : PC_UA);
  vi.spyOn(navigator, "language", "get").mockReturnValue(opts.locale === "ko" ? "ko-KR" : "en-US");
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query.includes("reduce") || (isPhone && query.includes("max-width") && !query.includes("aspect-ratio")),
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  }));
  if (isPhone) delete (window as { ogb?: unknown }).ogb;
  else vi.stubGlobal("ogb", { platform: "win32" });
  window.location.href = opts.url;
  applyLocale(opts.locale);
}

function restoreStorage(store: Storage, values: Record<string, string>): void {
  store.clear();
  for (const [key, value] of Object.entries(values)) store.setItem(key, value);
}

function snapshotStorage(store: Storage): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key !== null) {
      const value = store.getItem(key);
      if (value !== null) out[key] = value;
    }
  }
  return out;
}

function chatLogLabel(name: string, locale: LocaleId): string {
  const template = locale === "ko" ? ko["chat.conversationAria"] : en["chat.conversationAria"];
  return template.replace("{name}", name);
}

function profileLabel(name: string, locale: LocaleId): string {
  const template = locale === "ko" ? ko["chat.openProfile"] : en["chat.openProfile"];
  return template.replace("{name}", name);
}

/** Visible name of the chat currently open on screen, from the conversation header and log. */
function visibleOpenChat(host: HTMLElement, locale: LocaleId): string | null {
  const log = host.querySelector<HTMLElement>('[role="log"][aria-label]');
  const label = log?.getAttribute("aria-label") ?? "";
  const prefix = locale === "ko" ? "대화 상대: " : "Conversation with ";
  if (!label.startsWith(prefix)) return null;
  return label.slice(prefix.length);
}

/** Sidebar chat order as a person sees it from top to bottom. */
function visibleSidebarBotNames(host: HTMLElement): string[] {
  return [...host.querySelectorAll<HTMLElement>('[data-sidebar-row][data-sidebar-row-kind="bot"]')].map(
    (row) => row.querySelector<HTMLElement>("[data-rename-title]")?.textContent?.trim() ?? row.textContent?.trim() ?? "",
  );
}

async function mountPc(world: World, locale: LocaleId = "en"): Promise<HTMLElement> {
  await unmountApp();
  endStartFlows();
  resetRelay();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", locale);
  const stats: BridgeStats = { inFlight: 0, snapshots: 0 };
  setupBrowserEnv({ side: "pc", locale, url: "http://localhost:5199/", world, stats });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  activeHost = host;
  activeRoot = root;
  await act(async () => root.render(createElement(App)));
  await vi.waitFor(() => {
    expect(stats.snapshots > 0).toBe(true);
    expect(stats.inFlight).toBe(0);
    expect(visibleOpenChat(host, locale) !== null).toBe(true);
    expect(visibleSidebarBotNames(host).length).toBe(world.bots.length);
  }, { timeout: 10_000 });
  return host;
}

async function selectSidebarChat(host: HTMLElement, name: string, locale: LocaleId): Promise<void> {
  const rows = [...host.querySelectorAll<HTMLElement>('[data-sidebar-row][data-sidebar-row-kind="bot"]')];
  const row = rows.find((candidate) => (candidate.textContent ?? "").includes(name));
  const button = row?.querySelector<HTMLElement>('[role="button"]');
  expect(Boolean(button)).toBe(true);
  await act(async () => button!.click());
  await vi.waitFor(() => {
    expect(visibleOpenChat(host, locale)).toBe(name);
  }, { timeout: 10_000 });
}

interface ShownCode {
  qrUrl: string;
  digits: string;
  pageAddress: string;
}

/** Opens the start page's phone line in the currently open PC chat and reads the QR and 6 digits shown. */
async function openStartPagePhoneCode(host: HTMLElement, locale: LocaleId): Promise<ShownCode> {
  const expectedLine = startWords(locale).lines.phone.line;
  await vi.waitFor(() => {
    const lineButton = host.querySelector<HTMLButtonElement>('[data-start-line="phone"]');
    expect(lineButton?.textContent?.includes(expectedLine) ?? false).toBe(true);
  }, { timeout: 10_000 });
  const lineButton = host.querySelector<HTMLButtonElement>('[data-start-line="phone"]')!;
  await act(async () => lineButton.click());
  return await readVisiblePairingCode(host, "[data-start-step]");
}

async function readVisiblePairingCode(root: ParentNode, scopeSelector: string): Promise<ShownCode> {
  await vi.waitFor(() => {
    const scope = root.querySelector(scopeSelector);
    const qr = scope?.querySelector<SVGElement>("svg[data-qr-value]")?.getAttribute("data-qr-value") ?? "";
    const digits = scope?.querySelector("[data-pairing-code]")?.textContent?.trim() ?? "";
    const pageAddress = scope?.querySelector("[data-pairing-address]")?.textContent?.trim() ?? "";
    expect(qr.length > 0 && /^\d{6}$/.test(digits) && pageAddress.length > 0).toBe(true);
  }, { timeout: 10_000 });
  const scope = root.querySelector(scopeSelector)!;
  return {
    qrUrl: scope.querySelector<SVGElement>("svg[data-qr-value]")!.getAttribute("data-qr-value")!,
    digits: scope.querySelector("[data-pairing-code]")!.textContent!.trim(),
    pageAddress: scope.querySelector("[data-pairing-address]")!.textContent!.trim(),
  };
}

/** Opens Settings -> Devices -> Other ways to connect -> Get Code on the PC and reads the code shown. */
async function openSettingsCode(host: HTMLElement, locale: LocaleId): Promise<ShownCode> {
  const catalog = locale === "ko" ? ko : en;
  const settingsBtn = host.querySelector<HTMLButtonElement>(`[data-sidebar-profile-row] button[aria-label="${catalog["chrome.appSettings"]}"]`);
  expect(Boolean(settingsBtn)).toBe(true);
  await act(async () => settingsBtn!.click());

  const dialog = () => document.querySelector<HTMLElement>('[aria-labelledby="app-settings-title"]');
  await vi.waitFor(() => expect(Boolean(dialog())).toBe(true), { timeout: 10_000 });

  const findDialogButton = (label: string) =>
    [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((btn) => btn.textContent?.trim() === label);

  await vi.waitFor(() => expect(Boolean(findDialogButton(catalog["settings.section.devices"]))).toBe(true), { timeout: 10_000 });
  await act(async () => findDialogButton(catalog["settings.section.devices"])!.click());

  await vi.waitFor(() => expect(Boolean(findDialogButton(catalog["settings.devices.otherWays"]))).toBe(true), { timeout: 10_000 });
  await act(async () => findDialogButton(catalog["settings.devices.otherWays"])!.click());

  await vi.waitFor(() => {
    const btn = findDialogButton(catalog["settings.devices.getCode"]);
    expect(Boolean(btn) && !btn!.disabled).toBe(true);
  }, { timeout: 10_000 });
  await act(async () => findDialogButton(catalog["settings.devices.getCode"])!.click());

  return await readVisiblePairingCode(dialog()!, "[data-phone-pairing]");
}

/** Follows a real relay HTTP GET navigation (including 3xx redirects, preserving URL hash as browsers do). */
async function phoneNavigateHttp(world: World, phone: PhoneBrowser, targetUrl: string): Promise<{ url: URL; status: number; body: string }> {
  let current = new URL(targetUrl, ORIGIN);
  for (let hop = 0; hop < 5; hop++) {
    expect(current.host).toBe(HOST);
    const headers: Record<string, string> = { host: HOST };
    const cookie = phone.cookies.header();
    if (cookie) headers.cookie = cookie;
    const reply = await nodeHttp(world.relayPort, "GET", `${current.pathname}${current.search}`, headers);
    phone.cookies.ingest(reply.headers["set-cookie"]);
    if (reply.status >= 300 && reply.status < 400 && typeof reply.headers.location === "string") {
      const next = new URL(reply.headers.location, current);
      if (!next.hash && current.hash) next.hash = current.hash;
      current = next;
      continue;
    }
    return { url: current, status: reply.status, body: reply.body.toString("utf8") };
  }
  throw new Error(`too many redirects from ${targetUrl}`);
}

/** Runs the phone's pair page served by Wink, then lands at the address that page navigates to. */
async function phoneArriveThroughCode(
  world: World,
  phone: PhoneBrowser,
  action: { kind: "scan"; qrUrl: string } | { kind: "digits"; pageAddress: string; digits: string },
): Promise<string> {
  await unmountApp();
  endStartFlows();
  resetRelay();
  restoreStorage(localStorage, phone.local);
  restoreStorage(sessionStorage, phone.session);

  const entryUrl = action.kind === "scan" ? action.qrUrl : `https://${action.pageAddress}`;
  const pageRes = await phoneNavigateHttp(world, phone, entryUrl);
  expect(pageRes.status).toBe(200);

  // If the server already redirected a signed-in phone straight to the app shell, start the app there.
  if (pageRes.body === APP_SHELL) {
    return `${pageRes.url.pathname}${pageRes.url.search}${pageRes.url.hash}`;
  }

  // Otherwise run the exact pair page Wink served, at the exact URL it landed on.
  const html = pageRes.body;
  const mainStart = html.indexOf("<main>");
  const mainEnd = html.indexOf("</main>");
  const scriptStart = html.indexOf("<script>");
  const scriptEnd = html.indexOf("</script>");
  expect(mainStart >= 0 && mainEnd > mainStart && scriptStart >= 0 && scriptEnd > scriptStart).toBe(true);

  const markup = html.slice(mainStart, mainEnd + "</main>".length);
  const script = html.slice(scriptStart + "<script>".length, scriptEnd);

  setupBrowserEnv({ side: "phone", locale: phone.locale, url: pageRes.url.href, world, phone });
  document.body.innerHTML = markup;
  window.history.replaceState(null, "", `${pageRes.url.pathname}${pageRes.url.search}${pageRes.url.hash}`);

  let navigatedTo: string | null = null;
  vi.spyOn(location, "replace").mockImplementation((dest: string | URL) => {
    navigatedTo = String(dest);
  });
  vi.spyOn(location, "assign").mockImplementation((dest: string | URL) => {
    navigatedTo = String(dest);
  });

  runInThisContext(script);

  if (action.kind === "digits") {
    await vi.waitFor(() => {
      const form = document.getElementById("form");
      const input = document.getElementById("code") as HTMLInputElement | null;
      expect(Boolean(form) && !form!.hidden && Boolean(input)).toBe(true);
    }, { timeout: 10_000 });
    const input = document.getElementById("code") as HTMLInputElement;
    const form = document.getElementById("form") as HTMLFormElement;
    input.value = action.digits;
    input.dispatchEvent(new Event("input"));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
  }

  await vi.waitFor(() => {
    const statusEl = document.getElementById("status");
    const failed = statusEl?.classList.contains("error") ?? false;
    if (failed) throw new Error(`pair page reported error: ${statusEl?.textContent ?? ""}`);
    expect(navigatedTo !== null).toBe(true);
  }, { timeout: 10_000 });

  // Preserve any browser storage the pair page wrote before leaving.
  phone.local = snapshotStorage(localStorage);
  phone.session = snapshotStorage(sessionStorage);
  document.body.innerHTML = "";

  // Follow the destination through Wink's real relay gate to confirm the phone is admitted to the app.
  const landed = await phoneNavigateHttp(world, phone, navigatedTo!);
  expect(landed.status).toBe(200);
  expect(landed.body).toBe(APP_SHELL);
  return `${landed.url.pathname}${landed.url.search}${landed.url.hash}`;
}

/** Signs in an owner phone through Wink's real Google phone sign-in flow (local fake issuer). */
async function signInOwnerPhone(world: World, phone: PhoneBrowser, name = "Owner Phone"): Promise<void> {
  expect(Boolean(world.googleIssuer)).toBe(true);
  const start = await nodeHttp(world.relayPort, "GET", "/api/phone/google/start", { host: HOST });
  expect(start.status).toBe(302);
  const link = new URL(String(start.headers.location));
  const gpair = String(Array.isArray(start.headers["set-cookie"]) ? start.headers["set-cookie"][0] : start.headers["set-cookie"]).split(";")[0]!;
  const nonce = pairNonce(link.searchParams.get("pc")!, link.searchParams.get("m")!);
  const token = world.googleIssuer!.token({ sub: "sub-owner", nonce, aud: WEB_CLIENT }, world.clock.now());
  const reply = await nodeHttp(
    world.relayPort,
    "POST",
    "/api/phone/google",
    { host: HOST, origin: ORIGIN, "content-type": "application/json", cookie: gpair },
    Buffer.from(JSON.stringify({ credential: token, name }), "utf8"),
  );
  expect(reply.status).toBe(200);
  phone.cookies.ingest(reply.headers["set-cookie"]);
}

/** Reads the Devices phone list as the PC sees it. */
async function listPcDevices(world: World): Promise<Array<{ id: string; name: string }>> {
  const res = await nodeHttp(world.localPort, "GET", "/api/phone/devices", { authorization: `Bearer ${COMMS}` });
  expect(res.status).toBe(200);
  const body = JSON.parse(res.body.toString("utf8")) as { phones: Array<{ id: string; name: string }> };
  return body.phones;
}

/** Checks whether the phone itself can view Devices (an owner right). */
async function phoneCanOpenDevices(world: World, phone: PhoneBrowser): Promise<boolean> {
  const res = await nodeHttp(world.relayPort, "GET", "/api/phone/devices", { host: HOST, cookie: phone.cookies.header() });
  return res.status === 200;
}

/** Runs an already-loaded pair page (`html` at `pageUrl`) on `phone`, either typing `digits` or auto-submitting a `#k=` QR hash, and follows its destination. */
async function submitOnOpenPairPage(
  world: World,
  phone: PhoneBrowser,
  pageUrl: URL,
  html: string,
  action: { kind: "digits"; digits: string } | { kind: "scan" },
): Promise<string> {
  await unmountApp();
  endStartFlows();
  resetRelay();
  restoreStorage(localStorage, phone.local);
  restoreStorage(sessionStorage, phone.session);

  const mainStart = html.indexOf("<main>");
  const mainEnd = html.indexOf("</main>");
  const scriptStart = html.indexOf("<script>");
  const scriptEnd = html.indexOf("</script>");
  expect(mainStart >= 0 && mainEnd > mainStart && scriptStart >= 0 && scriptEnd > scriptStart).toBe(true);

  setupBrowserEnv({ side: "phone", locale: phone.locale, url: pageUrl.href, world, phone });
  document.body.innerHTML = html.slice(mainStart, mainEnd + "</main>".length);
  window.history.replaceState(null, "", `${pageUrl.pathname}${pageUrl.search}${pageUrl.hash}`);

  let navigatedTo: string | null = null;
  vi.spyOn(location, "replace").mockImplementation((dest: string | URL) => {
    navigatedTo = String(dest);
  });
  vi.spyOn(location, "assign").mockImplementation((dest: string | URL) => {
    navigatedTo = String(dest);
  });

  runInThisContext(html.slice(scriptStart + "<script>".length, scriptEnd));

  if (action.kind === "digits") {
    await vi.waitFor(() => {
      const form = document.getElementById("form");
      const input = document.getElementById("code") as HTMLInputElement | null;
      expect(Boolean(form) && !form!.hidden && Boolean(input)).toBe(true);
    }, { timeout: 10_000 });
    const input = document.getElementById("code") as HTMLInputElement;
    const form = document.getElementById("form") as HTMLFormElement;
    input.value = action.digits;
    input.dispatchEvent(new Event("input"));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
  }

  await vi.waitFor(() => {
    const statusEl = document.getElementById("status");
    const failed = statusEl?.classList.contains("error") ?? false;
    if (failed) throw new Error(`pair page reported error: ${statusEl?.textContent ?? ""}`);
    expect(navigatedTo !== null).toBe(true);
  }, { timeout: 10_000 });

  phone.local = snapshotStorage(localStorage);
  phone.session = snapshotStorage(sessionStorage);
  document.body.innerHTML = "";

  const landed = await phoneNavigateHttp(world, phone, navigatedTo!);
  expect(landed.status).toBe(200);
  expect(landed.body).toBe(APP_SHELL);
  return `${landed.url.pathname}${landed.url.search}${landed.url.hash}`;
}

/** Starts the real Wink app on the phone at `appPath`, keeping its cookies and storage, and waits until a chat is open. */
async function mountPhoneApp(world: World, phone: PhoneBrowser, appPath: string): Promise<HTMLElement> {
  await unmountApp();
  endStartFlows();
  resetRelay();
  restoreStorage(localStorage, phone.local);
  restoreStorage(sessionStorage, phone.session);

  const stats: BridgeStats = { inFlight: 0, snapshots: 0 };
  const fullUrl = new URL(appPath, ORIGIN).href;
  setupBrowserEnv({ side: "phone", locale: phone.locale, url: fullUrl, world, phone, stats });
  window.history.replaceState(null, "", appPath);

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  activeHost = host;
  activeRoot = root;
  await act(async () => root.render(createElement(App)));

  // Wait for live hydration from the server (never only a cached snapshot) and any post-hydrate requests.
  await vi.waitFor(() => {
    const onboarding = document.querySelector('[aria-labelledby="onboarding-title"]');
    expect(stats.snapshots > 0).toBe(true);
    expect(stats.inFlight).toBe(0);
    expect(world.relayInFlight).toBe(0);
    expect(Boolean(onboarding)).toBe(false);
    expect(visibleOpenChat(host, phone.locale) !== null).toBe(true);
  }, { timeout: 10_000 });
  for (let settle = 0; settle < 2; settle++) {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(stats.inFlight).toBe(0);
      expect(world.relayInFlight).toBe(0);
    }, { timeout: 10_000 });
  }
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

/** Saves the phone's live storage (as when the user leaves Wink on their phone) and unmounts. */
async function leavePhoneApp(phone: PhoneBrowser): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  phone.local = snapshotStorage(localStorage);
  phone.session = snapshotStorage(sessionStorage);
  await unmountApp();
}

/** Verifies the open chat on the phone solely through what a person sees in the chat view. */
function expectPhoneChatOpen(host: HTMLElement, expectedName: string, locale: LocaleId): void {
  const log = host.querySelector<HTMLElement>('[role="log"][aria-label]');
  expect(log?.getAttribute("aria-label")).toBe(chatLogLabel(expectedName, locale));
  const headerButton = host.querySelector<HTMLButtonElement>(`button[aria-label="${profileLabel(expectedName, locale)}"]`);
  expect(headerButton?.textContent?.trim()).toBe(expectedName);
}

/** Sets up a phone that already opened Wink earlier and last looked at `lastChatName`. */
async function visitWinkOnPhoneFirst(world: World, phone: PhoneBrowser, lastChatName: string): Promise<void> {
  // Pair the phone once through Settings so it has a real Wink session and browser storage.
  const pcHost = await mountPc(world, phone.locale);
  const settingsCode = await openSettingsCode(pcHost, phone.locale);
  const initialPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: settingsCode.qrUrl });
  const phoneHost = await mountPhoneApp(world, phone, initialPath);

  if (visibleOpenChat(phoneHost, phone.locale) !== lastChatName) {
    const menuBtn = phoneHost.querySelector<HTMLButtonElement>("[data-phone-menu]");
    expect(Boolean(menuBtn)).toBe(true);
    await act(async () => menuBtn!.click());
    await selectSidebarChat(phoneHost, lastChatName, phone.locale);
  }
  expectPhoneChatOpen(phoneHost, lastChatName, phone.locale);
  await leavePhoneApp(phone);
}

describe("opening the start page's chat on a phone", () => {
  it("opens Mira when scanning the QR code from Mira's start page while Second stands above it", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    expect(visibleSidebarBotNames(pcHost)).toEqual(["Second", "Mira"]);
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Mira", "en");
  });

  it("opens Mira when typing the 6 digits from Mira's start page while Second stands above it", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    expect(visibleSidebarBotNames(pcHost)).toEqual(["Second", "Mira"]);
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "digits", pageAddress: shown.pageAddress, digits: shown.digits });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Mira", "en");
  });

  it("opens the second chat from its own start page when another chat stands above it", async () => {
    const world = await createWorld([
      makeBot("first", "First", { createdAt: 3_000 }),
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    expect(visibleSidebarBotNames(pcHost)).toEqual(["First", "Second", "Mira"]);
    await selectSidebarChat(pcHost, "Second", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Second", "en");
  });

  it("opens Mira on a returning phone that last looked at another chat and re-pairs", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 3_000 }),
      makeBot("mira", "Mira", { createdAt: 2_000 }),
      makeBot("third", "Third", { createdAt: 1_000 }),
    ]);

    const phone = makePhone("en");
    await visitWinkOnPhoneFirst(world, phone, "Third");
    // Simulate a returning phone whose browser still remembers Third in storage, pairing again.
    phone.cookies.clear();

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Mira", "en");
  });

  it("opens Mira on a phone still signed in to Wink that last looked at another chat", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 3_000 }),
      makeBot("mira", "Mira", { createdAt: 2_000 }),
      makeBot("third", "Third", { createdAt: 1_000 }),
    ]);

    const phone = makePhone("en");
    await visitWinkOnPhoneFirst(world, phone, "Third");

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Mira", "en");
  });

  it("opens Mira with a new code after the first code ran out", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const firstCode = await openStartPagePhoneCode(pcHost, "en");

    world.clock.jump(PAIRING_TTL_MS + 2_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAIRING_TTL_MS + 2_000);
    });

    const freshLabel = startWords("en").code.fresh;
    await vi.waitFor(() => {
      const codeEl = pcHost.querySelector("[data-start-step] [data-pairing-code]");
      const renewBtn = [...pcHost.querySelectorAll<HTMLButtonElement>("[data-start-step] button")].find((btn) => btn.textContent?.trim() === freshLabel);
      expect(Boolean(codeEl)).toBe(false);
      expect(Boolean(renewBtn)).toBe(true);
    }, { timeout: 10_000 });

    const renewBtn = [...pcHost.querySelectorAll<HTMLButtonElement>("[data-start-step] button")].find((btn) => btn.textContent?.trim() === freshLabel)!;
    await act(async () => renewBtn.click());
    const renewedCode = await readVisiblePairingCode(pcHost, "[data-start-step]");
    expect(renewedCode.qrUrl !== firstCode.qrUrl).toBe(true);
    vi.useRealTimers();

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: renewedCode.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Mira", "en");
  });

  it("opens the newer chat when codes are made from two chats one after the other", async () => {
    const world = await createWorld([
      makeBot("first", "First", { createdAt: 3_000 }),
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const firstCode = await openStartPagePhoneCode(pcHost, "en");

    await selectSidebarChat(pcHost, "Second", "en");
    const secondCode = await openStartPagePhoneCode(pcHost, "en");
    expect(secondCode.qrUrl !== firstCode.qrUrl).toBe(true);

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: secondCode.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Second", "en");
  });

  it("still opens Wink cleanly when the code's chat is deleted before the phone comes in", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    world.deleteBot("mira");

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Second", "en");
  });

  it("keeps a code made in Settings belonging to no chat for a new phone", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    // Even if Mira's start page just made a code, a subsequent Settings code belongs to no chat.
    await openStartPagePhoneCode(pcHost, "en");
    const settingsCode = await openSettingsCode(pcHost, "en");

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: settingsCode.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Second", "en");
  });

  it("keeps a code made in Settings returning a previous phone to the chat it last looked at", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 3_000 }),
      makeBot("mira", "Mira", { createdAt: 2_000 }),
      makeBot("third", "Third", { createdAt: 1_000 }),
    ]);

    const phone = makePhone("en");
    await visitWinkOnPhoneFirst(world, phone, "Third");
    phone.cookies.clear();

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const settingsCode = await openSettingsCode(pcHost, "en");

    const appPath = await phoneArriveThroughCode(world, phone, { kind: "digits", pageAddress: settingsCode.pageAddress, digits: settingsCode.digits });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Third", "en");
  });

  it.each(["scan", "digits"] as const)("opens Mira in Korean when using %s from Mira's start page", async (method) => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "ko");
    expect(visibleSidebarBotNames(pcHost)).toEqual(["Second", "Mira"]);
    await selectSidebarChat(pcHost, "Mira", "ko");
    const shown = await openStartPagePhoneCode(pcHost, "ko");

    const phone = makePhone("ko");
    const appPath = await phoneArriveThroughCode(
      world,
      phone,
      method === "scan" ? { kind: "scan", qrUrl: shown.qrUrl } : { kind: "digits", pageAddress: shown.pageAddress, digits: shown.digits },
    );
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Mira", "ko");
  });

  it("opens the bot's chat without moving the PC to an older conversation when the bot has more than one conversation", async () => {
    const talkOneMsg: Message = { id: "m-talk-1", at: 1_100, role: "user", kind: "text", text: "Notes from talk one" };
    const talkTwoMsg: Message = { id: "m-talk-2", at: 2_100, role: "user", kind: "text", text: "Notes from talk two" };
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 3_000 }),
      makeBot("mira", "Mira", {
        createdAt: 2_000,
        threadId: "thread-mira-2",
        messages: [],
        tasks: [
          { threadId: "thread-mira-2", title: "Second talk", createdAt: 2_000 },
          { threadId: "thread-mira-1", title: "First talk", createdAt: 1_000 },
        ],
        threads: {
          "thread-mira-2": [],
          "thread-mira-1": [talkOneMsg],
        },
      }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    // On the PC, Mira moved to its other conversation; the phone must open Mira without switching the PC back.
    world.setBotThread("mira", "thread-mira-1", { "thread-mira-2": [talkTwoMsg] });

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Mira", "en");
    const text = phoneHost.querySelector('[role="log"]')?.textContent ?? "";
    expect(text).toContain("Notes from talk one");
    expect(text).not.toContain("Notes from talk two");
    expect(world.taskSwitches).toBe(0);
  });

  it("lets an already-signed-in phone scan a second start-page code without duplicating the device", async () => {
    const world = await createWorld([
      makeBot("first", "First", { createdAt: 3_000 }),
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    // First scan pairs the phone and opens Mira.
    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const firstCode = await openStartPagePhoneCode(pcHost, "en");
    const phone = makePhone("en");
    const firstPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: firstCode.qrUrl });
    const firstPhoneHost = await mountPhoneApp(world, phone, firstPath);
    expectPhoneChatOpen(firstPhoneHost, "Mira", "en");
    await leavePhoneApp(phone);

    // Second scan from Second's start page while the phone is already signed in.
    const pcHost2 = await mountPc(world, "en");
    await selectSidebarChat(pcHost2, "Second", "en");
    const secondCode = await openStartPagePhoneCode(pcHost2, "en");
    const secondPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: secondCode.qrUrl });
    const secondPhoneHost = await mountPhoneApp(world, phone, secondPath);
    expectPhoneChatOpen(secondPhoneHost, "Second", "en");

    // Still only one device registered on the PC.
    const devicesRes = await nodeHttp(world.localPort, "GET", "/api/phone/devices", { authorization: `Bearer ${COMMS}` });
    const devices = JSON.parse(devicesRes.body.toString("utf8")) as { phones: Array<{ id: string }> };
    expect(devices.phones).toHaveLength(1);
  });

  it("lets an already-signed-in phone type the 6 digits of a start-page code without duplicating the device", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 3_000 }),
      makeBot("mira", "Mira", { createdAt: 2_000 }),
      makeBot("third", "Third", { createdAt: 1_000 }),
    ]);

    const phone = makePhone("en");
    await visitWinkOnPhoneFirst(world, phone, "Third");

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    const appPath = await phoneArriveThroughCode(world, phone, { kind: "digits", pageAddress: shown.pageAddress, digits: shown.digits });
    const phoneHost = await mountPhoneApp(world, phone, appPath);
    expectPhoneChatOpen(phoneHost, "Mira", "en");

    const devicesRes = await nodeHttp(world.localPort, "GET", "/api/phone/devices", { authorization: `Bearer ${COMMS}` });
    const devices = JSON.parse(devicesRes.body.toString("utf8")) as { phones: Array<{ id: string }> };
    expect(devices.phones).toHaveLength(1);
  });

  it("refuses a second phone opening the same code sequentially or concurrently without leaking the chat", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");
    const token = new URL(shown.qrUrl).hash.slice("#k=".length);

    // Concurrent race between two unpaired phones using the same token.
    const redeemRaw = (requestId: string) =>
      nodeHttp(
        world.relayPort,
        "POST",
        "/api/phone/pair",
        { host: HOST, origin: ORIGIN, "content-type": "application/json" },
        Buffer.from(JSON.stringify({ credential: token, name: "Phone", requestId }), "utf8"),
      );
    const [r1, r2] = await Promise.all([
      redeemRaw("req-phone-one-11111111"),
      redeemRaw("req-phone-two-22222222"),
    ]);
    const replies = [r1, r2].sort((a, b) => a.status - b.status);
    expect(replies[0]!.status).toBe(200);
    expect(Boolean(replies[0]!.headers["set-cookie"])).toBe(true);
    expect(replies[1]!.status).toBe(409);
    expect(Boolean(replies[1]!.headers["set-cookie"])).toBe(false);
    expect(replies[1]!.body.toString("utf8").toLowerCase()).not.toContain("mira");

    // A later third phone with the same 6 digits is also refused with no cookie and no chat leak.
    const r3 = await nodeHttp(
      world.relayPort,
      "POST",
      "/api/phone/pair",
      { host: HOST, origin: ORIGIN, "content-type": "application/json" },
      Buffer.from(JSON.stringify({ credential: shown.digits, name: "Third", requestId: "req-phone-three-333333" }), "utf8"),
    );
    expect(r3.status).toBe(409);
    expect(Boolean(r3.headers["set-cookie"])).toBe(false);
    expect(r3.body.toString("utf8").toLowerCase()).not.toContain("mira");
  });

  it("opens the renamed bot when the PC's bot is renamed between making the code and scanning", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    world.renameBot("mira", "Nova");

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Nova", "en");
  });

  it("opens Wink cleanly on a returning phone whose cached bot was deleted before scanning", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const phone = makePhone("en");
    await visitWinkOnPhoneFirst(world, phone, "Mira");

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    world.deleteBot("mira");

    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);

    expectPhoneChatOpen(phoneHost, "Second", "en");
  });

  it("never reveals the chat's name or id to anyone who is not admitted", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("secret-mira-id", "SecretMiraName", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "SecretMiraName", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    // Neither the QR URL nor the displayed address contains the bot id or name.
    expect(shown.qrUrl.toLowerCase()).not.toContain("secret-mira-id");
    expect(shown.qrUrl.toLowerCase()).not.toContain("secretmiraname");
    expect(shown.pageAddress.toLowerCase()).not.toContain("secret-mira-id");
    expect(shown.pageAddress.toLowerCase()).not.toContain("secretmiraname");

    // Unpaired GET /pair does not reveal the bot id or name.
    const pairPage = await nodeHttp(world.relayPort, "GET", "/pair", { host: HOST });
    expect(pairPage.status).toBe(200);
    expect(pairPage.body.toString("utf8").toLowerCase()).not.toContain("secret-mira-id");
    expect(pairPage.body.toString("utf8").toLowerCase()).not.toContain("secretmiraname");
    expect(JSON.stringify(pairPage.headers).toLowerCase()).not.toContain("secret-mira-id");

    // Wrong guesses (through lockout) never reveal the bot id or name.
    const wrongDigits = shown.digits === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await nodeHttp(
        world.relayPort,
        "POST",
        "/api/phone/pair",
        { host: HOST, origin: ORIGIN, "content-type": "application/json" },
        Buffer.from(JSON.stringify({ credential: wrongDigits, name: "Stranger", requestId: `stranger-guess-${attempt}-000000` }), "utf8"),
      );
      expect(wrong.status).toBe(401);
      expect(Boolean(wrong.headers["set-cookie"])).toBe(false);
      expect(wrong.body.toString("utf8").toLowerCase()).not.toContain("secret-mira-id");
      expect(wrong.body.toString("utf8").toLowerCase()).not.toContain("secretmiraname");
    }

    // Expired code never reveals the bot id or name.
    const shown2 = await openStartPagePhoneCode(await mountPc(world, "en").then(async (h) => { await selectSidebarChat(h, "SecretMiraName", "en"); return h; }), "en");
    world.clock.jump(PAIRING_TTL_MS + 1_000);
    const expired = await nodeHttp(
      world.relayPort,
      "POST",
      "/api/phone/pair",
      { host: HOST, origin: ORIGIN, "content-type": "application/json" },
      Buffer.from(JSON.stringify({ credential: shown2.digits, name: "Stranger", requestId: "stranger-expired-000000" }), "utf8"),
    );
    expect(expired.status).toBe(409);
    expect(Boolean(expired.headers["set-cookie"])).toBe(false);
    expect(expired.body.toString("utf8").toLowerCase()).not.toContain("secret-mira-id");
    expect(expired.body.toString("utf8").toLowerCase()).not.toContain("secretmiraname");

    // Unauthenticated GET / with query string redirects to plain /pair without reflecting the chat.
    const unauth = await nodeHttp(world.relayPort, "GET", "/?bot=secret-mira-id&thread=secret-mira-id", { host: HOST });
    expect(unauth.status).toBe(302);
    expect(unauth.headers.location).toBe("/pair");
  });

  it("clears the chat target from the address so switching chats and reloading stays on the new chat", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    const phone = makePhone("en");
    const appPath = await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, phone, appPath);
    expectPhoneChatOpen(phoneHost, "Mira", "en");
    expect(window.location.search).toBe("");

    // Switch to Second on the phone, leave, and reopen at /.
    const menuBtn = phoneHost.querySelector<HTMLButtonElement>("[data-phone-menu]");
    expect(Boolean(menuBtn)).toBe(true);
    await act(async () => menuBtn!.click());
    await selectSidebarChat(phoneHost, "Second", "en");
    await leavePhoneApp(phone);

    const reloaded = await mountPhoneApp(world, phone, "/");
    expectPhoneChatOpen(reloaded, "Second", "en");
  });

  it("keeps an already-signed-in owner phone as the same phone with owner rights when typing a Settings code on an open pair page", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("mira", "Mira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    const ownerPhone = makePhone("en");
    await signInOwnerPhone(world, ownerPhone);
    const beforeDevices = await listPcDevices(world);
    expect(beforeDevices.length).toBe(1);
    const originalId = beforeDevices[0]!.id;
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);

    // PC opens a start-page code in Mira so the phone loads the pair page, then PC makes a Settings code before the phone types it.
    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const startShown = await openStartPagePhoneCode(pcHost, "en");
    const openPair = await phoneNavigateHttp(world, ownerPhone, `https://${startShown.pageAddress}`);
    expect(openPair.status).toBe(200);
    expect(openPair.body).not.toBe(APP_SHELL);

    const settingsShown = await openSettingsCode(pcHost, "en");
    await submitOnOpenPairPage(world, ownerPhone, openPair.url, openPair.body, { kind: "digits", digits: settingsShown.digits });

    const afterDevices = await listPcDevices(world);
    expect(afterDevices.length).toBe(1);
    expect(afterDevices[0]!.id).toBe(originalId);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);
  });

  it("keeps an already-signed-in owner phone as the same phone with owner rights when scanning a Settings QR into an open pair page", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("mira", "Mira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    const ownerPhone = makePhone("en");
    await signInOwnerPhone(world, ownerPhone);
    const beforeDevices = await listPcDevices(world);
    expect(beforeDevices.length).toBe(1);
    const originalId = beforeDevices[0]!.id;
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const startShown = await openStartPagePhoneCode(pcHost, "en");
    const openPair = await phoneNavigateHttp(world, ownerPhone, `https://${startShown.pageAddress}`);
    expect(openPair.status).toBe(200);
    expect(openPair.body).not.toBe(APP_SHELL);

    const settingsShown = await openSettingsCode(pcHost, "en");
    await submitOnOpenPairPage(world, ownerPhone, new URL(settingsShown.qrUrl), openPair.body, { kind: "scan" });

    const afterDevices = await listPcDevices(world);
    expect(afterDevices.length).toBe(1);
    expect(afterDevices[0]!.id).toBe(originalId);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);
  });

  it("keeps an already-signed-in phone as the same phone in Devices when typing a Settings code on an open pair page", async () => {
    const world = await createWorld([
      makeBot("second", "Second", { createdAt: 2_000 }),
      makeBot("mira", "Mira", { createdAt: 1_000 }),
    ]);

    // Phone signs in once via Settings.
    const pcHost = await mountPc(world, "en");
    const firstCode = await openSettingsCode(pcHost, "en");
    const phone = makePhone("en");
    await phoneArriveThroughCode(world, phone, { kind: "scan", qrUrl: firstCode.qrUrl });
    const beforeDevices = await listPcDevices(world);
    expect(beforeDevices.length).toBe(1);
    const originalId = beforeDevices[0]!.id;

    // PC opens a start-page code so the signed-in phone loads the pair page, then PC switches to a Settings code before submit.
    const pcHost2 = await mountPc(world, "en");
    await selectSidebarChat(pcHost2, "Mira", "en");
    const startShown = await openStartPagePhoneCode(pcHost2, "en");
    const openPair = await phoneNavigateHttp(world, phone, `https://${startShown.pageAddress}`);
    expect(openPair.status).toBe(200);
    expect(openPair.body).not.toBe(APP_SHELL);

    const settingsShown = await openSettingsCode(pcHost2, "en");
    await submitOnOpenPairPage(world, phone, openPair.url, openPair.body, { kind: "digits", digits: settingsShown.digits });

    const afterDevices = await listPcDevices(world);
    expect(afterDevices.length).toBe(1);
    expect(afterDevices[0]!.id).toBe(originalId);
  });

  it("keeps an already-signed-in owner phone as the same phone with owner rights when scanning a start-page or Settings code", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("mira", "Mira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    const ownerPhone = makePhone("en");
    await signInOwnerPhone(world, ownerPhone);
    const beforeDevices = await listPcDevices(world);
    expect(beforeDevices.length).toBe(1);
    const originalId = beforeDevices[0]!.id;
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");
    const appPath = await phoneArriveThroughCode(world, ownerPhone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, ownerPhone, appPath);
    expectPhoneChatOpen(phoneHost, "Mira", "en");

    // Scanning a Settings QR directly while signed in also keeps the same phone and owner rights.
    const pcHost2 = await mountPc(world, "en");
    const settingsShown = await openSettingsCode(pcHost2, "en");
    await phoneArriveThroughCode(world, ownerPhone, { kind: "scan", qrUrl: settingsShown.qrUrl });

    const afterDevices = await listPcDevices(world);
    expect(afterDevices.length).toBe(1);
    expect(afterDevices[0]!.id).toBe(originalId);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);
  });

  it("refuses a phone removed in Devices until it scans again, and does not keep its old owner rights", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("mira", "Mira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    const ownerPhone = makePhone("en");
    await signInOwnerPhone(world, ownerPhone, "iPhone");
    const before = await listPcDevices(world);
    expect(before.length).toBe(1);
    const oldId = before[0]!.id;
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);

    // PC removes the phone in Devices.
    const removed = await nodeHttp(world.localPort, "DELETE", `/api/phone/devices/${oldId}`, { authorization: `Bearer ${COMMS}` });
    expect(removed.status).toBe(200);
    expect((await listPcDevices(world)).length).toBe(0);

    // Still holding the old cookie, the removed phone is refused everywhere.
    const apiTry = await nodeHttp(world.relayPort, "GET", "/api/bots", { host: HOST, cookie: ownerPhone.cookies.header() });
    expect(apiTry.status).toBe(401);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(false);
    const appTry = await nodeHttp(world.relayPort, "GET", "/", { host: HOST, cookie: ownerPhone.cookies.header() });
    expect(appTry.status).toBe(302);
    expect(appTry.headers.location).toBe("/pair");

    // Scanning a fresh start-page code in Mira admits it as a new non-owner phone and opens Mira.
    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");
    const appPath = await phoneArriveThroughCode(world, ownerPhone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, ownerPhone, appPath);
    expectPhoneChatOpen(phoneHost, "Mira", "en");

    const after = await listPcDevices(world);
    expect(after.length).toBe(1);
    expect(after[0]!.id).not.toBe(oldId);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(false);
  });

  it("keeps a guest phone out of the PC's chats, Devices, and owner rights", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("secret-mira", "SecretMira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    // An owner phone is already paired on this PC.
    const ownerPhone = makePhone("en");
    await signInOwnerPhone(world, ownerPhone, "Owner iPhone");
    const ownerId = (await listPcDevices(world))[0]!.id;

    // A guest holds a guest bearer key and guest cookie (never a phone session cookie) and hits the guest page route.
    const guestPage = await nodeHttp(world.relayPort, "GET", "/guest", { host: HOST });
    expect(Boolean(guestPage.headers["set-cookie"])).toBe(false);
    const guestPhone = makePhone("en");
    const guestAuth = `Bearer wgk_${"g".repeat(43)}`;
    guestPhone.cookies.ingest("wink_guest=guest-token-123");

    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "SecretMira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");

    // Guest cannot reach PC chats, Devices, or the bot via guest bearer, query string, or wrong guesses.
    const guestBots = await nodeHttp(world.relayPort, "GET", "/api/bots", { host: HOST, authorization: guestAuth, cookie: guestPhone.cookies.header() });
    expect(guestBots.status).toBe(401);
    const guestDevices = await nodeHttp(world.relayPort, "GET", "/api/phone/devices", { host: HOST, authorization: guestAuth, cookie: guestPhone.cookies.header() });
    expect(guestDevices.status).toBe(404);
    expect(await phoneCanOpenDevices(world, guestPhone)).toBe(false);
    const guestDirect = await nodeHttp(world.relayPort, "GET", "/?bot=secret-mira&thread=secret-mira", { host: HOST, cookie: guestPhone.cookies.header() });
    expect(guestDirect.status).toBe(302);
    expect(guestDirect.headers.location).toBe("/pair");

    const wrongDigits = shown.digits === "000000" ? "111111" : "000000";
    const guestWrong = await nodeHttp(
      world.relayPort,
      "POST",
      "/api/phone/pair",
      { host: HOST, origin: ORIGIN, "content-type": "application/json", cookie: guestPhone.cookies.header() },
      Buffer.from(JSON.stringify({ credential: wrongDigits, name: "Owner iPhone", requestId: "guest-wrong-00000001" }), "utf8"),
    );
    expect(guestWrong.status).toBe(401);
    expect(guestWrong.body.toString("utf8").toLowerCase()).not.toContain("secret-mira");
    expect(guestWrong.body.toString("utf8").toLowerCase()).not.toContain("secretmira");
    expect((await listPcDevices(world)).length).toBe(1);

    // Even if later given a valid code, the guest becomes its own non-owner phone and never inherits owner rights.
    const appPath = await phoneArriveThroughCode(world, guestPhone, { kind: "scan", qrUrl: shown.qrUrl });
    const guestHost = await mountPhoneApp(world, guestPhone, appPath);
    expectPhoneChatOpen(guestHost, "SecretMira", "en");

    const devices = await listPcDevices(world);
    expect(devices.length).toBe(2);
    expect(devices.some((d) => d.id === ownerId)).toBe(true);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);
    expect(await phoneCanOpenDevices(world, guestPhone)).toBe(false);
  });

  it("keeps two phones with the same name separate with their own identities and rights across codes", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("mira", "Mira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    // Phone A ("iPhone") signs in as owner.
    const phoneA = makePhone("en");
    await signInOwnerPhone(world, phoneA, "iPhone");
    const firstList = await listPcDevices(world);
    expect(firstList.length).toBe(1);
    expect(firstList[0]!.name).toBe("iPhone");
    const idA = firstList[0]!.id;

    // Phone B (also named "iPhone", unpaired) scans a start-page code in Mira -> gets a second distinct device, not owner.
    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const code1 = await openStartPagePhoneCode(pcHost, "en");
    const phoneB = makePhone("en");
    const pathB = await phoneArriveThroughCode(world, phoneB, { kind: "scan", qrUrl: code1.qrUrl });
    const hostB = await mountPhoneApp(world, phoneB, pathB);
    expectPhoneChatOpen(hostB, "Mira", "en");

    const secondList = await listPcDevices(world);
    expect(secondList.length).toBe(2);
    expect(secondList.every((d) => d.name === "iPhone")).toBe(true);
    const idB = secondList.find((d) => d.id !== idA)!.id;
    expect(idB !== idA).toBe(true);
    expect(await phoneCanOpenDevices(world, phoneA)).toBe(true);
    expect(await phoneCanOpenDevices(world, phoneB)).toBe(false);

    // Phone A types a Settings code on an open pair page -> stays idA and stays owner, still 2 devices total.
    const pcHost2 = await mountPc(world, "en");
    await selectSidebarChat(pcHost2, "Mira", "en");
    const start2 = await openStartPagePhoneCode(pcHost2, "en");
    const openPairA = await phoneNavigateHttp(world, phoneA, `https://${start2.pageAddress}`);
    const settingsA = await openSettingsCode(pcHost2, "en");
    await submitOnOpenPairPage(world, phoneA, openPairA.url, openPairA.body, { kind: "digits", digits: settingsA.digits });

    // Phone B types a Settings code on an open pair page -> stays idB and stays non-owner, still 2 devices total.
    const pcHost3 = await mountPc(world, "en");
    await selectSidebarChat(pcHost3, "Mira", "en");
    const start3 = await openStartPagePhoneCode(pcHost3, "en");
    const openPairB = await phoneNavigateHttp(world, phoneB, `https://${start3.pageAddress}`);
    const settingsB = await openSettingsCode(pcHost3, "en");
    await submitOnOpenPairPage(world, phoneB, openPairB.url, openPairB.body, { kind: "digits", digits: settingsB.digits });

    const finalList = await listPcDevices(world);
    expect(finalList.length).toBe(2);
    expect(finalList.map((d) => d.id).sort()).toEqual([idA, idB].sort());
    expect(await phoneCanOpenDevices(world, phoneA)).toBe(true);
    expect(await phoneCanOpenDevices(world, phoneB)).toBe(false);
  });

  it("keeps PC management routes closed to forged cookies and non-owner phones even after redeeming codes", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("mira", "Mira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    const ownerPhone = makePhone("en");
    await signInOwnerPhone(world, ownerPhone, "Owner");
    const ownerId = (await listPcDevices(world))[0]!.id;

    // A stranger presenting a forged session cookie is refused everywhere and cannot hijack an existing device.
    const forgedCookie = "__Host-wink_phone=wkp_" + "f".repeat(43);
    expect((await nodeHttp(world.relayPort, "GET", "/api/bots", { host: HOST, cookie: forgedCookie })).status).toBe(401);
    expect((await nodeHttp(world.relayPort, "GET", "/api/phone/devices", { host: HOST, cookie: forgedCookie })).status).toBe(404);
    expect((await nodeHttp(world.relayPort, "POST", "/api/phone/pairing", { host: HOST, origin: ORIGIN, cookie: forgedCookie })).status).toBe(404);

    // A non-owner phone paired by code stays locked out of every PC management route, even after redeeming another code.
    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const startCode = await openStartPagePhoneCode(pcHost, "en");
    const codePhone = makePhone("en");
    await phoneArriveThroughCode(world, codePhone, { kind: "scan", qrUrl: startCode.qrUrl });

    const pcHost2 = await mountPc(world, "en");
    await selectSidebarChat(pcHost2, "Mira", "en");
    const startCode2 = await openStartPagePhoneCode(pcHost2, "en");
    const openPair = await phoneNavigateHttp(world, codePhone, `https://${startCode2.pageAddress}`);
    const settingsCode = await openSettingsCode(pcHost2, "en");
    await submitOnOpenPairPage(world, codePhone, openPair.url, openPair.body, { kind: "digits", digits: settingsCode.digits });

    const cookie = codePhone.cookies.header();
    expect((await nodeHttp(world.relayPort, "GET", "/api/phone/devices", { host: HOST, cookie })).status).toBe(404);
    expect((await nodeHttp(world.relayPort, "POST", "/api/phone/pairing", { host: HOST, origin: ORIGIN, cookie })).status).toBe(404);
    expect((await nodeHttp(world.relayPort, "DELETE", `/api/phone/devices/${ownerId}`, { host: HOST, origin: ORIGIN, cookie })).status).toBe(404);
    expect((await nodeHttp(world.relayPort, "GET", "/api/phone-relay/status", { host: HOST, cookie })).status).toBe(404);

    // Owner phone stays intact and still has management access.
    expect((await listPcDevices(world)).length).toBe(2);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);
  });

  it("keeps the same phone and owner rights across glasses and call-alert opens", async () => {
    const world = await createWorld(
      [
        makeBot("second", "Second", { createdAt: 2_000 }),
        makeBot("mira", "Mira", { createdAt: 1_000 }),
      ],
      { google: true },
    );

    const ownerPhone = makePhone("en");
    await signInOwnerPhone(world, ownerPhone, "Owner Phone");
    const ownerId = (await listPcDevices(world))[0]!.id;

    // Visiting /pair?glasses while signed in redirects without creating a second device or dropping owner rights.
    const pcHost = await mountPc(world, "en");
    await selectSidebarChat(pcHost, "Mira", "en");
    const shown = await openStartPagePhoneCode(pcHost, "en");
    const glassesHop = await phoneNavigateHttp(world, ownerPhone, `${ORIGIN}/pair?glasses`);
    expect(glassesHop.status).toBe(200);
    expect(glassesHop.url.pathname).toBe("/");

    // Scanning the start-page QR from /glasses opens Mira on the same phone with owner rights intact.
    const appPath = await phoneArriveThroughCode(world, ownerPhone, { kind: "scan", qrUrl: shown.qrUrl });
    const phoneHost = await mountPhoneApp(world, ownerPhone, appPath);
    expectPhoneChatOpen(phoneHost, "Mira", "en");
    expect((await listPcDevices(world)).length).toBe(1);
    expect((await listPcDevices(world))[0]!.id).toBe(ownerId);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);

    // Opening a call alert address opens Mira, clears the query, and switching to Second persists.
    await leavePhoneApp(ownerPhone);
    const callHost = await mountPhoneApp(world, ownerPhone, "/?bot=mira&thread=thread-mira&call=Need+input&ring=r1");
    expectPhoneChatOpen(callHost, "Mira", "en");
    expect(window.location.search).toBe("");
    const menuBtn = callHost.querySelector<HTMLButtonElement>("[data-phone-menu]");
    expect(Boolean(menuBtn)).toBe(true);
    await act(async () => menuBtn!.click());
    await selectSidebarChat(callHost, "Second", "en");
    await leavePhoneApp(ownerPhone);

    const reopened = await mountPhoneApp(world, ownerPhone, "/");
    expectPhoneChatOpen(reopened, "Second", "en");
    expect((await listPcDevices(world)).length).toBe(1);
    expect(await phoneCanOpenDevices(world, ownerPhone)).toBe(true);
  });
});
