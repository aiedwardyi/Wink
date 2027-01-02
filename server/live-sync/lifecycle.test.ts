import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEVICE_STALE_MS, type DeviceListItem } from "../device-sync.ts";
import { GoogleAccount } from "../google-account.ts";
import { FakeClock } from "../phone-relay/testing/fake-clock.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import type { RawSyncPacket } from "../thread-sync-v2-engine.ts";
import type { LivePacketBatch } from "../thread-sync-v2-store.ts";
import { createLiveSyncAuth, createLiveSyncPeerClient, LIVE_SYNC_AUTH_HEADER, LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_FEED_PATH, LIVE_SYNC_LINK_PATH, linkScope } from "./auth.ts";
import { createLiveSyncFeed } from "./feed.ts";
import { liveSyncOwner } from "./owner.ts";
import { createLiveSyncReceiver, type LiveSyncReceiver } from "./receiver.ts";
import { createLiveSyncWire, type LiveSyncStore, type LiveSyncWire, type LiveSyncWireHost, type PeerPreviewBroadcast } from "./wire.ts";

const roots: string[] = [];
const servers: Server[] = [];
const wires: LiveSyncWire[] = [];
const receivers: LiveSyncReceiver[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(wires.splice(0).map((wire) => wire.close()));
  await Promise.all(receivers.splice(0).map((receiver) => receiver.stop()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  // SAFETY: The server listens on an IPv4 loopback TCP port.
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const ZERO = { applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected: 0, staged: 0, duplicates: 0, deferred: false };

function packet(seq: number, text: string): RawSyncPacket {
  const bytes = Buffer.from(JSON.stringify({ kind: "metadata", text }));
  return { seq, hash: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.toString("base64") };
}

interface Pc {
  id: string;
  dir: string;
  key: string;
  writerId: string;
  url: string;
  owner: () => string | null;
  workspace: string | null;
  devices: DeviceListItem[];
  packets: RawSyncPacket[];
  ingested: LivePacketBatch[];
  previews: PeerPreviewBroadcast[];
  urls: Map<string, string[]>;
  wire: LiveSyncWire;
  server: Server;
}

const pcs = new Map<string, Pc>();

async function makePc(id: string, writerId: string, more: Partial<LiveSyncWireHost> = {}): Promise<Pc> {
  const dir = tempDir(`${id}-`);
  const store: LiveSyncStore = {
    writerId,
    localPackets: (threadId, afterSeq = 0) => {
      const packets = pc.packets.filter((item) => item.seq > afterSeq);
      return packets.length ? { botSyncId: "bot-1", threadId, writerId, packets } : null;
    },
    missingPackets: () => null,
    progress: () => [],
    ingestLivePackets: async (input) => {
      pc.ingested.push(input);
      return { ...ZERO, applied: input.packets.length };
    },
  };
  const wire = createLiveSyncWire({
    dataDir: dir,
    deviceId: () => id,
    ownerSub: () => pc.owner(),
    workspaceId: () => pc.workspace,
    devices: () => pc.devices,
    sync: () => store,
    isThreadEligible: () => true,
    preview: (frame) => pc.previews.push(frame),
    pull: () => {},
    serveLink: (_req, res) => void res.end("theirs"),
    peerUrls: (device) => pc.urls.get(device.deviceId) ?? [pcs.get(device.deviceId)!.url],
    receiverOptions: { allowInsecureHttp: true, retryMinMs: 20, retryMaxMs: 100, staleMs: 0 },
    feedOptions: { heartbeatMs: 0 },
    ...more,
  });
  wires.push(wire);
  const server = createServer((req, res) => void wire.handle(req, res));
  const url = await listen(server);
  const pc: Pc = { id, dir, key: seatKey(dir), writerId, url, owner: () => "owner-1", workspace: "ws-1", devices: [], packets: [], ingested: [], previews: [], urls: new Map(), wire, server };
  pcs.set(id, pc);
  return pc;
}

function record(pc: Pc, extra: Partial<DeviceListItem> = {}): DeviceListItem {
  return { deviceId: pc.id, name: pc.id, host: `${pc.id}.test-net.ts.net`, lastSeen: Date.now(), current: false, offline: false, syncWriter: pc.writerId, syncKey: pc.key, ...extra };
}

async function pair(ofA: Partial<LiveSyncWireHost> = {}, ofB: Partial<LiveSyncWireHost> = {}) {
  pcs.clear();
  const a = await makePc("pc-a", "1a000000-0000-4000-8000-000000000000", ofA);
  const b = await makePc("pc-b", "fc000000-0000-4000-8000-000000000000", ofB);
  a.devices = [record(a, { current: true }), record(b)];
  b.devices = [record(b, { current: true }), record(a)];
  return { a, b };
}

const connected = (pc: Pc, peer: string) => expect(pc.wire.peers()).toContainEqual({ deviceId: peer, state: "connected" });
const typed = (pc: Pc) => pc.previews.flatMap((frame) => ("delta" in frame ? [frame.delta.text] : [])).join("");
const say = (pc: Pc, text: string) => pc.wire.runtime({ type: "content.delta", threadId: "t1", turnId: "turn-1", itemId: "i1", streamKind: "assistant_text", delta: text });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function commit(pc: Pc, text: string): void {
  const seq = pc.packets.length + 1;
  pc.packets.push(packet(seq, text));
  pc.wire.localCommit({ botSyncId: "bot-1", threadId: "t1", writerId: pc.writerId, firstSeq: seq, lastSeq: seq });
}

const ingestedTexts = (pc: Pc) => pc.ingested.flatMap((batch) => batch.packets.map((item) => JSON.parse(Buffer.from(item.bytes, "base64").toString("utf8")).text));

describe("live chat sync ends with the account's authorization", () => {
  it("drops both directions once Google refuses the account, and acts only for the owner the mirror belongs to", async () => {
    const { a, b } = await pair();
    let grant: "ok" | "revoked" = "ok";
    const account = new GoogleAccount({ id: "client", secret: "secret" }, { refreshToken: "refresh", sub: "owner-1", email: "owner@example.invalid" }, {
      fetch: async () => grant === "ok" ? Response.json({ access_token: "token", expires_in: 3600 }) : Response.json({ error: "invalid_grant" }, { status: 400 }),
      log: () => {},
    });
    b.owner = () => liveSyncOwner(account.status().state, account.owner()?.sub, "owner-1");
    account.onState(() => b.wire.recheck());
    a.wire.recheck();
    b.wire.recheck();
    await vi.waitFor(() => connected(b, "pc-a"));
    say(a, "before ");
    await vi.waitFor(() => expect(typed(b)).toBe("before "));

    grant = "revoked";
    await expect(account.getAccessToken()).rejects.toThrow("needs-sign-in");
    expect(b.wire.peers()).toEqual([]);
    say(a, "after");
    for (let i = 0; i < 5; i++) await tick();
    expect(typed(b)).toBe("before ");

    expect(liveSyncOwner("blocked", "owner-1", undefined)).toBeNull();
    expect(liveSyncOwner("signed-out", "owner-1", undefined)).toBeNull();
    expect(liveSyncOwner("signed-in", "owner-2", "owner-1")).toBeNull();
    expect(liveSyncOwner("offline", "owner-1", "owner-1")).toBe("owner-1");
    expect(liveSyncOwner("signed-in", "owner-1", undefined)).toBe("owner-1");
  });
});

describe("live chat sync refusals", () => {
  it("answers every request that starts no stream with the same plain 403, direct or through the relay handler", async () => {
    const { a, b } = await pair();
    a.wire.recheck();
    const stranger = tempDir("stranger-");
    seatKey(stranger);
    const challengeFrom = (dataDir: string, deviceId: string, workspaceId: string) => JSON.stringify(createLiveSyncPeerClient({
      dataDir, deviceId, hostDeviceId: "pc-a", ownerSub: () => "owner-1", workspaceId: () => workspaceId, hostPublicKey: () => a.key,
    }).createChallengeRequest());
    const tries: Array<[string, string, Record<string, string>, string?]> = [
      ["GET", LIVE_SYNC_FEED_PATH, {}],
      ["GET", LIVE_SYNC_FEED_PATH, { "x-wink-live-sync": "wls1.pc-b.aaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
      ["PUT", LIVE_SYNC_FEED_PATH, {}],
      ["GET", LIVE_SYNC_CHALLENGE_PATH, {}],
      ["POST", LIVE_SYNC_CHALLENGE_PATH, { "content-type": "application/json" }, "{"],
      ["POST", LIVE_SYNC_CHALLENGE_PATH, { "content-type": "application/json" }, challengeFrom(b.dir, "pc-b", "ws-other")],
      ["POST", LIVE_SYNC_CHALLENGE_PATH, { "content-type": "application/json" }, challengeFrom(stranger, "pc-x", "ws-1")],
      ["POST", LIVE_SYNC_CHALLENGE_PATH, { "content-type": "application/json", origin: "https://pc-a.test-net.ts.net" }, challengeFrom(b.dir, "pc-b", "ws-1")],
    ];
    const answers = await Promise.all(tries.map(([method, path, headers, body]) => new Promise<string>((resolve, reject) => {
      const req = httpRequest(`${a.url}${path}`, { method, headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve(JSON.stringify([res.statusCode, res.headers["content-type"], res.headers["cache-control"], res.headers["x-content-type-options"], text])));
      });
      req.on("error", reject);
      req.end(body);
    })));
    expect(new Set(answers)).toEqual(new Set([JSON.stringify([403, "application/json", "no-store", "nosniff", '{"error":"forbidden"}'])]));
    // The same challenge without an Origin is served, so the refusals above are not a dead feed.
    const served = await fetch(`${a.url}${LIVE_SYNC_CHALLENGE_PATH}`, { method: "POST", body: challengeFrom(b.dir, "pc-b", "ws-1") });
    expect(served.status).toBe(200);
  });
});

describe("live chat sync and the PCs a record names", () => {
  it("trusts neither of two records that claim one writer, or one key, or this PC's own", async () => {
    const { a, b } = await pair();
    const c = await makePc("pc-c", "cc000000-0000-4000-8000-000000000000");
    const d = await makePc("pc-d", "dd000000-0000-4000-8000-000000000000");
    const e = await makePc("pc-e", "ee000000-0000-4000-8000-000000000000");
    a.devices = [record(a, { current: true }), record(b, { syncWriter: c.writerId }), record(c), record(d, { syncKey: e.key }), record(e), record(await makePc("pc-f", a.writerId))];
    a.wire.recheck();
    expect(a.wire.peers()).toEqual([]);
    const challenge = (pc: Pc) => fetch(`${a.url}${LIVE_SYNC_CHALLENGE_PATH}`, { method: "POST", body: JSON.stringify(createLiveSyncPeerClient({
      dataDir: pc.dir, deviceId: pc.id, hostDeviceId: "pc-a", ownerSub: () => "owner-1", workspaceId: () => "ws-1", hostPublicKey: () => a.key,
    }).createChallengeRequest()) });
    for (const pc of [b, c, d, e]) expect((await challenge(pc)).status).toBe(403);
    a.devices = [record(a, { current: true }), record(b)];
    a.wire.recheck();
    expect((await challenge(b)).status).toBe(200);
  });

  it("reads the PCs again for a link, so one just removed gets nothing", async () => {
    const { a, b } = await pair();
    a.wire.recheck();
    const client = createLiveSyncPeerClient({ dataDir: b.dir, deviceId: "pc-b", hostDeviceId: "pc-a", ownerSub: () => "owner-1", workspaceId: () => "ws-1", hostPublicKey: () => a.key });
    const query = new URLSearchParams({ to: "/api/threads/t1/linked-file?path=notes.txt" });
    const link = async (before = () => {}) => {
      const question = client.createChallengeRequest(linkScope(query))!;
      const issued = await fetch(`${a.url}${LIVE_SYNC_CHALLENGE_PATH}`, { method: "POST", body: JSON.stringify(question) });
      const { header } = client.completeChallenge(question, client.parseChallengeResponse(await issued.text())!)!;
      before();
      return (await fetch(`${a.url}${LIVE_SYNC_LINK_PATH}?${query}`, { headers: { [LIVE_SYNC_AUTH_HEADER]: header } })).status;
    };
    expect(await link()).toBe(200);
    expect(await link(() => { a.devices = [record(a, { current: true })]; })).toBe(403);
    let reads = 0;
    Object.defineProperty(a, "devices", { get: () => { reads++; return [record(a, { current: true }), record(b)]; } });
    expect([(await fetch(`${a.url}${LIVE_SYNC_LINK_PATH}?${query}`)).status, reads]).toEqual([403, 0]);
  });

  it("starts nothing toward a record Drive has not confirmed that is older than the presence window", async () => {
    const { a, b } = await pair();
    b.devices = [record(b, { current: true }), record(a, { checking: true, lastSeen: Date.now() - DEVICE_STALE_MS - 60_000 })];
    b.wire.recheck();
    expect(b.wire.peers()).toEqual([]);
    b.devices = [record(b, { current: true }), record(a, { checking: true })];
    b.wire.recheck();
    expect(b.wire.peers().map((peer) => peer.deviceId)).toEqual(["pc-a"]);
  });

  it("tries again after a refused proof once the device list is read again", async () => {
    const { a, b } = await pair();
    const old = tempDir("old-b-");
    a.devices = [record(a, { current: true }), record(b, { syncKey: seatKey(old) })];
    a.wire.recheck();
    b.wire.recheck();
    await vi.waitFor(() => expect(b.wire.peers()).toEqual([{ deviceId: "pc-a", state: "rejected" }]));
    a.devices = [record(a, { current: true }), record(b)];
    a.wire.recheck();
    b.wire.devicesChanged();
    await vi.waitFor(() => connected(b, "pc-a"));
  });

  it("reads from a newly listed PC as soon as that PC reads from this one", async () => {
    const { a, b } = await pair();
    a.devices = [record(a, { current: true })];
    a.wire.recheck();
    a.devices = [record(a, { current: true }), record(b)];
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10_000);
    b.wire.recheck();
    await vi.waitFor(() => connected(b, "pc-a"));
    await vi.waitFor(() => connected(a, "pc-b"));
  });

  it("tells of each sign of life of a PC it reads from", async () => {
    const heard = vi.fn();
    const { a, b } = await pair({ feedOptions: { heartbeatMs: 20 } }, { heard });
    a.wire.recheck();
    b.wire.recheck();
    await vi.waitFor(() => expect(heard.mock.calls.length).toBeGreaterThan(1));
    expect(new Set(heard.mock.calls.flat())).toEqual(new Set(["pc-a"]));
  });

  it("moves to the relay when the direct address stops answering", async () => {
    const { a, b } = await pair();
    const dead = createServer();
    const deadUrl = await listen(dead);
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    b.urls.set("pc-a", [deadUrl, a.url]);
    a.wire.recheck();
    b.wire.recheck();
    await vi.waitFor(() => connected(b, "pc-a"));
    say(a, "over the relay");
    await vi.waitFor(() => expect(typed(b)).toBe("over the relay"));
  });
});

describe("live chat sync across a workspace switch", () => {
  it("replays nothing from the old workspace after both PCs switch", async () => {
    const { a, b } = await pair();
    a.wire.recheck();
    b.wire.recheck();
    await vi.waitFor(() => connected(b, "pc-a"));
    commit(a, "ws1 first");
    await vi.waitFor(() => expect(ingestedTexts(b)).toEqual(["ws1 first"]));

    // A stops serving B for a moment; B keeps its receiver and cursor and retries.
    a.devices = [record(a, { current: true })];
    a.wire.recheck();
    await vi.waitFor(() => expect(b.wire.peers()).toEqual([{ deviceId: "pc-a", state: "reconnecting" }]));
    commit(a, "ws1 while away");

    a.workspace = "ws-2";
    b.workspace = "ws-2";
    a.devices = [record(a, { current: true }), record(b)];
    a.wire.recheck();
    b.wire.recheck();
    await vi.waitFor(() => connected(b, "pc-a"));
    commit(a, "ws2 first");
    await vi.waitFor(() => expect(ingestedTexts(b)).toContain("ws2 first"));
    expect(ingestedTexts(b)).toEqual(["ws1 first", "ws2 first"]);
  });
});

describe("live chat sync receiver handshake", () => {
  it.each(["POST", "GET"])("connects to the relay on the next attempt when the direct %s stalls", async (stall) => {
    const hostDir = tempDir("stall-a-");
    const peerDir = tempDir("stall-b-");
    const hostKey = seatKey(hostDir);
    const peerKey = seatKey(peerDir);
    const auth = createLiveSyncAuth({ dataDir: hostDir, deviceId: "pc-a", ownerSub: () => "owner-1", workspaceId: () => "ws-1", peerPublicKey: (id) => (id === "pc-b" ? peerKey : null) });
    const feed = createLiveSyncFeed({ auth, source: { writerId: "writer-a", localPackets: () => null, progress: () => [] }, heartbeatMs: 0 });
    const requests: string[] = [];
    let closed = false;
    const url = await listen(createServer((req, res) => {
      requests.push(`${req.method} ${req.url?.split("?")[0]}`);
      if (req.method === stall) res.on("close", () => { closed = true; });
      else void feed.handle(req, res);
    }));
    const relay = await listen(createServer((req, res) => {
      requests.push(`${req.method} ${req.url?.split("?")[0]}`);
      void feed.handle(req, res);
    }));
    const clock = new FakeClock(1_000_000);
    const receiver = createLiveSyncReceiver({
      url,
      fallbackUrls: [relay],
      allowInsecureHttp: true,
      clock,
      peerClient: createLiveSyncPeerClient({ dataDir: peerDir, deviceId: "pc-b", hostDeviceId: "pc-a", ownerSub: () => "owner-1", workspaceId: () => "ws-1", hostPublicKey: () => hostKey }),
      hostWriterId: () => "writer-a",
      sink: { ingestLivePackets: async () => ZERO },
      staleMs: 0,
    });
    receivers.push(receiver);
    receiver.start();
    const direct = stall === "POST" ? [`POST ${LIVE_SYNC_CHALLENGE_PATH}`] : [`POST ${LIVE_SYNC_CHALLENGE_PATH}`, `GET ${LIVE_SYNC_FEED_PATH}`];
    await vi.waitFor(() => expect(requests).toEqual(direct));
    await vi.waitFor(() => expect(clock.pending).toBe(1));
    clock.advance(clock.nextAt! - clock.now());
    await vi.waitFor(() => expect(closed).toBe(true));
    await vi.waitFor(() => expect(clock.pending).toBe(1));
    clock.advance(clock.nextAt! - clock.now());
    await vi.waitFor(() => expect(requests.filter((line) => line.startsWith("POST")).length).toBe(2));
    await vi.waitFor(() => expect(receiver.state()).toBe("connected"));
    expect(receiver.url()).toBe(new URL(relay).href);
    feed.close();
  });
});
