import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse, createServer, request, type IncomingHttpHeaders } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TLSSocket } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { type GuestLinkName, PHONE_RELAY_OFF, ROOM_CODE_TTL_MS, buildSetupCode, hostFor, mintInvite } from "../shared/relay-protocol.ts";
import * as atomic from "./atomic.ts";
import { linkAsker, linkedFileGrant, PC_HOLDER, serveLinkedFile } from "./linked-files.ts";
import { PhoneAccess, loadRelayClient, type PhoneAccessOptions } from "./phone-access.ts";
import { phoneSetCookie, requestCredentials } from "./phone-auth.ts";
import { PAIRING_TTL_MS, PHONES_FILE, PhoneDevices } from "./phone-devices.ts";
import { GPAIR_TTL_MS, HANDOFF_TTL_MS, appClaimMessage, pairNonce } from "./phone-google.ts";
import type { PhoneRelayConfig } from "./phone-relay/index.ts";
import { enrollWith } from "./phone-relay/enroll.ts";
import { enrollWithGoogle } from "./phone-relay/google-enroll.ts";
import { relayMode } from "./phone-relay/mode.ts";
import { createPhoneRelay } from "./phone-relay/runtime.ts";
import { readAccount, readIdentity, readTicket, writeAccount } from "./phone-relay/store.ts";
import type { JsonObject } from "./schema.ts";
import { FakeClock } from "./phone-relay/testing/fake-clock.ts";
import { loopbackLookup } from "./phone-relay/testing/fake-relay.ts";
import { FakeGoogle, WEB_CLIENT } from "./phone-relay/testing/google-issuer.ts";
import { BASE, StatusLog, rig, tempDataDir, type Rig } from "./phone-relay/testing/harness.ts";
import { listenLocal } from "./phone-relay/testing/net.ts";
import { isRelayRequest, keepsRelayPlace, markRelaySocket } from "./phone-relay/via.ts";
import { apiRequestAuthorized } from "./remote-access.ts";
import { createTerminalLive } from "./terminal-live.ts";
import { runTestNode } from "./testing/harness-auth.ts";
import type { TerminalBridgeAccess } from "./terminal-snapshot.ts";
import { WEB_PUSH_SUBS_FILE, addPushSubscription, loadPushSubscriptions, removeSignedOutPushSubscriptions } from "./web-push.ts";

const COMMS = "c".repeat(48);
const BOT_BEARER = "Bearer bot-caller";
const pairingSchema = z.object({ id: z.string(), url: z.string(), code: z.string() });
const phonesSchema = z.object({ phones: z.array(z.object({ id: z.string(), name: z.string() })) });
const REMOTE_KEY = "a".repeat(64);
const CLIP = Buffer.from("linked-clip-bytes");
const OWNER = "sub-owner";

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface World {
  r: Rig;
  access: PhoneAccess;
  config: PhoneRelayConfig;
  statuses: StatusLog;
  clock: FakeClock;
  /** Handlers the gate must keep relay traffic away from. */
  reached: string[];
  origin: string;
  linkedRoot: string;
  local(path: string, init?: { method?: string; body?: JsonObject; bearer?: boolean; headers?: Record<string, string> }): Promise<Reply>;
  broadcast(frame: string): void;
  /** This PC's Google sign-in, when the world has one. */
  google: { issuer: FakeGoogle; pc: { sub: string | null } };
}

interface GoogleWorld {
  sub?: string | null;
  webClientId?: string | null;
  /** Whether this PC holds a wka1 for its account. Default true. */
  listed?: boolean;
}

const worlds: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of worlds.splice(0)) await close();
});

function send(res: ServerResponse, status: number, body: JsonObject): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** The order of checks in server/index.ts, around fake routes. */
function app(access: PhoneAccess, reached: string[], linkedRoot: string, staticDir: string, sse: Set<ServerResponse>, live: ReturnType<typeof createTerminalLive>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const relay = isRelayRequest(req);
    let phone = null;
    if (relay) {
      const gate = await access.gate(req, res);
      if (gate.handled) return;
      phone = gate.phone;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const credentials = requestCredentials(relay, phone !== null, req.headers.authorization === `Bearer ${COMMS}`, REMOTE_KEY);
    if (method === "POST" && path === "/api/mailbox") {
      reached.push("mailbox");
      return send(res, 200, { ok: true });
    }
    if (
      path.startsWith("/api/") &&
      !(method === "GET" && path === "/api/health") &&
      !credentials.phoneSession &&
      !apiRequestAuthorized(credentials.bearerOk, req.headers.cookie, credentials.remoteKey, path) &&
      !linkedFileGrant(method, path, (holder) => relay ? holder !== PC_HOLDER : holder === PC_HOLDER)
    ) {
      return send(res, 401, { error: "unauthorized" });
    }
    if (method === "GET" && path === "/remote") {
      reached.push("remote");
      return send(res, 200, { ok: true });
    }
    if (path.startsWith("/api/internal/")) {
      reached.push("internal");
      return send(res, 200, { ok: true });
    }
    if (await access.handle(req, res, path, method, credentials.bearerOk, phone)) return;
    if (method === "GET" && path === "/api/remote-link") {
      reached.push("remote-link");
      return send(res, 200, { url: `https://home.tail1234.ts.net/remote?key=${REMOTE_KEY}` });
    }
    if (method === "GET" && path === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"kind":"hello"}\n\n');
      sse.add(res);
      req.on("close", () => sse.delete(res));
      return;
    }
    if (method === "GET" && /^\/api\/threads\/t1\/linked-file(?:\/.*)?$/.test(path)) {
      return serveLinkedFile(req, res, {
        ...credentials,
        who: linkAsker(credentials.bearerOk, phone, null),
        threadId: "t1",
        messages: () => [{ id: "m1", text: `[clip](${join(linkedRoot, "clip.mp4")}) [page](${join(linkedRoot, "page.html")})` }],
        deviceId: "this-pc",
        writerDeviceId: () => null,
        rootsFor: () => [linkedRoot],
      });
    }
    const terminal = path.match(/^\/api\/bots\/([\w-]+)\/terminal\/(live|input|resize|lease)$/);
    if (terminal) return live.handle(req, res, terminal[1]!, terminal[2]!, url);
    if (path === "/api/bots") return send(res, 200, { bots: [] });
    if (method === "GET" && path === "/api/health") return send(res, 200, { app: "openmausbot", pid: 1 });
    if (method === "GET" && !path.startsWith("/api/")) {
      const file = path === "/" ? "index.html" : path.slice(1);
      try {
        res.writeHead(200);
        return res.end(readFileSync(join(staticDir, file)));
      } catch {
        return res.end(readFileSync(join(staticDir, "index.html")));
      }
    }
    return send(res, 404, { error: `no route: ${method} ${path}` });
  };
}

