import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildSetupCode, PHONE_RELAY_OFF } from "../../shared/relay-protocol.ts";
import { pickerDevices, type DeviceListItem } from "../device-sync.ts";
import { PhoneAccess, type PhoneAccessOptions } from "../phone-access.ts";
import { wakeClock } from "../pc-wake.ts";
import { relayVerdict } from "../phone-auth.ts";
import { FakeClock } from "../phone-relay/testing/fake-clock.ts";
import { phoneRequest } from "../phone-relay/testing/harness.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_FEED_PATH } from "./auth.ts";
import { relayPc } from "./testing/relay.ts";
import { createLiveSyncWire, defaultPeerUrls, isLiveSyncPath, type LiveSyncStore, type LiveSyncWire, type LiveSyncWireHost } from "./wire.ts";

const roots: string[] = [];
const wires: LiveSyncWire[] = [];
const servers: Server[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(wires.splice(0).map((wire) => wire.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

const store: LiveSyncStore = {
  writerId: "1a000000-0000-4000-8000-000000000000",
  localPackets: () => null,
  missingPackets: () => null,
  progress: () => [],
  ingestLivePackets: async () => ({ applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected: 0, staged: 0, duplicates: 0, deferred: false }),
};

function device(deviceId: string, extra: Partial<DeviceListItem> = {}): DeviceListItem {
  return { deviceId, name: deviceId, host: `${deviceId}.test-net.ts.net`, lastSeen: Date.now(), current: false, offline: false, ...extra };
}

function wireFor(devices: () => DeviceListItem[], extra: Partial<LiveSyncWireHost> = {}) {
  const pulls: string[] = [];
  const previews: unknown[] = [];
  const wire = createLiveSyncWire({
    dataDir: tempDir("wire-"),
    deviceId: () => "pc-b",
    ownerSub: () => "owner-1",
    workspaceId: () => "ws-1",
    devices,
    sync: () => store,
    isThreadEligible: () => true,
    preview: (frame) => previews.push(frame),
    pull: (threadId) => pulls.push(threadId),
    ...extra,
  });
  wires.push(wire);
  return { wire, pulls, previews };
}

// Timers, immediates and sockets this process holds; a one-PC wire must add none.
function resources(): string[] {
  return process.getActiveResourcesInfo().filter((kind) => kind !== "PromiseResolveHook").sort();
}

const quiet = () => [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "info")];

describe("live chat sync on a PC with no other PC", () => {
  it("opens no connection and starts no timer, whatever the app does", () => {
    const logs = quiet();
    const before = resources();
    const { wire } = wireFor(() => [device("pc-b", { current: true })]);
    wire.recheck();
    wire.devicesChanged();
    wire.recheck();
    for (let index = 0; index < 50; index++) {
      wire.runtime({ type: "content.delta", threadId: "t1", turnId: "turn-1", itemId: "i1", streamKind: "assistant_text", delta: `word${index} ` });
    }
    wire.runtime({ type: "item.completed", threadId: "t1", turnId: "turn-1", itemType: "assistant_text" });
    wire.runtime({ type: "turn.completed", threadId: "t1", turnId: "turn-1", ok: true });
    wire.localCommit({ botSyncId: "bot-1", threadId: "t1", writerId: store.writerId, firstSeq: 1, lastSeq: 2 });
    expect(wire.peers()).toEqual([]);
    // devicesChanged waits one turn of the event loop; nothing else may be left behind.
    expect(resources().filter((kind) => kind !== "Immediate")).toEqual(before.filter((kind) => kind !== "Immediate"));
    expect(resources().filter((kind) => kind === "Immediate").length).toBeLessThanOrEqual(before.filter((kind) => kind === "Immediate").length + 1);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe("the relay for live chat sync", () => {
  const host = "abcdefghijklmnop.wink.test";
  const self = device("pc-b", { current: true });
  const peer = device("pc-a");

  async function pc(extra: Partial<PhoneAccessOptions> = {}, signedIn: string | null = "owner-1") {
    const clock = new FakeClock();
    const stop = vi.fn(async () => {});
    const start = vi.fn(() => ({ status: () => ({ ...PHONE_RELAY_OFF, state: "connected" as const, host }), stop }));
    const googleEnroll = vi.fn(async () => ({ ok: true as const }));
    const enroll = vi.fn(async () => {});
    const saveEnabled = vi.fn();
    const onSyncHost = vi.fn();
    let owner = signedIn;
    let devices = [self, peer];
    const access = new PhoneAccess({
      dataDir: tempDir("sync-relay-"), env: {}, staticDir: null, config: () => undefined, teamBase: "wink.test",
      google: { webClientId: null, sub: () => owner, idToken: () => null, freshIdToken: async () => null, name: () => "PC" },
      liveSync: async () => {}, clock, start, googleEnroll, enroll, saveEnabled, onSyncHost, ...extra,
    });
    const { wire } = wireFor(() => devices, {
      ownerSub: () => owner,
      relay: (listed, sub) => access.syncRelay.recheck(listed, sub),
    });
    await access.start(() => {});
    return {
      access, clock, start, stop, googleEnroll, enroll, saveEnabled, onSyncHost,
      check(list = devices, sub = owner) {
        owner = sub;
        devices = list;
        wire.recheck();
      },
    };
  }

  it("leaves one PC idle, joins when a second appears, and stops if either leaves", async () => {
    const p = await pc();
    p.check([self]);
    expect(p.clock.pending).toBe(0);
    expect(p.googleEnroll).not.toHaveBeenCalled();
    expect(p.start).not.toHaveBeenCalled();
    p.check([self, peer]);
    await vi.waitFor(() => expect(p.onSyncHost).toHaveBeenCalledWith(host));
    p.check([self]);
    expect(p.stop).toHaveBeenCalledOnce();
    p.check([self, peer]);
    await vi.waitFor(() => expect(p.start).toHaveBeenCalledTimes(2));
    p.check([peer, device("pc-c")]);
    expect(p.stop).toHaveBeenCalledTimes(2);
    p.check([self, { ...peer, removed: { "pc-b": self.lastSeen } }]);
    expect(p.start).toHaveBeenCalledTimes(2);
    expect(p.clock.pending).toBe(0);
  });

  it("joins after sign-in and closes on sign-out even during enrollment", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const join = vi.fn(async () => { await pending; return { ok: true as const }; });
    const p = await pc({ googleEnroll: join }, null);
    p.check();
    expect(join).not.toHaveBeenCalled();
    p.check(undefined, "owner-1");
    await vi.waitFor(() => expect(join).toHaveBeenCalledOnce());
    p.check(undefined, null);
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(p.start).not.toHaveBeenCalled();
    p.check(undefined, "owner-1");
    await vi.waitFor(() => expect(p.start).toHaveBeenCalledOnce());
    p.check(undefined, null);
    expect(p.stop).toHaveBeenCalledOnce();
    expect(p.onSyncHost).toHaveBeenLastCalledWith(null);
  });

  it("trades a team code without phone setup or a Google token", async () => {
    const invite = "wki1.fake.signature";
    const p = await pc({ setupCode: buildSetupCode("wink.test", invite) }, null);
    p.check();
    await vi.waitFor(() => expect(p.enroll).toHaveBeenCalledWith(expect.objectContaining({ invite })));
    expect(p.googleEnroll).not.toHaveBeenCalled();
    expect(p.saveEnabled).not.toHaveBeenCalled();
    await p.access.stop();
  });

  it("backs off quietly on refusal and transport failure, then cancels the retry", async () => {
    const logs = quiet();
    const join = vi.fn(async () => ({ ok: false as const, error: "relay-full" as const, reason: "full" }));
    join.mockRejectedValueOnce(new Error("offline"));
    const p = await pc({ googleEnroll: join });
    p.check();
    await vi.waitFor(() => expect(p.clock.pending).toBe(1));
    for (let i = 0; i < 20; i++) p.check();
    expect(join).toHaveBeenCalledOnce();
    const delay = p.clock.nextAt! - p.clock.now();
    expect(delay).toBeGreaterThanOrEqual(60_000);
    p.clock.advance(delay);
    await vi.waitFor(() => expect(p.clock.pending).toBe(1));
    expect(join).toHaveBeenCalledTimes(2);
    expect(p.clock.nextAt! - p.clock.now()).toBeGreaterThanOrEqual(delay);
    p.check([self]);
    expect(p.clock.pending).toBe(0);
    expect(p.onSyncHost).not.toHaveBeenCalled();
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("keeps phone access off and admits only challenge and feed over the enrolled tunnel", async () => {
    const liveSync = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => { res.writeHead(204).end(); });
    const onSyncHost = vi.fn();
    const p = await relayPc({ liveSync, onSyncHost });
    try {
      const { wire } = wireFor(() => [self, peer], { relay: (listed, owner) => p.access.syncRelay.recheck(listed, owner) });
      wire.recheck();
      await vi.waitFor(() => expect(onSyncHost).toHaveBeenCalledOnce(), { timeout: 5_000 });
      const address = p.access.syncRelay.host()!;
      expect(p.relay.googleEnrollBodies).toHaveLength(1);
      expect(p.relay.auths[0]?.account).toBeUndefined();
      expect(p.access.status()).toMatchObject({ state: "off", host: null });
      expect(p.access.keepAwake()).toBe(false);
      expect(p.access.presenceHost()).toBeNull();
      for (const path of ["/", "/pair", "/health", "/api/health", "/room", "/api/bots", "/api/phone/google/start", "/api/phone-relay/status", "/api/live-sync/feed/x", "/x/../api/live-sync/feed"]) {
        expect(await phoneRequest(p.relay, address, path, { headers: { cookie: "__Host-wink_phone=fake" } }), path)
          .toMatchObject({ status: 503, body: '{"error":"phone access is off"}' });
      }
      expect((await phoneRequest(p.relay, address, LIVE_SYNC_FEED_PATH, { headers: { origin: "https://" + address } })).status).toBe(403);
      expect((await phoneRequest(p.relay, address, LIVE_SYNC_FEED_PATH, { headers: { host: "other.test" } })).status).toBe(403);
      expect(liveSync).not.toHaveBeenCalled();
      expect((await phoneRequest(p.relay, address, LIVE_SYNC_CHALLENGE_PATH, { method: "POST" })).status).toBe(204);
      expect((await phoneRequest(p.relay, address, LIVE_SYNC_FEED_PATH + "?since=x")).status).toBe(204);
      expect(liveSync).toHaveBeenCalledTimes(2);
    } finally {
      await p.close();
    }
  });

  it("keeps sync addresses out of both device pickers and prefers the same tailnet", () => {
    const sync = { ...peer, host: "", syncRelayHost: host };
    expect(pickerDevices([sync], null, "wink.test", Date.now(), true)).toEqual([]);
    expect(pickerDevices([sync], "wink.test")).toEqual([]);
    expect(defaultPeerUrls(sync, self)).toEqual(["https://" + host]);
    expect(defaultPeerUrls({ ...peer, syncRelayHost: host }, self)).toEqual(["https://" + peer.host, "https://" + host]);
  });
});

describe("live chat sync with a PC on an older version", () => {
  async function olderHost(status: number, body: string) {
    const requests: string[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    // SAFETY: The server listens on an IPv4 loopback TCP port.
    return { requests, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  it("starts nothing toward a PC whose record has no sync writer", () => {
    const { wire } = wireFor(() => [device("pc-b", { current: true }), device("pc-a", { loadKey: seatKey(tempDir("old-a-")) })]);
    wire.recheck();
    expect(wire.peers()).toEqual([]);
  });

  it("backs off quietly from a PC that answers 404, with no busy loop and no log lines", async () => {
    const logs = quiet();
    const host = await olderHost(404, '{"error":"not found"}');
    const clock = new FakeClock(1_000_000);
    const pc = device("pc-a", { syncWriter: "fc000000-0000-4000-8000-000000000000", syncKey: seatKey(tempDir("new-a-")) });
    const { wire } = wireFor(() => [device("pc-b", { current: true }), pc], {
      peerUrls: () => [host.url],
      receiverOptions: { allowInsecureHttp: true, clock },
    });
    wire.recheck();
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt++) {
      await vi.waitFor(() => expect(host.requests.length).toBe(attempt));
      await vi.waitFor(() => expect(clock.pending).toBe(1));
      delays.push(clock.nextAt! - clock.now());
      clock.advance(clock.nextAt! - clock.now());
    }
    // One challenge per try, never the feed, and waits that grow to the cap.
    expect(host.requests.every((line) => line === `POST ${LIVE_SYNC_CHALLENGE_PATH}`)).toBe(true);
    expect(delays).toEqual([...delays].sort((x, y) => x - y));
    expect(delays.at(-1)).toBe(15_000);
    expect(delays.slice(0, 4).reduce((sum, delay) => sum + delay, 0)).toBeGreaterThanOrEqual(15_000);
    expect(wire.peers()).toEqual([{ deviceId: "pc-a", state: "reconnecting" }]);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("stops after one try at a PC that refuses as unauthorized", async () => {
    const logs = quiet();
    const host = await olderHost(401, '{"error":"unauthorized"}');
    const clock = new FakeClock(1_000_000);
    const pc = device("pc-a", { syncWriter: "fc000000-0000-4000-8000-000000000000", syncKey: seatKey(tempDir("new-a-")) });
    const { wire } = wireFor(() => [device("pc-b", { current: true }), pc], { peerUrls: () => [host.url], receiverOptions: { allowInsecureHttp: true, clock } });
    wire.recheck();
    await vi.waitFor(() => expect(wire.peers()).toEqual([{ deviceId: "pc-a", state: "rejected" }]));
    expect(host.requests).toHaveLength(1);
    expect(clock.pending).toBe(0);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe("whether another PC has left", () => {
  // Only grows, also from test to test: the time of the last wake outlives them.
  let running = 3_600_000;
  const later = (ms: number) => {
    running += ms;
    vi.setSystemTime(Date.now() + ms);
  };
  beforeEach(() => { vi.spyOn(performance, "now").mockImplementation(() => running); });
  afterEach(() => { vi.useRealTimers(); });

  it("is only said after a minute awake and signed in without a link to it", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
    const tick = wakeClock(30_000);
    tick();
    let owner = "owner-1";
    const { wire } = wireFor(() => [device("pc-b", { current: true })], { ownerSub: () => owner });
    const away = () => wire.away("fc000000-0000-4000-8000-000000000000");
    wire.recheck();
    expect(away()).toBe(false);
    later(59_000);
    expect(away()).toBe(false);
    later(1_000);
    expect(away()).toBe(true);
    owner = "owner-2";
    wire.recheck();
    expect(away()).toBe(false);
    later(3_600_000);
    expect(away()).toBe(true);
    // The PC slept, even if only just past a minute: the other one gets a whole minute awake to come back.
    for (const slept of [1_800_000, 62_000]) {
      tick();
      later(30_000);
      tick();
      later(slept);
      tick();
      expect(away()).toBe(false);
      later(30_000);
      tick();
      later(29_000);
      expect(away()).toBe(false);
      later(1_000);
      expect(away()).toBe(true);
    }
  });

  it("counts from now on when a clock that ran ahead is set back", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 36_000_000 });
    const tick = wakeClock(30_000);
    tick();
    const { wire } = wireFor(() => [device("pc-b", { current: true })]);
    const away = () => wire.away("fc000000-0000-4000-8000-000000000000");
    wire.recheck();
    later(3_600_000);
    tick();
    vi.setSystemTime(Date.now() - 3_590_000);
    tick();
    later(59_000);
    expect(away()).toBe(false);
    later(1_000);
    expect(away()).toBe(true);
  });

  it("is said after a minute awake, not hours later, when the clock is set back", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 72_000_000 });
    const tick = wakeClock(30_000);
    tick();
    const { wire } = wireFor(() => [device("pc-b", { current: true })]);
    const away = () => wire.away("fc000000-0000-4000-8000-000000000000");
    wire.recheck();
    vi.setSystemTime(Date.now() - 10_800_000);
    tick();
    later(30_000);
    tick();
    later(29_000);
    expect(away()).toBe(false);
    later(1_000);
    expect(away()).toBe(true);
  });
});

describe("live chat sync routes", () => {
  const line = (method: string, url: string, headers: Record<string, string>) => ({ method, url, rawHeaders: Object.entries(headers).flat() });
  const relayHost = "abcdefghijklmnop.relay.example";

  it("lets only the two exact routes through the relay without a phone cookie, and only without an Origin", () => {
    expect(relayVerdict(line("POST", LIVE_SYNC_CHALLENGE_PATH, { host: relayHost }), relayHost)).toEqual({ kind: "live-sync" });
    expect(relayVerdict(line("GET", `${LIVE_SYNC_FEED_PATH}?since=abc%3A1`, { host: relayHost }), relayHost)).toEqual({ kind: "live-sync" });
    expect(relayVerdict(line("GET", LIVE_SYNC_FEED_PATH, { host: relayHost, origin: `https://${relayHost}` }), relayHost)).toEqual({ kind: "live-sync" });
    expect(relayVerdict(line("POST", LIVE_SYNC_CHALLENGE_PATH, { host: "other.relay.example" }), relayHost)).toMatchObject({ kind: "deny", status: 403 });
    expect(relayVerdict(line("GET", "/api/live-sync/feed/x", { host: relayHost }), relayHost)).toEqual({ kind: "app" });
    expect(relayVerdict(line("GET", "/api/live-sync", { host: relayHost }), relayHost)).toEqual({ kind: "app" });
  });

  it("reaches another PC directly on the same tailnet, then through its relay, and through its relay otherwise", () => {
    const relay = "abcdefghijklmnop.relay.example";
    const self = device("pc-b", { current: true, host: "pc-b.home-net.ts.net" });
    expect(defaultPeerUrls(device("pc-a", { host: "pc-a.home-net.ts.net", relayHost: relay }), self)).toEqual(["https://pc-a.home-net.ts.net", `https://${relay}`]);
    expect(defaultPeerUrls(device("pc-a", { host: "pc-a.work-net.ts.net", relayHost: relay }), self)).toEqual([`https://${relay}`]);
    expect(defaultPeerUrls(device("pc-a", { host: relay, relayHost: relay }), self)).toEqual([`https://${relay}`]);
    expect(defaultPeerUrls(device("pc-a", { host: "pc-a.work-net.ts.net" }), self)).toEqual(["https://pc-a.work-net.ts.net"]);
  });

  it("matches only the two exact paths", () => {
    expect(isLiveSyncPath(LIVE_SYNC_CHALLENGE_PATH)).toBe(true);
    expect(isLiveSyncPath(`${LIVE_SYNC_FEED_PATH}?since=s%3A2`)).toBe(true);
    for (const other of ["/api/live-sync/feed/", "/api/live-sync/feedx", "/api/live-sync", "/api/events", undefined]) expect(isLiveSyncPath(other)).toBe(false);
  });

  it("answers a plain 403 when this PC has no feed to serve", async () => {
    const { wire } = wireFor(() => [], { sync: () => null });
    const server = createServer((req, res) => void wire.handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    // SAFETY: The server listens on an IPv4 loopback TCP port.
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const [method, path] of [["POST", LIVE_SYNC_CHALLENGE_PATH], ["GET", LIVE_SYNC_FEED_PATH]] as const) {
      const response = method === "POST" ? await fetch(`${base}${path}`, { method, body: "{}" }) : await fetch(`${base}${path}`);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "forbidden" });
    }
  });
});
