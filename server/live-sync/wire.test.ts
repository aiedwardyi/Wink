import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { DeviceListItem } from "../device-sync.ts";
import { relayVerdict } from "../phone-auth.ts";
import { FakeClock } from "../phone-relay/testing/fake-clock.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_FEED_PATH } from "./auth.ts";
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