function staticFiles(): string {
  const dir = mkdtempSync(join(tmpdir(), "wink-static-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "APP SHELL");
  writeFileSync(join(dir, "pair.html"), "PAIR PAGE");
  writeFileSync(join(dir, "manifest.json"), "{}");
  writeFileSync(join(dir, "assets", "app.js"), "APP JS");
  return dir;
}

async function world(options: { config?: Partial<PhoneRelayConfig>; enroll?: (invite: string) => Promise<void>; google?: GoogleWorld; terminal?: TerminalBridgeAccess; teamBase?: string; mint?: () => Promise<{ code: string; exp: number } | null>; links?: () => GuestLinkName[] } = {}): Promise<World> {
  const r = await rig();
  r.relay.offerLinks = options.links !== undefined;
  if (options.teamBase) r.relay.otherBases.push(options.teamBase);
  const issuer = new FakeGoogle();
  const pc = { sub: options.google?.sub === undefined ? OWNER : options.google.sub };
  if (options.google && options.google.listed !== false) writeAccount(r.dataDir, r.relay.accountFor(r.identity.label, OWNER));
  const staticDir = staticFiles();
  const linkedRoot = mkdtempSync(join(tmpdir(), "wink-linked-"));
  writeFileSync(join(linkedRoot, "clip.mp4"), CLIP);
  writeFileSync(join(linkedRoot, "page.html"), "<p>page</p>");
  writeFileSync(join(linkedRoot, "body.woff2"), "font-bytes");
  const config: PhoneRelayConfig = { ...r.config, ...options.config };
  const statuses = new StatusLog();
  const clock = new FakeClock();
  const reached: string[] = [];
  const sse = new Set<ServerResponse>();
  const access: PhoneAccess = new PhoneAccess({
    dataDir: r.dataDir,
    env: {},
    staticDir,
    config: () => config,
    saveEnabled: (enabled) => {
      config.enabled = enabled;
    },
    onChange: () => statuses.push(access.status()),
    clock,
    links: options.links,
    teamBase: options.teamBase,
    start: (relayOptions) => {
      const relay = createPhoneRelay(relayOptions, { clock: new FakeClock(), env: {}, connector: r.relay.connector(), ctSource: null, acmeInsecureDirectories: true });
      if (options.mint) relay.mintRoomCode = options.mint;
      return relay;
    },
    enroll: options.enroll ? (enrollOptions) => options.enroll!(enrollOptions.invite) : undefined,
    google: options.google && {
      webClientId: options.google.webClientId === undefined ? WEB_CLIENT : options.google.webClientId,
      sub: () => pc.sub,
      idToken: () => null,
      freshIdToken: async () => null,
      name: () => "Desk PC",
      keys: issuer.keys,
    },
  });
  const live = createTerminalLive({ access: () => options.terminal ?? null, botCaller: (header) => header === BOT_BEARER });
  const handler = app(access, reached, linkedRoot, staticDir, sse, live);
  const server = createServer(handler);
  const port = await listenLocal(server);
  await access.start(handler);
  await statuses.until((s) => s.state === "connected");
  worlds.push(async () => {
    await access.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await r.close();
    rmSync(staticDir, { recursive: true, force: true });
    rmSync(linkedRoot, { recursive: true, force: true });
  });
  return {
    r,
    access,
    config,
    statuses,
    clock,
    reached,
    origin: `https://${r.host}`,
    linkedRoot,
    google: { issuer, pc },
    broadcast: (frame) => {
      for (const res of sse) res.write(`data: ${frame}\n\n`);
    },
    async local(path, init = {}) {
      const headers = new Headers(init.headers);
      if (init.bearer !== false) headers.set("authorization", `Bearer ${COMMS}`);
      if (init.body !== undefined) headers.set("content-type", "application/json");
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: init.method ?? "GET",
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const received: IncomingHttpHeaders = {};
      res.headers.forEach((value, name) => {
        received[name] = value;
      });
      return { status: res.status, headers: received, body: await res.text() };
    },
  };
}

/** One request from a phone, TLS end to end with the PC through the relay. */
function viaRelay(r: Rig, path: string, init: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {}): Promise<Reply> {
  const host = init.host ?? r.host;
  return new Promise((resolve, reject) => {
    const socket = r.relay.phone(host);
    socket.on("error", reject);
    const req = request(
      { method: init.method ?? "GET", host, path, headers: { host, ...init.headers }, createConnection: () => socket },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          socket.destroy();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

function streamViaRelay(r: Rig, path: string, headers: Record<string, string>): Promise<{ res: IncomingMessage; socket: TLSSocket }> {
  return new Promise((resolve, reject) => {
    const socket = r.relay.phone(r.host);
    socket.on("error", () => {});
    const req = request({ host: r.host, path, headers: { host: r.host, ...headers }, createConnection: () => socket }, (res) => {
      res.on("error", () => {});
      resolve({ res, socket });
    });
    req.on("error", reject);
    req.end();
  });
}

async function mint(w: World, bot?: string): Promise<{ id: string; url: string; code: string; token: string }> {
  const res = await w.local("/api/phone/pairing", { method: "POST", body: bot === undefined ? undefined : { bot } });
  expect(res.status).toBe(200);
  const body = pairingSchema.parse(JSON.parse(res.body));
  return { ...body, token: new URL(body.url).hash.slice("#k=".length) };
}

function redeem(w: World, credential: string, init: { name?: string; requestId?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return viaRelay(w.r, "/api/phone/pair", {
    method: "POST",
    headers: { origin: w.origin, "content-type": "application/json", ...init.headers },
    body: JSON.stringify({ credential, name: init.name ?? "Pixel", requestId: init.requestId ?? randomUUID() }),
  });
}

/** The bridge's stream and key routes; a stream stays open until the server lets it go. */
async function terminalBridge() {
  const streams = new Set<ServerResponse>();
  const keys: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ sessionId: "s1", generation: 1, output: "hi", seq: 1, exitCode: null })}
`);
      streams.add(res);
      res.once("close", () => streams.delete(res));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    keys.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const port = await listenLocal(server);
  worlds.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { access: { url: `http://127.0.0.1:${port}`, token: "bridge-secret" }, streams, keys };
}

/** Pairs a phone and returns its Cookie header value. */
async function pairPhone(w: World, name = "Pixel"): Promise<string> {
  const { token } = await mint(w);
  const res = await redeem(w, token, { name });
  expect(res.status).toBe(200);
  return String(res.headers["set-cookie"]?.[0]).split(";")[0]!;
}

/** One phone's Google sign-in as the sign-in page runs it: start, a token for the label-bound nonce, then the POST. */
async function googleSignIn(w: World, init: { label?: string; sub?: string; cookie?: string; aud?: string; host?: string } = {}) {
  const host = init.host ?? w.r.host;
  const start = await viaRelay(w.r, "/api/phone/google/start", { host });
  expect(start.status).toBe(302);
  const link = new URL(String(start.headers.location));
  const gpair = String(start.headers["set-cookie"]?.[0]).split(";")[0]!;
  const nonce = pairNonce(init.label ?? link.searchParams.get("pc")!, link.searchParams.get("m")!);
  const token = w.google.issuer.token({ sub: init.sub ?? OWNER, nonce, aud: init.aud ?? WEB_CLIENT });
  const post = (cookie: string) =>
    viaRelay(w.r, "/api/phone/google", {
      method: "POST",
      host,
      headers: { origin: `https://${host}`, "content-type": "application/json", cookie },
      body: JSON.stringify({ credential: token, name: "Galaxy S25" }),
    });
  return { start, link, gpair, token, post, res: await post(init.cookie ?? gpair) };
}

describe("phone Google sign-in through the relay", () => {
  it.each(["/pair", "/pair?g=1", "/api/phone/google/start"])("reuses the phone session for %s", async (path) => {
    const w = await world({ google: {} });
    const { res } = await googleSignIn(w);
    const cookie = res.headers["set-cookie"]![0]!.split(";")[0]!;
    const again = await viaRelay(w.r, path, { headers: { cookie } });
    if (path === "/pair") {
      expect(again.status).toBe(200);
    } else {
      expect(again.status).toBe(302);
      expect(again.headers.location).toBe("/");
    }
    expect(again.headers["set-cookie"]).toBeUndefined();
    expect(again.headers["cache-control"]).toBe("no-store");
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toHaveLength(1);
  });

  it("names the PC in Settings when a certificate error quotes either relay address", async () => {
    const w = await world({ google: {}, teamBase: "front.test" });
    const lastError = `certificate request failed: DNS problem for ${w.r.host} and ${w.r.identity.label}.front.test`;
    vi.spyOn(w.access, "status").mockReturnValue({ ...w.access.status(), lastError });
    const reply = JSON.parse((await w.local("/api/phone-relay/status")).body);
    expect(reply.host).toBe(w.r.host);
    expect(reply.lastError).toBe("certificate request failed: DNS problem for Desk PC and Desk PC");
  });

  it("sends the phone to the sign-in page and admits it with the normal phone cookie", async () => {
    const w = await world({ google: {} });
    expect((await viaRelay(w.r, "/api/phone/google/start", { method: "HEAD" })).status).toBe(204);
    const { start, link, res } = await googleSignIn(w);
    expect(`${link.origin}${link.pathname}`).toBe("https://wink.test/signin");
    expect(link.searchParams.get("pc")).toBe(w.r.identity.label);
    expect(start.headers["set-cookie"]?.[0]).toMatch(/^__Host-wink_gpair=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    expect(start.headers["cache-control"]).toBe("no-store");

    expect(res.status).toBe(200);
    const [phoneCookie, cleared] = res.headers["set-cookie"] ?? [];
    expect(phoneCookie).toMatch(/^__Host-wink_phone=wkd_[A-Za-z0-9_-]{43}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax$/);
    expect(cleared).toBe("__Host-wink_gpair=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
    expect(res.body).not.toContain("wkd_");
    const session = phoneCookie!.split(";")[0]!;
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(200);
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    expect(phones.map((phone) => phone.name)).toEqual(["Galaxy S25"]);
    expect(JSON.parse(readFileSync(join(w.r.dataDir, PHONES_FILE), "utf8")).phones[0].via).toBe("google");
  });

  it("ties the pairing receipt to the open code, never to a concurrent Google sign-in", async () => {
    const w = await world({ google: {} });
    const pairingRes = await w.local("/api/phone/pairing", { method: "POST" });
    expect(pairingRes.status).toBe(200);
    const pairing = JSON.parse(pairingRes.body) as { id: string; code: string; remainingMs: number };
    expect(pairing.remainingMs).toBeGreaterThan(0);
    expect(pairing.id).toBeTruthy();

    // Another phone signs in through Google while the numeric code is still open
    expect((await googleSignIn(w)).res.status).toBe(200);
    const afterGoogle = JSON.parse((await w.local("/api/phone/devices")).body) as { phones: { name: string }[]; paired: unknown };
    expect(afterGoogle.phones.map((phone) => phone.name)).toEqual(["Galaxy S25"]);
    expect(afterGoogle.paired).toBeNull();

    // Phone A then redeems the open pairing code
    expect((await redeem(w, pairing.code, { name: "iPhone" })).status).toBe(200);
    const afterCode = JSON.parse((await w.local("/api/phone/devices")).body) as { phones: { name: string }[]; paired: { id: string; phone: { name: string } } | null };
    expect(afterCode.phones.map((phone) => phone.name)).toEqual(["Galaxy S25", "iPhone"]);
    expect(afterCode.paired).toMatchObject({ id: pairing.id, phone: { name: "iPhone" } });
  });

  it("signs a phone in at the front door of a PC enrolled on an older base, and keeps its old name", async () => {
    const w = await world({ google: {}, teamBase: "front.test" });
    const door = hostFor(w.r.identity.label, "front.test");
    await vi.waitFor(() => viaRelay(w.r, "/api/health", { host: door }), { timeout: 5000 });
    const { link, res } = await googleSignIn(w, { host: door });
    expect(`${link.origin}${link.pathname}`).toBe("https://front.test/signin");
    expect(res.status).toBe(200);
    const session = res.headers["set-cookie"]![0]!.split(";")[0]!;
    expect((await viaRelay(w.r, "/api/bots", { host: door, headers: { cookie: session } })).status).toBe(200);
    expect((await viaRelay(w.r, "/api/phone/google/start")).headers.location).toMatch(/^https:\/\/wink\.test\/signin\?/);
    expect(w.access.status().host).toBe(w.r.host);
  });

  it("keeps the host and Google session across fresh PC instances and an updated build", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    const cookie = first.res.headers["set-cookie"]![0]!.split(";")[0]!;
    const before = readFileSync(join(w.r.dataDir, "phone-relay", "identity.pem"), "utf8");
    await w.access.stop();
    for (const build of ["restart", "updated build"]) {
      const access = new PhoneAccess({
        dataDir: w.r.dataDir,
        env: {},
        staticDir: null,
        config: () => w.config,
        saveEnabled: () => {},
        clock: w.clock,
        start: (options) => createPhoneRelay(options, { clock: new FakeClock(), env: {}, connector: w.r.relay.connector(), ctSource: null, acmeInsecureDirectories: true }),
        google: { webClientId: WEB_CLIENT, sub: () => OWNER, idToken: () => null, freshIdToken: async () => null, name: () => "Desk PC", keys: w.google.issuer.keys },
      });
      try {
        await access.start(async (req, res) => {
          const gate = await access.gate(req, res);
          if (!gate.handled) res.end(build);
        });
        await vi.waitFor(() => expect(access.status().state).toBe("connected"));
        expect(access.status().host).toBe(w.r.host);
        expect(readIdentity(w.r.dataDir)).toMatchObject({ kind: "ok", value: { pk: w.r.identity.pk, label: w.r.identity.label } });
        expect(readFileSync(join(w.r.dataDir, "phone-relay", "identity.pem"), "utf8")).toBe(before);
        expect(await viaRelay(w.r, "/", { headers: { cookie } })).toMatchObject({ status: 200, body: build });
        const paired = await viaRelay(w.r, "/pair?g=1", { headers: { cookie } });
        expect(paired).toMatchObject({ status: 302, headers: { location: "/" } });
        expect(paired.headers["set-cookie"]).toBeUndefined();
        expect(await viaRelay(w.r, "/api/bots")).toMatchObject({ status: 401 });
      } finally {
        await access.stop();
      }
    }
  });

  it("requires pairing after browser sign-out, PC removal, or navigation to another PC", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    const cookie = first.res.headers["set-cookie"]![0]!.split(";")[0]!;
    expect(await viaRelay(w.r, "/pair")).toMatchObject({ status: 200, body: "PAIR PAGE" });
    expect((await viaRelay(w.r, "/api/phone/google/start")).headers.location).toMatch(/^https:\/\/wink\.test\/signin\?/);
    const other = await world({ google: {} });
    expect((await viaRelay(other.r, "/pair?g=1", { headers: { cookie } })).status).toBe(200);
    expect((await viaRelay(other.r, "/api/bots", { headers: { cookie } })).status).toBe(401);
    const id = JSON.parse(first.res.body).phone.id;
    expect((await w.local(`/api/phone/devices/${id}`, { method: "DELETE" })).status).toBe(200);
    expect((await viaRelay(w.r, "/pair?g=1", { headers: { cookie } })).status).toBe(200);
    expect((await viaRelay(w.r, "/api/phone/google/start", { headers: { cookie } })).headers.location).toMatch(/^https:\/\/wink\.test\/signin\?/);
  });

  it("refuses another Google account, a Desktop token and another browser's cookie", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    expect(first.res.status).toBe(200);
    expect((await googleSignIn(w, { sub: "sub-stranger" })).res).toMatchObject({ status: 403, body: '{"error":"wrong-account"}' });
    expect((await googleSignIn(w, { aud: "desktop-client" })).res).toMatchObject({ status: 401, body: '{"error":"bad-audience"}' });
    const other = await viaRelay(w.r, "/api/phone/google/start");
    const otherCookie = String(other.headers["set-cookie"]?.[0]).split(";")[0]!;
    expect((await googleSignIn(w, { cookie: otherCookie })).res).toMatchObject({ status: 401, body: '{"error":"nonce-mismatch"}' });
    expect((await googleSignIn(w, { cookie: "" })).res).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    expect(phones).toHaveLength(1);
  });

  it("hides the Google button while this PC can't take a Google sign-in", async () => {
    for (const google of [{ sub: null }, { webClientId: null }, { listed: false }, undefined]) {
      const w = await world({ google });
      for (const method of ["HEAD", "GET"]) {
        const res = await viaRelay(w.r, "/api/phone/google/start", { method });
        expect(res.status, `${JSON.stringify(google)} ${method}`).toBe(409);
        expect(res.headers["set-cookie"]).toBeUndefined();
      }
    }
  });

  it("rejects a Google start when a relay request still reaches a disconnected PC", async () => {
    const w = await world({ google: {} });
    const connected = w.access.status();
    const status = vi.spyOn(w.access, "status");
    for (const state of ["reconnecting", "cert-error"] as const) {
      status.mockReturnValue({ ...connected, state });
      const res = await viaRelay(w.r, "/api/phone/google/start", { method: "HEAD" });
      expect(res.status).toBe(503);
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    status.mockRestore();
    expect((await viaRelay(w.r, "/api/phone/google/start", { method: "HEAD" })).status).toBe(204);
  });

  it("refuses a sign-in that finishes after this PC signed out of Google", async () => {
    const w = await world({ google: {} });
    const start = await viaRelay(w.r, "/api/phone/google/start");
    const link = new URL(String(start.headers.location));
    w.google.pc.sub = null;
    const token = w.google.issuer.token({ sub: OWNER, nonce: pairNonce(link.searchParams.get("pc")!, link.searchParams.get("m")!) });
    const res = await viaRelay(w.r, "/api/phone/google", {
      method: "POST",
      headers: { origin: w.origin, "content-type": "application/json", cookie: String(start.headers["set-cookie"]?.[0]).split(";")[0]! },
      body: JSON.stringify({ credential: token }),
    });
    expect(res.status).toBe(409);
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("needs this PC's exact Origin and lets a Google phone add and remove devices, never switch or set up the relay", async () => {
    const w = await world({ google: {} });
    const { token, gpair } = await googleSignIn(w, { cookie: "" });
    const plain = { "content-type": "application/json", cookie: gpair };
    for (const headers of [plain, { ...plain, origin: "https://wink.test" }, { ...plain, origin: "https://evil.example" }]) {
      const res = await viaRelay(w.r, "/api/phone/google", { method: "POST", headers, body: JSON.stringify({ credential: token }) });
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }
    const session = String((await googleSignIn(w)).res.headers["set-cookie"]?.[0]).split(";")[0]!;
    const other = await pairPhone(w);
    const call = (method: string, path: string, body?: JsonObject, origin = w.origin) => {
      const text = body && JSON.stringify(body);
      const length: Record<string, string> = text ? { "content-length": String(Buffer.byteLength(text)) } : {};
      return viaRelay(w.r, path, { method, headers: { cookie: session, origin, "content-type": "application/json", ...length }, body: text });
    };
    expect((await call("GET", "/api/phone-relay/status")).status).toBe(200);
    expect((await call("GET", "/api/phone-relay/code")).status).toBe(200);
    expect((await call("POST", "/api/phone/pairing", undefined, "https://evil.example")).status).toBe(403);
    const pairing = await call("POST", "/api/phone/pairing");
    expect(pairing.status).toBe(200);
    expect((await call("DELETE", "/api/phone/pairing", { id: (JSON.parse(pairing.body) as { id: string }).id })).status).toBe(200);
    const { phones } = JSON.parse((await call("GET", "/api/phone/devices")).body) as { phones: Array<{ id: string; name: string }> };
    expect(phones.map((phone) => phone.name).sort()).toEqual(["Galaxy S25", "Pixel"]);
    expect((await call("DELETE", `/api/phone/devices/${phones.find((phone) => phone.name === "Pixel")!.id}`)).status).toBe(200);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: other } })).status).toBe(401);
    for (const [method, path] of [["PUT", "/api/phone-relay"], ["POST", "/api/phone-relay/enroll"], ["POST", "/api/phone-relay/setup"], ["POST", "/api/phone-relay/google-enroll"], ["GET", "/api/phone/google/wait"], ["GET", "/api/phone/approvals"]]) {
      expect((await call(method!, path!, method === "GET" ? undefined : {})).status, `${method} ${path}`).toBe(404);
    }
    expect(w.reached).toEqual([]);
  });

  it("keeps the QR, code, pairing and phone list from a code-paired phone", async () => {
    const w = await world({ google: {} });
    await googleSignIn(w);
    const session = await pairPhone(w);
    const listed = async () => (JSON.parse((await w.local("/api/phone/devices")).body) as { phones: Array<{ id: string; name: string }> }).phones;
    const google = (await listed()).find((phone) => phone.name === "Galaxy S25")!;
    for (const [method, path] of [["GET", "/api/phone-relay/status"], ["GET", "/api/phone-relay/code"], ["POST", "/api/phone/pairing"], ["DELETE", "/api/phone/pairing"], ["GET", "/api/phone/devices"], ["DELETE", `/api/phone/devices/${google.id}`]]) {
      const res = await viaRelay(w.r, path!, { method, headers: { cookie: session, origin: w.origin, "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(await listed()).toHaveLength(2);
    expect(w.reached).toEqual([]);
  });

  it("lets a Google phone manage devices only while this PC is signed in to the account that admitted it", async () => {
    const w = await world({ google: {} });
    const session = String((await googleSignIn(w)).res.headers["set-cookie"]?.[0]).split(";")[0]!;
    const devices = async () => (await viaRelay(w.r, "/api/phone/devices", { headers: { cookie: session } })).status;
    expect(await devices()).toBe(200);
    w.google.pc.sub = "sub-next";
    expect(await devices()).toBe(404);
    w.google.pc.sub = null;
    expect(await devices()).toBe(404);
    w.google.pc.sub = OWNER;
    expect(await devices()).toBe(200);
    expect(w.reached).toEqual([]);
  });

  it("answers a Google phone removing itself, then ends its session", async () => {
    const w = await world({ google: {} });
    const { res } = await googleSignIn(w);
    const session = res.headers["set-cookie"]![0]!.split(";")[0]!;
    const id = JSON.parse(res.body).phone.id;
    const removed = await viaRelay(w.r, `/api/phone/devices/${id}`, { method: "DELETE", headers: { cookie: session, origin: w.origin } });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.body)).toEqual({ ok: true });
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(401);
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toEqual([]);
  });

  it("repeats a lost Google admission for the same cookie and credential", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    expect(first.res.status).toBe(200);
    const again = await first.post(first.gpair);
    expect(again.status).toBe(200);
    expect(again.body).toBe(first.res.body);
    expect(again.headers["set-cookie"]).toEqual(first.res.headers["set-cookie"]);
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toHaveLength(1);

    const other = await viaRelay(w.r, "/api/phone/google", {
      method: "POST",
      headers: { origin: w.origin, "content-type": "application/json", cookie: first.gpair },
      body: JSON.stringify({ credential: `${first.token}x`, name: "Galaxy S25" }),
    });
    const missing = await viaRelay(w.r, "/api/phone/google", {
      method: "POST",
      headers: { origin: w.origin, "content-type": "application/json" },
      body: JSON.stringify({ credential: first.token, name: "Galaxy S25" }),
    });
    const wrongCookie = await viaRelay(w.r, "/api/phone/google", {
      method: "POST",
      headers: { origin: w.origin, "content-type": "application/json", cookie: "__Host-wink_gpair=other-cookie" },
      body: JSON.stringify({ credential: first.token, name: "Galaxy S25" }),
    });
    expect(other).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
    expect(missing).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
    expect(wrongCookie).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toHaveLength(1);
  });

  it("stops replaying a Google admission once the challenge expires", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    expect((await first.post(first.gpair)).status).toBe(200);
    w.clock.jump(GPAIR_TTL_MS);
    expect(await first.post(first.gpair)).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
  });

  it("stops replaying a Google admission when this PC changes Google account", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    expect((await first.post(first.gpair)).status).toBe(200);
    const ready = w.r.relay.count("control:ready");
    w.google.pc.sub = "sub-next";
    w.access.googleChanged();
    await w.r.relay.until(() => w.r.relay.count("control:ready") > ready);
    await w.r.relay.until(() => w.r.relay.idleCount(w.r.identity.label) > 0);
    expect(await first.post(first.gpair)).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toHaveLength(1);
  });

  it("stops replaying a Google admission when this PC signs out", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    expect((await first.post(first.gpair)).status).toBe(200);
    const ready = w.r.relay.count("control:ready");
    w.google.pc.sub = null;
    w.access.googleChanged();
    await w.r.relay.until(() => w.r.relay.count("control:ready") > ready);
    await w.r.relay.until(() => w.r.relay.idleCount(w.r.identity.label) > 0);
    expect(await first.post(first.gpair)).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
  });

  it("stops replaying a Google admission when the phone is revoked", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    expect((await first.post(first.gpair)).status).toBe(200);
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    expect(phones).toHaveLength(1);
    expect((await w.local(`/api/phone/devices/${phones[0]!.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await first.post(first.gpair)).toMatchObject({ status: 401, body: '{"error":"no-challenge"}' });
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toHaveLength(0);
  });

  it("rate-limits a repeated Google admission before replaying it", async () => {
    const w = await world({ google: {} });
    const first = await googleSignIn(w);
    expect(first.res.status).toBe(200);
    for (let i = 0; i < 9; i++) {
      const res = await viaRelay(w.r, "/api/phone/google", {
        method: "POST",
        headers: { origin: w.origin, "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).not.toBe(429);
    }
    expect((await first.post(first.gpair)).status).toBe(429);
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toHaveLength(1);
  });

  it("reauthenticates once when this PC is renamed, and not while the relay is off", async () => {
    const w = await world({ google: {} });
    const before = w.r.relay.auths.length;
    w.access.nameChanged();
    await vi.waitFor(() => expect(w.r.relay.auths).toHaveLength(before + 1));

    let started = false;
    const off = new PhoneAccess({
      dataDir: w.r.dataDir,
      env: { ORBIT_RELAY: "0" },
      staticDir: null,
      config: () => ({ base: BASE, enabled: true }),
      saveEnabled: () => {},
      start: () => {
        started = true;
        return { status: () => ({ ...PHONE_RELAY_OFF }), stop: async () => {}, reauth: () => { started = true; } };
      },
    });
    await off.start((_req, res) => res.end());
    off.nameChanged();
    expect(started).toBe(false);
    await off.stop();

    const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
    const at = index.indexOf('if (method === "PUT" && path === "/api/devices/name")');
    const route = index.slice(at, index.indexOf("web push", at));
    expect(route.split(/\r?\n/).filter((line) => line.includes("phoneAccess."))).toEqual(["      phoneAccess.nameChanged();"]);
  });

  it("lets a removed phone back in with Google, since there is no Allow tap", async () => {
    const w = await world({ google: {} });
    const session = String((await googleSignIn(w)).res.headers["set-cookie"]?.[0]).split(";")[0]!;
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    expect((await w.local(`/api/phone/devices/${phones[0]!.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(401);
    expect((await googleSignIn(w)).res.status).toBe(200);
  });
});

describe("phone pairing through the relay", () => {
  it("serves the capitalized pair page with the same policy", async () => {
    const w = await world();
    const page = await viaRelay(w.r, "/Pair.html");
    expect(page).toMatchObject({ status: 200, body: "PAIR PAGE" });
    expect(page.headers["x-frame-options"]).toBe("DENY");
  });

  it("pairs with the QR token and sets a host-only phone cookie", async () => {
    const w = await world();
    const { url, code, token } = await mint(w);
    expect(url).toMatch(new RegExp(`^https://${w.r.host.replaceAll(".", "\\.")}/pair#k=wkp_[A-Za-z0-9_-]{43}$`));
    expect(code).toMatch(/^\d{6}$/);

    const page = await viaRelay(w.r, "/pair");
    expect(page).toMatchObject({ status: 200, body: "PAIR PAGE" });
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["referrer-policy"]).toBe("no-referrer");

    const paired = await redeem(w, token, { name: "Pixel 9" });
    expect(paired.status).toBe(200);
    const [cookie] = paired.headers["set-cookie"] ?? [];
    expect(cookie).toMatch(/^__Host-wink_phone=wkd_[A-Za-z0-9_-]{43}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax$/);
    expect(paired.body).not.toContain("wkd_");
    const session = cookie!.split(";")[0]!;

    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(200);
    expect(await viaRelay(w.r, "/", { headers: { cookie: session } })).toMatchObject({ status: 200, body: "APP SHELL" });
    expect((await viaRelay(w.r, "/api/bots")).status).toBe(401);
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    expect(phones.map((phone) => phone.name)).toEqual(["Pixel 9"]);
  });

  it("pairs an installed app with the 6 digit code", async () => {
    const w = await world();
    const { code } = await mint(w);
    const res = await redeem(w, code);
    expect(res.status).toBe(200);
    expect(res.headers["set-cookie"]?.[0]).toMatch(/^__Host-wink_phone=wkd_/);
  });

  it("refuses a code once the PC confirms its cancel, and keeps a newer code open", async () => {
    const w = await world();
    const stale = await mint(w);
    const { code: open } = await mint(w);
    expect((await w.local("/api/phone/pairing", { method: "DELETE", body: { id: stale.id } })).status).toBe(200);
    expect((await redeem(w, open)).status).toBe(200);
    const cancelled = await mint(w);
    expect((await w.local("/api/phone/pairing", { method: "DELETE" })).status).toBe(400);
    expect((await w.local("/api/phone/pairing", { method: "DELETE", body: { id: cancelled.id } })).status).toBe(200);
    const res = await redeem(w, cancelled.code);
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "no-pairing" });
  });

  it("refuses an expired QR at exactly two minutes", async () => {
    const w = await world();
    const { token } = await mint(w);
    w.clock.advance(PAIRING_TTL_MS);
    const res = await redeem(w, token);
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "no-pairing" });
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("burns the code on the fifth wrong guess", async () => {
    const w = await world();
    const { code } = await mint(w);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) expect((await redeem(w, wrong)).status).toBe(401);
    expect(JSON.parse((await redeem(w, wrong)).body)).toEqual({ error: "too-many-attempts" });
    expect((await redeem(w, code)).status).toBe(409);
  });

  it("replays a lost answer for the same request and issues one phone to a race", async () => {
    const w = await world();
    const first = await mint(w);
    const requestId = randomUUID();
    const a = await redeem(w, first.token, { requestId });
    const b = await redeem(w, first.token, { requestId });
    expect(a.status).toBe(200);
    expect(b.headers["set-cookie"]).toEqual(a.headers["set-cookie"]);

    const second = await mint(w);
    // The fake relay splices one waiting phone per idle channel, so race only as many as are parked.
    await w.r.relay.until(() => w.r.relay.idleCount(w.r.identity.label) >= 3);
    const race = await Promise.all(Array.from({ length: 3 }, () => redeem(w, second.code)));
    expect(race.map((res) => res.status).sort()).toEqual([200, 409, 409]);
    expect(JSON.parse((await w.local("/api/phone/devices")).body).phones).toHaveLength(2);
  });

  it("tells whose chat a code is for only to the phone it lets in", async () => {
    const w = await world();
    const { url, code, token } = await mint(w, "nova");
    expect(url).not.toContain("nova");
    const wrong = code === "000000" ? "111111" : "000000";
    expect((await redeem(w, wrong)).body).not.toContain("nova");
    const requestId = randomUUID();
    for (let i = 0; i < 2; i++) expect(JSON.parse((await redeem(w, token, { requestId })).body)).toMatchObject({ ok: true, bot: "nova" });
    await mint(w, "nova");
    const later = await mint(w, "mira");
    expect(JSON.parse((await redeem(w, later.code)).body).bot).toBe("mira");
    await mint(w, "nova");
    const settings = await mint(w);
    expect(JSON.parse((await redeem(w, settings.code)).body)).not.toHaveProperty("bot");
  });

  it("lets a phone that is in already use a chat's code and stay the same phone", async () => {
    const w = await world();
    const cookie = await pairPhone(w);
    const page = () => viaRelay(w.r, "/pair", { headers: { cookie } });
    await mint(w);
    expect(await page()).toMatchObject({ status: 200, body: "PAIR PAGE" });
    const { id, code } = await mint(w, "nova");
    expect(await page()).toMatchObject({ status: 200, body: "PAIR PAGE" });
    expect((await viaRelay(w.r, "/pair?g=1", { headers: { cookie } })).status).toBe(302);
    const again = await redeem(w, code, { headers: { cookie } });
    expect(JSON.parse(again.body)).toMatchObject({ ok: true, bot: "nova" });
    expect(again.headers["set-cookie"]).toBeUndefined();
    const { phones, paired } = JSON.parse((await w.local("/api/phone/devices")).body);
    expect(phones).toHaveLength(1);
    expect(paired).toMatchObject({ id, phone: { id: phones[0].id } });
    expect((await page()).status).toBe(200);
    await mint(w, "nova");
    w.clock.advance(PAIRING_TTL_MS);
    expect((await page()).status).toBe(200);
  });

  it("limits pairing by the relay's peer address, never by forwarded headers", async () => {
    const w = await world();
    w.r.relay.peer = "198.51.100.1";
    for (let i = 0; i < 10; i++) {
      const res = await redeem(w, "000000", { headers: { "x-forwarded-for": `192.0.2.${i}`, forwarded: `for=192.0.2.${i}` } });
      expect(res.status).not.toBe(429);
    }
    expect((await redeem(w, "000000", { headers: { "x-forwarded-for": "192.0.2.99" } })).status).toBe(429);
    for (const peer of ["198.51.100.2", "198.51.100.3"]) {
      w.r.relay.peer = peer;
      for (let i = 0; i < 10; i++) expect((await redeem(w, "000000")).status).not.toBe(429);
    }
    // 30 attempts a minute for the whole PC, whoever asks.
    w.r.relay.peer = "198.51.100.4";
    expect((await redeem(w, "000000")).status).toBe(429);
  });
});

describe("relay request gate", () => {
  it("rejects a spoofed Host and a missing or foreign Origin", async () => {
    const w = await world();
    const session = await pairPhone(w);
    for (const host of ["localhost", "127.0.0.1:8799", "home.tail1234.ts.net"]) {
      expect((await viaRelay(w.r, "/api/bots", { headers: { host, cookie: session } })).status).toBe(403);
    }
    expect((await viaRelay(w.r, "/api/bots", { method: "POST", headers: { cookie: session } })).status).toBe(403);
    for (const origin of ["https://evil.example", "http://127.0.0.1:8799", "null"]) {
      expect((await viaRelay(w.r, "/api/bots", { method: "POST", headers: { cookie: session, origin } })).status).toBe(403);
    }
    expect((await viaRelay(w.r, "/api/bots", { method: "POST", headers: { cookie: session, origin: w.origin } })).status).toBe(200);
  });

  it("ignores the boot token, the tailnet cookie and companion or forwarding headers", async () => {
    const w = await world();
    const res = await viaRelay(w.r, "/api/bots", {
      headers: {
        authorization: `Bearer ${COMMS}`,
        cookie: `orbit_remote=${REMOTE_KEY}; wink_phone=x`,
        "x-openmausbot-companion": "1",
        "x-forwarded-for": "127.0.0.1",
        "x-forwarded-host": "localhost",
        forwarded: "for=127.0.0.1;host=localhost",
        via: "1.1 tailscale",
      },
    });
    expect(res.status).toBe(401);
  });

  it("never lets a header or a phone cookie make local traffic look like a phone", async () => {
    const w = await world();
    const session = await pairPhone(w);
    expect((await w.local("/api/bots", { bearer: false, headers: { cookie: session } })).status).toBe(401);
    const fakeRelay = { via: "wink-relay", "x-wink-relay": "1", "x-relay-peer": "203.0.113.7" };
    expect((await w.local("/api/phone/pair", { method: "POST", body: { credential: "x" }, headers: fakeRelay })).status).toBe(404);
    expect((await w.local("/api/phone-relay/status", { headers: fakeRelay })).status).toBe(200);
  });

  it("hides local-only and management routes from a paired phone", async () => {
    const w = await world();
    const session = await pairPhone(w);
    const routes: Array<[string, string]> = [
      ["POST", "/api/mailbox"],
      ["GET", "/api/internal/agents"],
      ["PUT", "/api/internal/terminal-bridge"],
      ["GET", `/remote?key=${REMOTE_KEY}`],
      ["GET", "/api/remote-link"],
      ["POST", "/api/phone/pairing"],
      ["DELETE", "/api/phone/pairing"],
      ["GET", "/api/phone/devices"],
      ["DELETE", "/api/phone/devices/x"],
      ["GET", "/api/phone-relay/status"],
      ["PUT", "/api/phone-relay"],
      ["POST", "/api/phone-relay/enroll"],
      ["POST", "/api/phone-relay/google-enroll"],
    ];
    for (const [method, path] of routes) {
      const res = await viaRelay(w.r, path, {
        method,
        headers: { cookie: session, origin: w.origin, authorization: `Bearer ${COMMS}`, "x-openmausbot-mailbox": "secret" },
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(w.reached).toEqual([]);
  });

  it("refuses request targets that would break or bend URL parsing", async () => {
    const w = await world();
    for (const path of ["//", "/\\[", "/\\evil/api/internal/agents"]) {
      expect((await viaRelay(w.r, path)).status, path).toBe(400);
    }
    expect(w.reached).toEqual([]);
    expect((await viaRelay(w.r, "/api/health")).status).toBe(200);
  });

  it("says only ok on health and sends an unpaired phone to the pair page", async () => {
    const w = await world();
    expect(await viaRelay(w.r, "/api/health")).toMatchObject({ status: 200, body: '{"ok":true}' });
    for (const path of ["/", "/index.html", "/bots/abc"]) {
      const res = await viaRelay(w.r, path);
      expect(res.status, path).toBe(302);
      expect(res.headers.location).toBe("/pair");
    }
    expect(await viaRelay(w.r, "/assets/app.js")).toMatchObject({ status: 200, body: "APP JS" });
    expect((await viaRelay(w.r, "/manifest.json")).status).toBe(200);
  });

  it("serves linked files to the phone session only", async () => {
    const w = await world();
    const session = await pairPhone(w);
    const path = `/api/threads/t1/linked-file?path=${encodeURIComponent(join(w.linkedRoot, "clip.mp4"))}`;
    const ok = await viaRelay(w.r, path, { headers: { cookie: session } });
    expect(ok).toMatchObject({ status: 200, body: CLIP.toString() });
    const old = await viaRelay(w.r, path, { headers: { cookie: `orbit_remote=${REMOTE_KEY}`, authorization: `Bearer ${COMMS}` } });
    expect(old.status).toBe(401);
    expect(old.body).not.toContain(CLIP.toString());
  });

  it("lets a linked page load its own files with its grant and no phone cookie", async () => {
    const w = await world();
    const session = await pairPhone(w);
    const opened = await viaRelay(w.r, `/api/threads/t1/linked-file?path=${encodeURIComponent(join(w.linkedRoot, "page.html"))}`, { headers: { cookie: session } });
    expect(opened.status).toBe(302);
    const scope = String(opened.headers.location);
    // The sandboxed page sends no cookie, and its fonts send Origin: null.
    expect(await viaRelay(w.r, scope)).toMatchObject({ status: 200, body: "<p>page</p>" });
    const font = await viaRelay(w.r, `${scope}body.woff2`, { headers: { origin: "null" } });
    expect(font).toMatchObject({ status: 200, body: "font-bytes" });
    expect(font.headers["access-control-allow-origin"]).toBe("*");
    const forged = scope.replace(/[^/]+\/$/, "x/");
    expect((await viaRelay(w.r, `${forged}body.woff2`)).status).toBe(401);
    expect((await viaRelay(w.r, `${forged}body.woff2`, { headers: { origin: "null" } })).status).toBe(403);
    expect((await viaRelay(w.r, "/api/bots", { headers: { origin: "null", cookie: session } })).status).toBe(403);
  });

  it("drops a phone's push subscription when it is signed out", async () => {
    const w = await world();
    await pairPhone(w);
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    const keys = { p256dh: "BA", auth: "AA" };
    addPushSubscription(w.r.dataDir, { endpoint: "https://fcm.googleapis.com/fcm/send/phone", keys }, phones[0]!.id);
    addPushSubscription(w.r.dataDir, { endpoint: "https://fcm.googleapis.com/fcm/send/pc", keys });
    expect((await w.local(`/api/phone/devices/${phones[0]!.id}`, { method: "DELETE" })).status).toBe(200);
    expect(loadPushSubscriptions(w.r.dataDir).map((sub) => sub.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/pc"]);
  });

  it("ends a linked page's grant when its phone is signed out", async () => {
    const w = await world();
    const session = await pairPhone(w);
    const opened = await viaRelay(w.r, `/api/threads/t1/linked-file?path=${encodeURIComponent(join(w.linkedRoot, "page.html"))}`, { headers: { cookie: session } });
    const scope = String(opened.headers.location);
    expect((await viaRelay(w.r, `${scope}body.woff2`)).status).toBe(200);
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    expect((await w.local(`/api/phone/devices/${phones[0]!.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await viaRelay(w.r, `${scope}body.woff2`)).status).toBe(401);
    expect((await viaRelay(w.r, `${scope}body.woff2`, { headers: { origin: "null" } })).status).toBe(401);
  });

  it("applies the same rules to an upgrade request", async () => {
    const w = await world();
    const session = await pairPhone(w);
    const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
    expect((await viaRelay(w.r, "/api/bots", { headers: upgrade })).status).toBe(401);
    expect((await viaRelay(w.r, "/api/bots", { headers: { ...upgrade, host: "localhost", cookie: session } })).status).toBe(403);
    expect((await viaRelay(w.r, "/api/bots", { headers: { ...upgrade, cookie: session } })).status).toBe(200);
  });
});

describe("live terminal through the relay", () => {
  it("streams to a paired phone, takes its keys with this PC's Origin and ends the bridge stream when it goes", async () => {
    const bridge = await terminalBridge();
    const w = await world({ terminal: bridge.access });
    const session = await pairPhone(w);
    const stream = await streamViaRelay(w.r, "/api/bots/b1/terminal/live", { cookie: session });
    expect(stream.res.statusCode).toBe(200);
    expect(stream.res.headers["content-type"]).toBe("text/event-stream");
    expect(String((await once(stream.res, "data"))[0])).toContain('"kind":"snapshot"');
    expect(bridge.streams.size).toBe(1);
    const keys = await viaRelay(w.r, "/api/bots/b1/terminal/input", {
      method: "POST",
      headers: { cookie: session, origin: w.origin, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", generation: 1, data: "" }),
    });
    expect(keys.status).toBe(200);
    expect(bridge.keys).toEqual([{ sessionId: "s1", generation: 1, data: "" }]);
    stream.socket.destroy();
    await vi.waitFor(() => expect(bridge.streams.size).toBe(0));
  });

  it("holds the live routes to the phone cookie, Host and Origin and refuses a bot", async () => {
    const bridge = await terminalBridge();
    const w = await world({ terminal: bridge.access });
    const session = await pairPhone(w);
    const live = (headers: Record<string, string>) => viaRelay(w.r, "/api/bots/b1/terminal/live", { headers });
    const input = (headers: Record<string, string>) =>
      viaRelay(w.r, "/api/bots/b1/terminal/input", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ sessionId: "s1", generation: 1, data: "x" }) });
    expect((await live({})).status).toBe(401);
    expect((await live({ authorization: `Bearer ${COMMS}`, cookie: `orbit_remote=${REMOTE_KEY}` })).status).toBe(401);
    expect((await live({ cookie: session, host: "localhost" })).status).toBe(403);
    expect((await live({ cookie: session, authorization: BOT_BEARER })).status).toBe(403);
    expect((await input({ cookie: session })).status).toBe(403);
    expect((await input({ cookie: session, origin: "https://evil.example" })).status).toBe(403);
    expect((await input({ origin: w.origin })).status).toBe(401);
    expect((await input({ cookie: session, origin: w.origin, authorization: BOT_BEARER })).status).toBe(403);
    expect(bridge.streams.size).toBe(0);
    expect(bridge.keys).toEqual([]);
  });
});

describe("phone management", () => {
  it("revokes one phone, ending its live stream and nothing else", async () => {
    const w = await world();
    const a = await pairPhone(w, "A");
    const b = await pairPhone(w, "B");
    const streamA = await streamViaRelay(w.r, "/api/events", { cookie: a });
    const streamB = await streamViaRelay(w.r, "/api/events", { cookie: b });
    await once(streamA.res, "data");
    await once(streamB.res, "data");
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    const idA = phones.find((phone) => phone.name === "A")!.id;

    const closed = new Promise((resolve) => streamA.res.once("close", resolve));
    expect((await w.local(`/api/phone/devices/${idA}`, { method: "DELETE" })).status).toBe(200);
    await closed;
    const next = once(streamB.res, "data");
    w.broadcast("after-revoke");
    expect(String((await next)[0])).toContain("after-revoke");
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: a } })).status).toBe(401);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: b } })).status).toBe(200);
    expect((await w.local("/api/bots")).status).toBe(200);
    expect((await w.local(`/api/phone/devices/${idA}`, { method: "DELETE" })).status).toBe(404);
    streamB.socket.destroy();
  });

  it("signs a browser out of itself the way Remove does, keeping other phones", async () => {
    const w = await world();
    const a = await pairPhone(w, "A");
    const b = await pairPhone(w, "B");
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    const keys = { p256dh: "BA", auth: "AA" };
    addPushSubscription(w.r.dataDir, { endpoint: "https://fcm.googleapis.com/fcm/send/a", keys }, phones.find((phone) => phone.name === "A")!.id);
    addPushSubscription(w.r.dataDir, { endpoint: "https://fcm.googleapis.com/fcm/send/b", keys }, phones.find((phone) => phone.name === "B")!.id);
    const streamA = await streamViaRelay(w.r, "/api/events", { cookie: a });
    const streamB = await streamViaRelay(w.r, "/api/events", { cookie: b });
    await once(streamA.res, "data");
    await once(streamB.res, "data");

    const closed = new Promise((resolve) => streamA.res.once("close", resolve));
    const out = await viaRelay(w.r, "/api/phone/sign-out", { method: "POST", headers: { cookie: a, origin: w.origin } });
    expect(out.status).toBe(200);
    expect(out.headers["set-cookie"]).toEqual(["__Host-wink_phone=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"]);
    expect(out.headers["clear-site-data"]).toBe('"cache", "storage"');
    await closed;
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones.map((phone) => phone.name)).toEqual(["B"]);
    expect(loadPushSubscriptions(w.r.dataDir).map((sub) => sub.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/b"]);
    const refused = await viaRelay(w.r, "/api/bots", { headers: { cookie: a } });
    expect(refused.status).toBe(401);
    expect(JSON.parse(refused.body)).toEqual({ error: "unauthorized", code: "SIGNED_OUT" });
    expect((await viaRelay(w.r, "/", { headers: { cookie: a } })).headers.location).toBe("/pair");
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: b } })).status).toBe(200);
    expect((await viaRelay(w.r, "/api/phone/sign-out", { method: "POST", headers: { cookie: a, origin: w.origin } })).status).toBe(401);
    streamB.socket.destroy();
  });

  it("refuses sign-out without one live phone and leaves other subscriptions alone", async () => {
    const w = await world();
    const phone = await pairPhone(w);
    addPushSubscription(w.r.dataDir, { endpoint: "https://fcm.googleapis.com/fcm/send/old", keys: { p256dh: "BA", auth: "AA" } }, "old");
    for (const cookie of ["", "__Host-wink_phone=wkd_unknown", `${phone}; ${phone}`]) {
      const out = await viaRelay(w.r, "/api/phone/sign-out", { method: "POST", headers: { cookie, origin: w.origin } });
      expect(out.status).toBe(401);
      expect(JSON.parse(out.body)).toEqual({ error: "unauthorized", code: "SIGNED_OUT" });
      expect(out.headers["set-cookie"]).toBeUndefined();
      expect(out.headers["clear-site-data"]).toBeUndefined();
    }
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: phone } })).status).toBe(200);
    expect(loadPushSubscriptions(w.r.dataDir)).toHaveLength(1);
  });

  it("keeps a browser signed in when its sign-out can't be saved, and saves the retry", async () => {
    const w = await world();
    const session = await pairPhone(w, "Lost phone");
    const stream = await streamViaRelay(w.r, "/api/events", { cookie: session });
    await once(stream.res, "data");
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => {
      throw Object.assign(new Error("phone registry is busy"), { code: "EBUSY" });
    });
    const signOut = () => viaRelay(w.r, "/api/phone/sign-out", { method: "POST", headers: { cookie: session, origin: w.origin } });

    const failed = await signOut();
    expect(failed.status).toBe(500);
    expect(failed.headers["set-cookie"]).toBeUndefined();
    expect(failed.headers["clear-site-data"]).toBeUndefined();
    const live = once(stream.res, "data");
    w.broadcast('data: {"kind":"ping"}\n\n');
    await live;
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(200);
    expect(new PhoneDevices(w.r.dataDir).list().map((phone) => phone.name)).toEqual(["Lost phone"]);

    expect((await signOut()).status).toBe(200);
    expect(new PhoneDevices(w.r.dataDir).list()).toEqual([]);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(401);
    stream.socket.destroy();
  });

  it.each([
    ["registry", PHONES_FILE, 1, 500],
    ["push subscriptions", WEB_PUSH_SUBS_FILE, 0, 200],
  ])("keeps the push subscription when the %s write fails and only retries a live sign-out", async (_file, failing, paired, status) => {
    const w = await world();
    const session = await pairPhone(w, "Lost phone");
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    addPushSubscription(w.r.dataDir, { endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: { p256dh: "BA", auth: "AA" } }, phones[0]!.id);
    const write = atomic.writeFileAtomic;
    let busy = true;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      if (busy && path === join(w.r.dataDir, failing)) {
        busy = false;
        throw Object.assign(new Error("file is busy"), { code: "EBUSY" });
      }
      write(path, data, options);
    });
    const signOut = () => viaRelay(w.r, "/api/phone/sign-out", { method: "POST", headers: { cookie: session, origin: w.origin } });

    const first = await signOut();
    expect(first.status).toBe(status);
    // A saved sign-out still clears the browser, whatever the push write did.
    expect(first.headers["clear-site-data"]).toBe(paired ? undefined : '"cache", "storage"');
    expect(new PhoneDevices(w.r.dataDir).list()).toHaveLength(paired);
    expect(loadPushSubscriptions(w.r.dataDir)).toHaveLength(1);

    expect((await signOut()).status).toBe(paired ? 200 : 401);
    const devices = new PhoneDevices(w.r.dataDir);
    expect(devices.list()).toEqual([]);
    expect(loadPushSubscriptions(w.r.dataDir)).toHaveLength(paired ? 0 : 1);
    expect(removeSignedOutPushSubscriptions(w.r.dataDir, (id) => devices.paired(id))).toEqual([]);
  });

  it("takes sign-out only as this PC's own POST from a relay browser", async () => {
    const w = await world();
    const session = await pairPhone(w);
    expect((await viaRelay(w.r, "/api/phone/sign-out", { headers: { cookie: session } })).status).toBe(404);
    expect((await viaRelay(w.r, "/api/phone/sign-out", { method: "POST", headers: { cookie: session } })).status).toBe(403);
    expect((await viaRelay(w.r, "/api/phone/sign-out", { method: "POST", headers: { cookie: session, origin: "https://evil.test" } })).status).toBe(403);
    expect((await w.local("/api/phone/sign-out", { method: "POST" })).status).toBe(404);
    expect(phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones).toHaveLength(1);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(200);
  });

  it("lets no request through after a revoke that raced it", async () => {
    const w = await world();
    const session = await pairPhone(w, "A");
    const [phone] = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones;
    await w.r.relay.until(() => w.r.relay.idleCount(w.r.identity.label) >= 3);
    const racing = Array.from({ length: 2 }, () =>
      viaRelay(w.r, "/api/bots", { headers: { cookie: session } }).then(
        (res) => res.status,
        () => 0,
      ),
    );
    expect((await w.local(`/api/phone/devices/${phone!.id}`, { method: "DELETE" })).status).toBe(200);
    for (const status of await Promise.all(racing)) expect([0, 200, 401]).toContain(status);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: session } })).status).toBe(401);
  });

  it("keeps the tailnet cookie and the desktop token working, relay on or off", async () => {
    const w = await world();
    const tailnet = { cookie: `orbit_remote=${REMOTE_KEY}` };
    expect((await w.local("/api/bots", { bearer: false, headers: tailnet })).status).toBe(200);
    expect((await w.local("/api/bots")).status).toBe(200);
    await w.local("/api/phone-relay", { method: "PUT", body: { enabled: false } });
    expect((await w.local("/api/bots", { bearer: false, headers: tailnet })).status).toBe(200);
    expect((await w.local("/api/bots")).status).toBe(200);
    expect((await w.local("/api/bots", { bearer: false })).status).toBe(401);
  });

  it("keeps management on the PC's own token", async () => {
    const w = await world();
    const res = await w.local("/api/phone-relay/status", { bearer: false, headers: { cookie: `orbit_remote=${REMOTE_KEY}` } });
    expect(res.status).toBe(403);
    expect((await w.local("/api/phone/pairing", { method: "POST", bearer: false, headers: { cookie: `orbit_remote=${REMOTE_KEY}` } })).status).toBe(403);
  });

  it("takes its guest links back from the relay when it is turned off, and tells them again when on", async () => {
    const cafe = { name: "harbor-cafe", tag: "k7" };
    const w = await world({ links: () => [cafe] });
    await w.r.relay.until(() => w.r.relay.links.length === 1);
    expect(w.access.linkLabel()).toBe(w.r.identity.label);
    await w.local("/api/phone-relay", { method: "PUT", body: { enabled: false } });
    expect(w.r.relay.links).toEqual([[cafe], []]);
    expect(w.access.linkLabel()).toBeNull();
    await w.local("/api/phone-relay", { method: "PUT", body: { enabled: true } });
    await w.r.relay.until(() => w.r.relay.links.length === 3);
    expect(w.r.relay.links.at(-1)).toEqual([cafe]);
  });

  it("turns the relay off and on again from Settings", async () => {
    const w = await world();
    const off = await w.local("/api/phone-relay", { method: "PUT", body: { enabled: false } });
    expect(JSON.parse(off.body)).toMatchObject({ configured: true, enabled: false, state: "off" });
    await w.r.relay.until(() => !w.r.relay.hasControl(w.r.identity.label));
    expect((await w.local("/api/phone/pairing", { method: "POST" })).status).toBe(409);
    const back = w.statuses.next((s) => s.state === "connected");
    const on = await w.local("/api/phone-relay", { method: "PUT", body: { enabled: true } });
    expect(JSON.parse(on.body)).toMatchObject({ configured: true, enabled: true });
    await back;
    expect((await viaRelay(w.r, "/api/health")).status).toBe(200);
  });

  it("keeps keys, tickets and invites out of the status and enroll answers", async () => {
    const invite = `wki1.${"I".repeat(60)}.${"S".repeat(40)}`;
    const w = await world({
      config: { acmeAccounts: { "https://ca.example/d": { eab: { kid: "KID-SECRET", hmacKey: "HMAC-SECRET" } } } },
      enroll: async (value) => {
        throw new Error(`relay refused ${value}`);
      },
    });
    const status = await w.local("/api/phone-relay/status");
    expect(JSON.parse(status.body)).toMatchObject({ configured: true, enabled: true, state: "connected", host: w.r.host, problem: null });
    const { ticket } = z.object({ ticket: z.string() }).parse(JSON.parse(readFileSync(join(w.r.dataDir, "phone-relay", "ticket.json"), "utf8")));
    for (const secret of ["KID-SECRET", "HMAC-SECRET", ticket, "PRIVATE KEY", "wkt1."]) expect(status.body).not.toContain(secret);
    const enrolled = await w.local("/api/phone-relay/enroll", { method: "POST", body: { invite } });
    expect(enrolled.status).toBe(400);
    expect(enrolled.body).not.toContain("I".repeat(60));
    expect(enrolled.body).not.toContain("wki1.");
  });
});

describe("short code for the sign-in page", () => {
  const codeSchema = z.object({ code: z.string().nullable() });

  async function codeWorld(...codes: string[]) {
    const minted: string[] = [];
    const w: World = await world({
      mint: async () => {
        const code = codes.shift();
        if (!code) return null;
        minted.push(code);
        return { code, exp: w.clock.now() + ROOM_CODE_TTL_MS };
      },
    });
    const code = async () => codeSchema.parse(JSON.parse((await w.local("/api/phone-relay/code")).body)).code;
    const check = (value: string, origin = `https://${BASE}`) => viaRelay(w.r, `/api/phone/open-code?c=${value}`, { headers: { origin } });
    return { w, minted, code, check };
  }

  it("mints one like a room code, keeps it across calls and a PC restart, and swaps it with a day left", async () => {
    const { w, minted, code } = await codeWorld("ABCDEF", "GHJKLM");
    expect(await Promise.all([code(), code()])).toEqual(["ABCDEF", "ABCDEF"]);
    const again = new PhoneAccess({ dataDir: w.r.dataDir, env: {}, staticDir: null, config: () => w.config, saveEnabled: () => {}, clock: w.clock });
    vi.spyOn(again, "status").mockReturnValue(w.access.status());
    expect(await again.openCode()).toBe("ABCDEF");
    w.clock.advance(ROOM_CODE_TTL_MS - 24 * 60 * 60_000 + 1);
    expect(await code()).toBe("GHJKLM");
    expect(minted).toEqual(["ABCDEF", "GHJKLM"]);
  });

  it("keeps the held code when the relay fails a refresh", async () => {
    let fail = false;
    const w: World = await world({
      mint: async () => {
        if (fail) throw new Error("relay down");
        return { code: "ABCDEF", exp: w.clock.now() + ROOM_CODE_TTL_MS };
      },
    });
    const code = async () => codeSchema.parse(JSON.parse((await w.local("/api/phone-relay/code")).body)).code;
    expect(await code()).toBe("ABCDEF");
    fail = true;
    w.clock.advance(ROOM_CODE_TTL_MS - 24 * 60 * 60_000 + 1);
    expect(await code()).toBe("ABCDEF");
  });

  it("shows no code when the relay mints none, and keeps it from relay phones and other local callers", async () => {
    const { w, code } = await codeWorld();
    expect(await code()).toBeNull();
    expect((await w.local("/api/phone-relay/code", { bearer: false })).status).toBe(401);
    expect((await viaRelay(w.r, "/api/phone-relay/code", { headers: { origin: w.origin } })).status).toBe(404);
  });

  it("tells the sign-in page yes only for the live code, readable only by its own base", async () => {
    const { w, code, check } = await codeWorld("ABCDEF");
    expect((await check("ABCDEF")).status).toBe(404);
    await code();
    const yes = await check("abcdef");
    expect(yes.status).toBe(204);
    expect(yes.headers["access-control-allow-origin"]).toBe(`https://${BASE}`);
    expect((await check("ABCDEF", "https://evil.test")).headers["access-control-allow-origin"]).toBe(`https://${BASE}`);
    for (const wrong of ["GHJKLM", "ABCDE", ""]) {
      const no = await check(wrong);
      expect([no.status, no.headers["access-control-allow-origin"]]).toEqual([404, `https://${BASE}`]);
    }
    expect((await viaRelay(w.r, "/api/phone/open-code?c=ABCDEF", { method: "POST", headers: { origin: w.origin } })).status).toBe(404);
    w.clock.advance(ROOM_CODE_TTL_MS);
    expect((await check("ABCDEF")).status).toBe(404);
  });

  it("kills the code when phone access is turned off, and mints a new one once it is on again", async () => {
    const { w, minted, code, check } = await codeWorld("ABCDEF", "GHJKLM");
    await code();
    await w.local("/api/phone-relay", { method: "PUT", body: { enabled: false } });
    expect(await code()).toBeNull();
    const back = w.statuses.next((s) => s.state === "connected");
    await w.local("/api/phone-relay", { method: "PUT", body: { enabled: true } });
    await back;
    expect((await check("ABCDEF")).status).toBe(404);
    expect(await code()).toBe("GHJKLM");
    expect((await check("GHJKLM")).status).toBe(204);
    expect(minted).toEqual(["ABCDEF", "GHJKLM"]);
  });

  it("rate-limits the check per relay peer", async () => {
    const { code, check } = await codeWorld("ABCDEF");
    await code();
    for (let i = 0; i < 10; i++) expect((await check("GHJKLM")).status).toBe(404);
    expect((await check("ABCDEF")).status).toBe(429);
  });
});

describe("phone removal that fails to save", () => {
  const HOST = "abcdefghijklmnop.wink.test";

  function exchange(path: string, method = "GET") {
    const socket = new Socket();
    worlds.push(async () => {
      socket.destroy();
    });
    const req = new IncomingMessage(socket);
    req.url = path;
    req.method = method;
    req.headers = { host: HOST };
    req.rawHeaders = ["host", HOST];
    return { req, res: new ServerResponse(req), socket };
  }

  it("cuts the phone, refuses its cookie and succeeds on retry", async () => {
    const { dir, cleanup } = tempDataDir();
    worlds.push(async () => cleanup());
    const clock = new FakeClock();
    const phones = new PhoneDevices(dir, clock);
    const paired = phones.redeem(phones.openPairing().token, "Lost phone", undefined);
    if (!paired.ok) throw new Error(paired.error);
    const access = new PhoneAccess({
      dataDir: dir,
      env: {},
      staticDir: null,
      config: () => ({ base: "wink.test", enabled: true }),
      saveEnabled: () => {},
      clock,
      start: () => ({ status: () => ({ ...PHONE_RELAY_OFF, state: "connected", host: HOST }), stop: async () => {} }),
    });
    worlds.push(() => access.stop());
    await access.start(() => {});
    const cookie = phoneSetCookie(paired.token).split(";")[0];
    const phone = exchange("/api/events");
    phone.req.headers.cookie = cookie;
    markRelaySocket(phone.socket);
    expect(await access.gate(phone.req, phone.res)).toMatchObject({ handled: false, phone: { id: paired.phone.id } });
    expect(keepsRelayPlace(phone.socket)).toBe(true);

    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => {
      throw Object.assign(new Error("phone registry is busy"), { code: "EBUSY" });
    });
    const path = `/api/phone/devices/${paired.phone.id}`;
    const first = exchange(path, "DELETE");
    await expect(access.handle(first.req, first.res, path, "DELETE", true)).rejects.toThrow("phone registry is busy");
    expect(phone.socket.destroyed).toBe(true);

    const again = exchange("/api/events");
    again.req.headers.cookie = cookie;
    markRelaySocket(again.socket);
    expect(await access.gate(again.req, again.res)).toEqual({ handled: true });
    expect(again.res.statusCode).toBe(401);
    expect(keepsRelayPlace(again.socket)).toBe(false);

    const retry = exchange(path, "DELETE");
    expect(await access.handle(retry.req, retry.res, path, "DELETE", true)).toBe(true);
    expect(retry.res.statusCode).toBe(200);
    expect(new PhoneDevices(dir, clock).authenticate(paired.token)).toBeNull();
  });

  it("answers Remove of a Tailscale phone with success while nothing can be saved, and saves it once that works", async () => {
    const { dir, cleanup } = tempDataDir();
    worlds.push(async () => cleanup());
    const clock = new FakeClock();
    const onTailnetRemoved = vi.fn();
    const access = new PhoneAccess({ dataDir: dir, env: {}, staticDir: null, config: () => undefined, saveEnabled: () => {}, clock, onTailnetRemoved });
    expect(access.admitTailnet("iPhone", "wkt_made-up")).toBe(true);
    const id = access.tailnetPhone("wkt_made-up")!.id;
    addPushSubscription(dir, { endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: { p256dh: "BA", auth: "AA" } }, id);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const full = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    const path = `/api/phone/devices/${id}`;
    const remove = exchange(path, "DELETE");
    expect(await access.handle(remove.req, remove.res, path, "DELETE", true)).toBe(true);
    expect(remove.res.statusCode).toBe(200);
    expect(onTailnetRemoved).toHaveBeenCalledOnce();
    expect(access.tailnetPhone("wkt_made-up")).toBeNull();
    full.mockRestore();
    clock.advance(60_000);
    expect(new PhoneDevices(dir, clock).list()).toEqual([]);
  });

  it("ends a linked page's grant even when the sign-out write fails", async () => {
    const w = await world();
    const session = await pairPhone(w);
    const opened = await viaRelay(w.r, `/api/threads/t1/linked-file?path=${encodeURIComponent(join(w.linkedRoot, "page.html"))}`, { headers: { cookie: session } });
    const scope = String(opened.headers.location);
    const { phones } = phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body));
    vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => {
      throw Object.assign(new Error("phone registry is busy"), { code: "EBUSY" });
    });
    const path = `/api/phone/devices/${phones[0]!.id}`;
    const revoke = exchange(path, "DELETE");
    await expect(w.access.handle(revoke.req, revoke.res, path, "DELETE", true)).rejects.toThrow("phone registry is busy");
    expect((await viaRelay(w.r, `${scope}body.woff2`)).status).toBe(401);
  });
});

describe("dev boot", () => {
  it("loads the relay integration and the lazily loaded client under Node's own type stripping", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const files = [
      "server/phone-access.ts",
      "server/phone-auth.ts",
      "server/phone-devices.ts",
      "server/phone-relay/via.ts",
      "server/phone-relay/index.ts",
      "server/phone-relay/ingress.ts",
      "server/device-sync.ts",
      "server/config.ts",
    ];
    for (const file of files) {
      const href = pathToFileURL(join(root, file)).href;
      const run = await runTestNode(["--input-type=module", "-e", `await import(${JSON.stringify(href)});`]);
      expect(run.status, `${file}: ${run.stderr}`).toBe(0);
    }
  });
});

describe("no relay configured", () => {
  function idle(config: PhoneRelayConfig | undefined, env: NodeJS.ProcessEnv = {}) {
    const { dir, cleanup } = tempDataDir();
    worlds.push(async () => cleanup());
    let started = 0;
    const access = new PhoneAccess({
      dataDir: dir,
      env,
      staticDir: null,
      config: () => config,
      saveEnabled: () => {},
      start: () => {
        started++;
        throw new Error("must not start");
      },
    });
    return { dir, access, started: () => started };
  }

  async function ask(access: PhoneAccess, method: string, path: string) {
    const server = createServer(async (req, res) => {
      if (!(await access.handle(req, res, path, method, true))) send(res, 404, { error: "no route" });
    });
    const port = await listenLocal(server);
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
      return { status: res.status, body: await res.json() };
    } finally {
      server.close();
    }
  }

  it("starts nothing and writes nothing without a base, when disabled, or with ORBIT_RELAY=0", async () => {
    for (const [config, env, configured, enabled] of [
      [undefined, {}, false, false],
      [{ enabled: true }, {}, false, false],
      [{ base: "wink.test" }, {}, true, false],
      [{ base: "wink.test", enabled: true }, { ORBIT_RELAY: "0" }, false, false],
    ] as const) {
      const world = idle(config, env);
      await world.access.start(() => {});
      expect(world.started()).toBe(0);
      const status = await ask(world.access, "GET", "/api/phone-relay/status");
      expect(status.body).toMatchObject({ configured, enabled, state: "off", host: null });
      expect((await ask(world.access, "POST", "/api/phone/pairing")).status).toBe(409);
      expect(readdirSync(world.dir)).toEqual([]);
      await world.access.stop();
    }
  });

  it("reports the saved base in the one spelling the desktop checks", async () => {
    for (const [saved, base] of [["Relay.Example", "relay.example"], [" relay.example ", "relay.example"], ["relay.example.", "relay.example"], ["relay.xn--p1ai", "relay.xn--p1ai"], ["relay.рф", "relay.xn--p1ai"], ["relay.lab2", "relay.lab2"]]) {
      const world = idle({ base: saved });
      expect((await ask(world.access, "GET", "/api/phone-relay/status")).body).toMatchObject({ configured: true, base });
      expect(relayMode({ base: saved, enabled: true }, {})).toEqual({ kind: "on", base });
    }
  });

  it("keeps a saved base with a path, query or escape a domain error", () => {
    for (const saved of ["relay.example/", "relay.example/x", "relay.example?x", "relay.example#x", "relay.example\\", "relay.exa%41mple", "relay.рф/"]) {
      expect(relayMode({ base: saved, enabled: true }, {})).toEqual({ kind: "invalid", reason: "phoneRelay.base is not a domain name" });
    }
  });

  it("imports the relay client only once the relay is on", async () => {
    const { dir, cleanup } = tempDataDir();
    worlds.push(async () => cleanup());
    const clientLoads = async (config: PhoneRelayConfig) => {
      const script = `
        import { registerHooks } from "node:module";
        const loaded = [];
        registerHooks({ load: (url, context, next) => (loaded.push(url), next(url, context)) });
        const { PhoneAccess } = await import(${JSON.stringify(new URL("./phone-access.ts", import.meta.url).href)});
        const access = new PhoneAccess({
          dataDir: ${JSON.stringify(dir)},
          env: {},
          staticDir: null,
          config: () => (${JSON.stringify(config)}),
          saveEnabled() {},
          start: () => ({ status: () => ({}), stop: async () => {} }),
        });
        await access.start(() => {});
        await access.stop();
        console.log(JSON.stringify(loaded.filter((url) => /\\/phone-relay\\/(index|ingress)\\.ts$/.test(url))));
      `;
      const run = await runTestNode(["--input-type=module", "-e", script]);
      expect(run.status, run.stderr).toBe(0);
      return z.array(z.string()).parse(JSON.parse(run.stdout));
    };
    expect(await clientLoads({ enabled: true })).toEqual([]);
    expect(await clientLoads({ base: "wink.test", enabled: true })).toHaveLength(2);
  });
});

describe("setup codes", () => {
  /** A PC set up from a setup code, enrolling through the fake relay. */
  async function fresh(
    options: { enrolled?: boolean; env?: NodeJS.ProcessEnv; config?: PhoneRelayConfig; loadClient?: PhoneAccessOptions["loadClient"] } = {},
  ) {
    const r = await rig({ enroll: options.enrolled === true });
    const env = options.env ?? {};
    const config: PhoneRelayConfig = { ...(options.enrolled ? r.config : { acmeDirectories: r.config.acmeDirectories }), ...options.config };
    const saves: string[] = [];
    const statuses = new StatusLog();
    const access: PhoneAccess = new PhoneAccess({
      dataDir: r.dataDir,
      env,
      staticDir: null,
      config: () => config,
      saveEnabled: (enabled) => {
        config.enabled = enabled;
      },
      saveSetup: (base) => {
        saves.push(base);
        Object.assign(config, { base, enabled: true });
      },
      onChange: () => statuses.push(access.status()),
      start: (relayOptions) =>
        createPhoneRelay(relayOptions, { clock: new FakeClock(), env: {}, connector: r.relay.connector(), ctSource: null, acmeInsecureDirectories: true }),
      enroll: (enrollOptions) => enrollWith(enrollOptions, { https: { ca: r.relay.ca.certPem, port: r.relay.port, lookup: loopbackLookup }, env }),
      loadClient: options.loadClient,
    });
    await access.start(() => {});
    worlds.push(async () => {
      await access.stop();
      await r.close();
    });
    const call = async (method: string, path: string, body?: JsonObject) => {
      const server = createServer(async (req, res) => {
        if (!(await access.handle(req, res, path, method, true))) send(res, 404, { error: "no route" });
      });
      const port = await listenLocal(server);
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body) });
        return { status: res.status, body: z.record(z.string(), z.unknown()).parse(await res.json()) };
      } finally {
        server.close();
      }
    };
    const post = (path: string, body: JsonObject) => call("POST", path, body);
    const status = async () => (await call("GET", "/api/phone-relay/status")).body;
    return { r, access, config, saves, statuses, post, status, invite: () => mintInvite(r.relay.operatorKey) };
  }

  it("saves the base, turns access on and enrolls with the invite inside the code", async () => {
    const pc = await fresh();
    const connected = pc.statuses.until((s) => s.state === "connected");
    const res = await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, pc.invite()) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, configured: true, enabled: true, base: BASE });
    expect(pc.saves).toEqual([BASE]);
    expect(pc.config).toMatchObject({ base: BASE, enabled: true });
    expect(readTicket(pc.r.dataDir).kind).toBe("ok");
    await connected;
  });

  it("refuses a bad prefix, base or invite without writing config", async () => {
    const pc = await fresh();
    const invite = pc.invite();
    for (const [code, error] of [
      [`wkx1:${BASE}:${invite}`, "that is not a setup code"],
      [invite, "that is not a setup code"],
      [`wks1:localhost:${invite}`, "the setup code names an invalid relay address"],
      [`wks1:${BASE}:wkt1.abc.def`, "the setup code holds an invalid invite"],
      [`wks1:${BASE}:`, "the setup code holds an invalid invite"],
    ]) {
      const res = await pc.post("/api/phone-relay/setup", { code });
      expect(res, code).toEqual({ status: 400, body: { error } });
    }
    expect((await pc.post("/api/phone-relay/setup", {})).status).toBe(400);
    expect(pc.saves).toEqual([]);
    expect(pc.config.base).toBeUndefined();
    expect(readdirSync(pc.r.dataDir)).toEqual([]);
  });

  it("is refused when ORBIT_RELAY=0", async () => {
    const pc = await fresh({ env: { ORBIT_RELAY: "0" } });
    const res = await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, pc.invite()) });
    expect(res.status).toBe(409);
    expect(pc.saves).toEqual([]);
  });

  it("moves an enrolled PC to the base in a new code once that relay takes it", async () => {
    const pc = await fresh({ enrolled: true, config: { base: "old.example" } });
    const moved = pc.statuses.until((s) => s.state === "connected" && s.host?.endsWith(`.${BASE}`) === true);
    const res = await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, pc.invite()) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, enabled: true, base: BASE });
    expect(pc.saves).toEqual([BASE]);
    expect(readTicket(pc.r.dataDir).kind).toBe("ok");
    await moved;
  });

  it("keeps an enrolled PC where it is when the relay in a new code refuses it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pc = await fresh({ enrolled: true });
    const ticket = readTicket(pc.r.dataDir);
    const res = await pc.post("/api/phone-relay/setup", { code: buildSetupCode("other.example", pc.invite()) });
    expect(res.status).toBe(400);
    expect(pc.saves).toEqual([]);
    expect(pc.config.base).toBe(BASE);
    expect(readTicket(pc.r.dataDir)).toEqual(ticket);
  });

  it("keeps the saved base when the invite is refused, so a new code can follow", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pc = await fresh();
    const stale = mintInvite(generateKeyPairSync("ed25519").privateKey);
    const res = await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, stale) });
    expect(res).toEqual({ status: 400, body: { error: "enroll-failed" } });
    expect(pc.config).toMatchObject({ base: BASE, enabled: true });
    expect(readTicket(pc.r.dataDir).kind).toBe("missing");
    const again = await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, pc.invite()) });
    expect(again.status).toBe(200);
  });

  it("shows why the relay client failed to load and takes a setup code again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const problem = 'Dynamic require of "crypto" is not supported';
    let broken = true;
    const pc = await fresh({ config: { base: BASE, enabled: true }, loadClient: () => (broken ? Promise.reject(new Error(problem)) : loadRelayClient()) });
    expect(await pc.status()).toMatchObject({ configured: true, enabled: true, state: "off", lastError: problem, problem: null });
    expect(await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, pc.invite()) })).toEqual({ status: 400, body: { error: "enroll-failed" } });
    expect(logged).toHaveBeenCalledWith(`[phone-relay] enroll failed: ${problem}`);
    expect(logged).toHaveBeenCalledWith(`[phone-relay] start failed: ${problem}`);
    broken = false;
    const connected = pc.statuses.until((s) => s.state === "connected");
    expect((await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, pc.invite()) })).status).toBe(200);
    await connected;
  });

  it("answers a used or expired code by name and keeps the relay's own reason in the log", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const pc = await fresh();
    for (const [status, refusal, error] of [
      [409, "invite-used", "invite-used"],
      [403, "invite-expired", "invite-expired"],
      [403, "invite-invalid", "enroll-failed"],
    ] as const) {
      pc.r.relay.enrollAnswer = () => ({ status, body: JSON.stringify({ error: refusal }) });
      expect(await pc.post("/api/phone-relay/setup", { code: buildSetupCode(BASE, pc.invite()) })).toEqual({ status: 400, body: { error } });
      expect(logged).toHaveBeenLastCalledWith(`[phone-relay] enroll failed: relay refused enrollment (${status} ${refusal})`);
    }
    pc.r.relay.enrollAnswer = () => ({ status: 409, body: JSON.stringify({ error: "invite-used" }) });
    expect(await pc.post("/api/phone-relay/enroll", { invite: buildSetupCode(BASE, pc.invite()) })).toEqual({ status: 400, body: { error: "invite-used" } });
  });

  it("brings back a PC that a failed setup left on with no identity", async () => {
    const pc = await fresh({ config: { base: BASE, enabled: true } });
    expect(readdirSync(pc.r.dataDir)).toEqual([]);
    expect(await pc.status()).toMatchObject({ configured: true, enabled: true, state: "enrolling", lastError: null });
    const connected = pc.statuses.until((s) => s.state === "connected");
    expect((await pc.post("/api/phone-relay/enroll", { invite: buildSetupCode(BASE, pc.invite()) })).status).toBe(200);
    await connected;
  });

  it("takes a setup code for the same base in the invite field", async () => {
    const pc = await fresh();
    Object.assign(pc.config, { base: BASE, enabled: true });
    expect((await pc.post("/api/phone-relay/enroll", { invite: buildSetupCode("other.example", pc.invite()) })).body).toEqual({
      error: `this setup code is for other.example, but this PC uses ${BASE}`,
    });
    const res = await pc.post("/api/phone-relay/enroll", { invite: buildSetupCode(BASE, pc.invite()) });
    expect(res.status).toBe(200);
    expect(readTicket(pc.r.dataDir).kind).toBe("ok");
    expect(pc.saves).toEqual([]);
  });
});

describe("Google join", () => {
  /** A PC with no relay set up, signed in to Google, whose build names the team relay. */
  async function joiner(options: { teamBase?: string | null; sub?: string | null; enrolled?: boolean; config?: PhoneRelayConfig; port?: number; googleEnroll?: PhoneAccessOptions["googleEnroll"] } = {}) {
    const r = await rig({ enroll: options.enrolled === true });
    const issuer = new FakeGoogle();
    const config: PhoneRelayConfig = { ...(options.enrolled ? r.config : { acmeDirectories: r.config.acmeDirectories }), ...options.config };
    const saves: string[] = [];
    const statuses = new StatusLog();
    const sub = options.sub === undefined ? OWNER : options.sub;
    const google = { held: sub ? issuer.token({ sub }) : null };
    const fresh = vi.fn(async () => (sub ? issuer.token({ sub }) : null));
    const access: PhoneAccess = new PhoneAccess({
      dataDir: r.dataDir,
      env: {},
      staticDir: null,
      config: () => config,
      saveEnabled: (enabled) => {
        config.enabled = enabled;
      },
      saveSetup: (base) => {
        saves.push(base);
        Object.assign(config, { base, enabled: true });
      },
      teamBase: options.teamBase === undefined ? BASE : options.teamBase,
      onChange: () => statuses.push(access.status()),
      start: (relayOptions) =>
        createPhoneRelay(relayOptions, { clock: new FakeClock(), env: {}, connector: r.relay.connector(), ctSource: null, acmeInsecureDirectories: true }),
      enroll: (enrollOptions) => enrollWith(enrollOptions, { https: { ca: r.relay.ca.certPem, port: r.relay.port, lookup: loopbackLookup }, env: {} }),
      googleEnroll: options.googleEnroll ?? ((joinOptions) => enrollWithGoogle(joinOptions, { https: { ca: r.relay.ca.certPem, port: options.port ?? r.relay.port, lookup: loopbackLookup } })),
      google: { webClientId: WEB_CLIENT, sub: () => sub, idToken: () => google.held, freshIdToken: fresh, name: () => "Desk PC", keys: issuer.keys },
      liveSync: async (_req, res) => { res.writeHead(204).end(); },
    });
    await access.start((req, res) => access.gate(req, res));
    worlds.push(async () => {
      await access.stop();
      await r.close();
    });
    const call = async (method: string, path: string, body?: JsonObject, bearer = true) => {
      const server = createServer(async (req, res) => {
        if (!(await access.handle(req, res, path, method, bearer))) send(res, 404, { error: "no route" });
      });
      const port = await listenLocal(server);
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body && JSON.stringify(body) });
        return { status: res.status, body: z.record(z.string(), z.unknown()).parse(await res.json()) };
      } finally {
        server.close();
      }
    };
    const join = (bearer = true) => call("POST", "/api/phone-relay/google-enroll", {}, bearer);
    const status = async () => (await call("GET", "/api/phone-relay/status")).body;
    return { r, access, config, saves, statuses, issuer, google, fresh, call, join, status };
  }

  it("keeps a full local drive distinct from a full relay when turning on Devices", async () => {
    const pc = await joiner({ googleEnroll: async () => { throw Object.assign(new Error("write private path"), { code: "ENOSPC" }); } });
    expect(await pc.join()).toEqual({ status: 507, body: { error: "disk_full" } });
    expect(pc.saves).toEqual([]);
  });

  it("keeps one PC label when phone access takes over from live sync and hands it back", async () => {
    const pc = await joiner();
    pc.access.syncRelay.recheck(true, OWNER);
    await vi.waitFor(() => expect(pc.access.syncRelay.host()).toBeTruthy(), { timeout: 5_000 });
    const host = pc.access.syncRelay.host()!;
    expect(await pc.status()).toMatchObject({ state: "off", configured: false, enabled: false, host: null, joinable: true });
    expect(pc.saves).toEqual([]);
    expect(readTicket(pc.r.dataDir).kind).toBe("missing");
    expect((await viaRelay(pc.r, "/api/health", { host })).status).toBe(503);
    expect((await pc.join()).status).toBe(200);
    await pc.statuses.until((s) => s.state === "connected");
    expect(pc.access.syncRelay.host()).toBeNull();
    expect(pc.access.presenceHost()).toBe(host);
    expect((await viaRelay(pc.r, "/api/health", { host })).status).toBe(200);
    expect((await viaRelay(pc.r, "/api/live-sync/feed", { host })).status).toBe(204);
    expect((await pc.call("PUT", "/api/phone-relay", { enabled: false })).status).toBe(200);
    await vi.waitFor(() => expect(pc.access.syncRelay.host()).toBe(host), { timeout: 5_000 });
    expect(await pc.status()).toMatchObject({ state: "off", enabled: false, host: null });
    expect((await viaRelay(pc.r, "/api/health", { host })).status).toBe(503);
    expect((await viaRelay(pc.r, "/api/live-sync/feed", { host })).status).toBe(204);
    expect(pc.r.relay.googleEnrollBodies).toHaveLength(2);
  });

  it("joins the team relay with one click, then connects and lists this PC for its Google account", async () => {
    const pc = await joiner();
    expect(await pc.status()).toMatchObject({ configured: false, enabled: false, joinable: true });
    const connected = pc.statuses.until((s) => s.state === "connected");
    const res = await pc.join();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, enabled: true, base: BASE });
    expect(pc.saves).toEqual([BASE]);
    expect(readTicket(pc.r.dataDir).kind).toBe("ok");
    expect(readAccount(pc.r.dataDir).kind).toBe("ok");
    expect(pc.r.relay.enrollBodies).toEqual([]);
    expect(JSON.parse(pc.r.relay.googleEnrollBodies[0]!)).toMatchObject({ idToken: pc.google.held });
    expect(pc.fresh).not.toHaveBeenCalled();
    await connected;
  });

  it.each([
    [503, { error: "full", retryAfter: 3600 }],
    [403, { error: "account-full" }],
  ])("says the relay is full and saves nothing when it answers %i", async (code, answer) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pc = await joiner();
    pc.r.relay.googleEnrollAnswer = () => ({ status: code, body: JSON.stringify(answer) });
    expect(await pc.join()).toEqual({ status: 409, body: { error: "relay-full" } });
    expect(pc.saves).toEqual([]);
    expect(pc.config.base).toBeUndefined();
    expect(readTicket(pc.r.dataDir).kind).toBe("missing");
    expect(await pc.status()).toMatchObject({ configured: false, joinable: true });
  });

  it("calls an old relay without the Google route, or one that is offline, unavailable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const old = await joiner();
    old.r.relay.offerGoogle = false;
    expect(await old.join()).toEqual({ status: 409, body: { error: "relay-unavailable" } });
    expect(old.saves).toEqual([]);
    const dead = createServer();
    const port = await listenLocal(dead);
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    const offline = await joiner({ port });
    expect(await offline.join()).toEqual({ status: 409, body: { error: "relay-unavailable" } });
    expect(offline.saves).toEqual([]);
    expect(readTicket(offline.r.dataDir).kind).toBe("missing");
  });

  it("refreshes a held Google token the relay would call stale", async () => {
    const pc = await joiner();
    pc.google.held = pc.issuer.token({ sub: OWNER }, Date.now() - 11 * 60_000);
    const res = await pc.join();
    expect(res.status).toBe(200);
    expect(pc.fresh).toHaveBeenCalledTimes(1);
    expect(JSON.parse(pc.r.relay.googleEnrollBodies[0]!).idToken).not.toBe(pc.google.held);
  });

  it("asks a signed-out PC to sign in and sends nothing", async () => {
    const pc = await joiner({ sub: null });
    expect(await pc.join()).toEqual({ status: 409, body: { error: "signed-out" } });
    expect(pc.r.relay.googleEnrollBodies).toEqual([]);
    expect(readdirSync(pc.r.dataDir)).toEqual([]);
  });

  it("keeps the Google join on the PC's own token", async () => {
    const pc = await joiner();
    expect(await pc.join(false)).toEqual({ status: 403, body: { error: "manage phone access on this PC" } });
    expect(pc.r.relay.googleEnrollBodies).toEqual([]);
  });

  it.each([["another relay", "other.example"], ["the team relay", BASE]])("refuses a PC that holds a ticket for %s, naming it", async (_, teamBase) => {
    const pc = await joiner({ enrolled: true, teamBase });
    expect(await pc.join()).toEqual({ status: 409, body: { error: `this PC already uses the relay at ${BASE}` } });
    expect(pc.r.relay.googleEnrollBodies).toEqual([]);
  });

  it("leaves a build with no team relay on the Tailscale path: not joinable, nothing written, nothing sent", async () => {
    const pc = await joiner({ teamBase: null });
    expect(await pc.status()).toMatchObject({ configured: false, enabled: false, joinable: false, state: "off" });
    expect(await pc.join()).toEqual({ status: 409, body: { error: "relay-unavailable" } });
    expect(pc.r.relay.log).toEqual([]);
    expect(readdirSync(pc.r.dataDir)).toEqual([]);
  });

  it("keeps the setup code path on its own invite and base when a team relay exists", async () => {
    const pc = await joiner({ teamBase: "team.example" });
    const connected = pc.statuses.until((s) => s.state === "connected");
    const res = await pc.call("POST", "/api/phone-relay/setup", { code: buildSetupCode(BASE, mintInvite(pc.r.relay.operatorKey)) });
    expect(res.status).toBe(200);
    expect(pc.saves).toEqual([BASE]);
    expect(pc.r.relay.enrollBodies).toHaveLength(1);
    expect(pc.r.relay.googleEnrollBodies).toEqual([]);
    await connected;
  });
});

/** The Wink app's half of a relay sign-in: a key pair whose private half it keeps, and its loopback port. */
function appKeys(port = 51234) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, key: publicKey.export({ format: "jwk" }).x!, port };
}

type AppKeys = ReturnType<typeof appKeys>;

/** The browser's Google sign-in for the app, as pair.html runs it after `/pair?g=1&app=<key>&port=<port>`. */
async function appSignIn(w: World, init: { app: AppKeys; sub?: string; cookie?: string }) {
  const start = await viaRelay(w.r, `/api/phone/google/start?app=${init.app.key}&port=${init.app.port}`, { headers: init.cookie ? { cookie: init.cookie } : {} });
  expect(start.status).toBe(302);
  const link = new URL(String(start.headers.location));
  const gpair = String(start.headers["set-cookie"]?.[0]).split(";")[0]!;
  const token = w.google.issuer.token({ sub: init.sub ?? OWNER, nonce: pairNonce(link.searchParams.get("pc")!, link.searchParams.get("m")!), aud: WEB_CLIENT });
  const post = () =>
    viaRelay(w.r, "/api/phone/google", {
      method: "POST",
      headers: { origin: w.origin, "content-type": "application/json", cookie: [gpair, init.cookie].filter(Boolean).join("; ") },
      body: JSON.stringify({ credential: token, name: "Windows PC" }),
    });
  const res = await post();
  const code: string = res.status === 200 ? JSON.parse(res.body).app.code : "";
  return { start, link, gpair, post, res, code };
}

/** The app's claim of `code`, signed with `app`'s key for `host`. */
function claimBody(w: World, app: AppKeys, code: string, init: { nonce?: string; host?: string } = {}) {
  const nonce = init.nonce ?? randomBytes(16).toString("base64url");
  const proof = sign(null, Buffer.from(appClaimMessage(init.host ?? new URL(w.origin).host, code, nonce)), app.privateKey).toString("base64url");
  return JSON.stringify({ code, nonce, proof, name: "Laptop" });
}

function claim(w: World, body: string, headers: Record<string, string> = {}) {
  return viaRelay(w.r, "/api/phone/app-claim", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
}

const phoneCount = async (w: World) => phonesSchema.parse(JSON.parse((await w.local("/api/phone/devices")).body)).phones.length;

describe("Wink app window sign-in through the browser", () => {
  it("hands one browser Google sign-in to the app holding the key, once", async () => {
    const w = await world({ google: {} });
    expect((await viaRelay(w.r, "/api/phone/app-claim", { method: "HEAD" })).status).toBe(204);
    const app = appKeys();
    const first = await appSignIn(w, { app });
    const { link, res, code } = first;
    expect(res.status).toBe(200);
    // The code goes only to this browser, for the app's loopback.
    expect(JSON.parse(res.body)).toEqual({ ok: true, app: { port: app.port, code } });
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.href).not.toContain(code);
    // The browser gets no session of its own: only the gpair cookie is cleared.
    expect(res.headers["set-cookie"]).toEqual(["__Host-wink_gpair=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"]);
    expect(await phoneCount(w)).toBe(0);

    const claimed = await claim(w, claimBody(w, app, code));
    expect(claimed.status).toBe(200);
    expect(claimed.headers["cache-control"]).toBe("no-store");
    const body = z.object({ ok: z.literal(true), phone: z.object({ id: z.string(), name: z.string() }), token: z.string().regex(/^wkd_[A-Za-z0-9_-]{43}$/) }).parse(JSON.parse(claimed.body));
    expect(body.phone.name).toBe("Laptop");
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: `__Host-wink_phone=${body.token}` } })).status).toBe(200);
    expect(JSON.parse(readFileSync(join(w.r.dataDir, PHONES_FILE), "utf8")).phones[0].via).toBe("google");

    // Single issuance: the browser's repeated POST brings back the same code, and a repeat claim the same phone.
    expect(JSON.parse((await first.post()).body)).toEqual({ ok: true, app: { port: app.port, code } });
    expect(JSON.parse((await claim(w, claimBody(w, app, code))).body)).toEqual(body);
    expect(await phoneCount(w)).toBe(1);
  });

  it("answers a claim whose reply was lost with the same phone, while its key, nonce, phone and time hold", async () => {
    const w = await world({ google: {} });
    const app = appKeys();
    const { code } = await appSignIn(w, { app });
    const sent = claimBody(w, app, code);
    const first = await claim(w, sent);
    expect(first.status).toBe(200);
    // The same body again is a replay: its nonce is spent.
    expect((await claim(w, sent)).status).toBe(404);
    const again = await claim(w, claimBody(w, app, code));
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body)).toEqual(JSON.parse(first.body));
    expect((await claim(w, claimBody(w, appKeys(), code))).status).toBe(404);
    expect(await phoneCount(w)).toBe(1);
    // Signing that phone out ends it.
    expect((await w.local(`/api/phone/devices/${JSON.parse(first.body).phone.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await claim(w, claimBody(w, app, code))).status).toBe(404);
    expect(await phoneCount(w)).toBe(0);

    const late = await appSignIn(w, { app });
    expect((await claim(w, claimBody(w, app, late.code))).status).toBe(200);
    w.clock.jump(HANDOFF_TTL_MS);
    expect((await claim(w, claimBody(w, app, late.code))).status).toBe(404);
  });

  it("issues nothing for a sign-in link someone else made, though the owner finishes Google", async () => {
    const w = await world({ google: {} });
    // The link maker picks the key and the port; the owner's browser takes the code to its own PC's loopback.
    const maker = appKeys(40000);
    const owner = await appSignIn(w, { app: maker });
    expect(owner.res.status).toBe(200);
    // Without that code the maker's own key claims nothing, whatever code it tries.
    for (const guess of [randomBytes(32).toString("base64url"), maker.key]) expect((await claim(w, claimBody(w, maker, guess))).status).toBe(404);
    // The owner's own Wink, which may get that code, signs with another key.
    const mine = appKeys(40000);
    expect((await claim(w, claimBody(w, mine, owner.code))).status).toBe(404);
    expect(await phoneCount(w)).toBe(0);
  });

  it("refuses another Google account, another key or host, a reused nonce, and a late claim", async () => {
    const w = await world({ google: {} });
    const stranger = appKeys();
    expect((await appSignIn(w, { app: stranger, sub: "sub-stranger" })).res).toMatchObject({ status: 403, body: '{"error":"wrong-account"}' });

    const app = appKeys();
    const { code } = await appSignIn(w, { app });
    expect((await claim(w, claimBody(w, appKeys(), code))).status).toBe(404);
    expect((await claim(w, claimBody(w, app, code, { host: `other.${BASE}` }))).status).toBe(404);
    const forged = JSON.parse(claimBody(w, app, code));
    expect((await claim(w, JSON.stringify({ ...forged, nonce: randomBytes(16).toString("base64url") }))).status).toBe(404);
    w.clock.jump(HANDOFF_TTL_MS);
    expect((await claim(w, claimBody(w, app, code))).status).toBe(404);

    const changed = appKeys();
    const later = await appSignIn(w, { app: changed });
    w.google.pc.sub = "sub-next";
    expect((await claim(w, claimBody(w, changed, later.code))).status).toBe(404);
    expect(await phoneCount(w)).toBe(0);
  });

  it("takes the claim only as a same-origin or Origin-less POST, and says not ready without Google", async () => {
    const w = await world({ google: {} });
    const app = appKeys();
    const { code } = await appSignIn(w, { app });
    expect((await claim(w, claimBody(w, app, code), { origin: "https://evil.example" })).status).toBe(403);
    expect((await viaRelay(w.r, `/api/phone/app-claim?code=${code}`)).status).toBe(404);
    expect((await claim(w, JSON.stringify({ code: "short", nonce: "n", proof: "p" }))).status).toBe(400);
    expect((await claim(w, JSON.stringify({ code }))).status).toBe(400);
    expect((await claim(w, claimBody(w, app, code), { origin: w.origin })).status).toBe(200);
    for (const google of [{ sub: null }, { webClientId: null }, undefined]) {
      const off = await world({ google });
      expect((await viaRelay(off.r, "/api/phone/app-claim", { method: "HEAD" })).status, JSON.stringify(google)).toBe(409);
    }
  });

  it("treats a start without both the key and the port as the browser's own sign-in", async () => {
    const w = await world({ google: {} });
    const app = appKeys();
    for (const query of [`app=${app.key}`, `app=${app.key}&port=0`, `app=${app.key}&port=70000`, "port=51234"]) {
      const start = await viaRelay(w.r, `/api/phone/google/start?${query}`);
      const link = new URL(String(start.headers.location));
      const token = w.google.issuer.token({ sub: OWNER, nonce: pairNonce(link.searchParams.get("pc")!, link.searchParams.get("m")!), aud: WEB_CLIENT });
      const res = await viaRelay(w.r, "/api/phone/google", {
        method: "POST",
        headers: { origin: w.origin, "content-type": "application/json", cookie: String(start.headers["set-cookie"]?.[0]).split(";")[0]! },
        body: JSON.stringify({ credential: token, name: "Windows PC" }),
      });
      expect(JSON.parse(res.body).app, query).toBeUndefined();
    }
  });

  it("a browser already signed in still goes through Google for the app, and keeps its own session", async () => {
    const w = await world({ google: {} });
    const browser = (await googleSignIn(w)).res.headers["set-cookie"]![0]!.split(";")[0]!;
    const app = appKeys();
    expect(await viaRelay(w.r, `/pair?g=1&app=${app.key}&port=${app.port}`, { headers: { cookie: browser } })).toMatchObject({ status: 200, body: "PAIR PAGE" });
    expect((await viaRelay(w.r, `/api/phone/google/start?app=${app.key}&port=${app.port}`, { method: "HEAD", headers: { cookie: browser } })).status).toBe(204);
    const { res, code } = await appSignIn(w, { app, cookie: browser });
    expect(res.status).toBe(200);
    expect((await claim(w, claimBody(w, app, code))).status).toBe(200);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: browser } })).status).toBe(200);
    expect((await viaRelay(w.r, "/pair?g=1", { headers: { cookie: browser } })).headers.location).toBe("/");
  });

  it("keeps an app challenge's Google return on the pair page", async () => {
    const w = await world({ google: {} });
    const browser = (await googleSignIn(w)).res.headers["set-cookie"]![0]!.split(";")[0]!;
    const app = appKeys();
    const start = await viaRelay(w.r, `/api/phone/google/start?app=${app.key}&port=${app.port}`, { headers: { cookie: browser } });
    const gpair = String(start.headers["set-cookie"]?.[0]).split(";")[0]!;
    expect(await viaRelay(w.r, "/pair", { headers: { cookie: `${browser}; ${gpair}` } })).toMatchObject({ status: 200, body: "PAIR PAGE" });
  });
});

/** The real Wink half from electron/device-window.cjs, talking to `w`'s PC over the relay; `browse` plays the browser. */
function realApp(w: World, browse: (link: URL) => Promise<void>, loss?: "response" | "body") {
  const { relayHandOff } = createRequire(import.meta.url)("../electron/device-window.cjs");
  const sent: string[] = [];
  const cookies: string[] = [];
  const result: Promise<string> = relayHandOff(w.origin, {
    request: async (url: URL, init: { method: string; headers?: Record<string, string>; body?: string }) => {
      if (init.body) sent.push(init.body);
      const reply = await viaRelay(w.r, url.pathname, { method: init.method, headers: init.headers, body: init.body });
      if (reply.status === 200 && loss) {
        const lost = loss;
        loss = undefined;
        if (lost === "response") throw new TypeError("reply lost");
        const body = new ReadableStream({ start: (stream) => stream.error(new TypeError("connection closed")) });
        return new Response(body, { status: reply.status });
      }
      return new Response([204, 304].includes(reply.status) || !reply.body ? null : reply.body, { status: reply.status });
    },
    openExternal: async (href: string) => {
      sent.push(href);
      void browse(new URL(href));
    },
    setCookie: async (cookie: { value: string }) => void cookies.push(cookie.value),
    name: "Laptop",
    wait: (ms: number) => (ms > 60_000 ? new Promise(() => {}) : Promise.resolve()),
  });
  return { result, sent, cookies };
}

/** Every value in `seen` tried on its own at the claim: bodies as sent, and each URL value as a code. */
async function claimsAlone(w: World, seen: string[]) {
  const answers: number[] = [];
  for (const value of seen) {
    if (value.startsWith("{")) answers.push((await claim(w, value)).status);
    else for (const part of new URL(value).searchParams.values()) answers.push((await claim(w, JSON.stringify({ code: part, nonce: randomBytes(16).toString("base64url"), proof: "A".repeat(86) }))).status);
  }
  return answers;
}

describe("the Wink app's own hand-off against this PC", () => {
  it("signs in once, and nothing the app sends or the browser carries claims on its own", async () => {
    const w = await world({ google: {} });
    const seen: string[] = [];
    let beforeClaim: number[] = [];
    const app = realApp(w, async (link) => {
      const { code } = await appSignIn(w, { app: { key: link.searchParams.get("app")!, port: Number(link.searchParams.get("port")) } as AppKeys });
      const back = `http://127.0.0.1:${link.searchParams.get("port")}/?code=${code}`;
      seen.push(link.href, back);
      // Someone who saw the link and the code before the app claims gets nothing.
      beforeClaim = await claimsAlone(w, seen);
      await fetch(back);
    });
    expect(await app.result).toBe("signed-in");
    expect(beforeClaim.length).toBeGreaterThan(0);
    expect(beforeClaim.every((status) => status !== 200)).toBe(true);
    expect(app.cookies).toHaveLength(1);
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: `__Host-wink_phone=${app.cookies[0]}` } })).status).toBe(200);
    // After it, the claim body the app sent and every URL value claim nothing more either.
    const after = await claimsAlone(w, [...app.sent, ...seen]);
    expect(after.every((status) => status !== 200)).toBe(true);
    expect(await phoneCount(w)).toBe(1);
  });

  it.each(["response", "body"] as const)("recovers a claim whose %s was lost: signed in, one phone", async (loss) => {
    const w = await world({ google: {} });
    const app = realApp(w, async (link) => {
      const { code } = await appSignIn(w, { app: { key: link.searchParams.get("app")!, port: Number(link.searchParams.get("port")) } as AppKeys });
      await fetch(`http://127.0.0.1:${link.searchParams.get("port")}/?code=${code}`);
    }, loss);
    const result = await app.result;
    expect({
      result,
      claims: app.sent.filter((value) => value.startsWith("{")).length,
      cookies: app.cookies.length,
      phones: await phoneCount(w),
    }).toEqual({ result: "signed-in", claims: 2, cookies: 1, phones: 1 });
    expect((await viaRelay(w.r, "/api/bots", { headers: { cookie: `__Host-wink_phone=${app.cookies[0]}` } })).status).toBe(200);
  });

  it("a link someone else made, opened while this Wink waits, signs in nobody", async () => {
    const w = await world({ google: {} });
    const maker = appKeys();
    let code = "";
    const app = realApp(w, async (link) => {
      // The owner's browser opens the maker's link, even one aimed at this Wink's own port.
      const port = Number(link.searchParams.get("port"));
      ({ code } = await appSignIn(w, { app: { ...maker, port } }));
      await fetch(`http://127.0.0.1:${port}/?code=${code}`);
    });
    expect(await app.result).toBe("refused");
    expect(app.cookies).toEqual([]);
    for (const guess of [randomBytes(32).toString("base64url"), maker.key]) expect((await claim(w, claimBody(w, maker, guess))).status).toBe(404);
    expect(await phoneCount(w)).toBe(0);
  });
});
