import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { DeviceListItem } from "../device-sync.ts";
import { FakeClock } from "../phone-relay/testing/fake-clock.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import type { LiveIngestResult } from "../thread-sync-v2-store.ts";
import { createLiveSyncAuth, createLiveSyncPeerClient } from "./auth.ts";
import { createLiveSyncFeed, type LiveSyncFeed, type LiveSyncPacketSource } from "./feed.ts";
import { createPeerPreviewSnapshot } from "./preview-snapshot.ts";
import { liveSyncIdSchema, type LiveSyncPacket } from "./protocol.ts";
import { createLiveSyncReceiver, type LiveSyncReceiver, type LiveSyncReceiverOptions } from "./receiver.ts";
import { createRuntimeText } from "./runtime-text.ts";
import { createLiveSyncWire, type LiveSyncStore, type LiveSyncWire, type PeerPreviewBroadcast } from "./wire.ts";

const WRITER_A = "1a000000-0000-4000-8000-000000000000";
const WRITER_B = "fc000000-0000-4000-8000-000000000000";
const THREAD = "thread-1";
const SCOPE = { botSyncId: "bot-1", threadId: THREAD };

const roots: string[] = [];
const servers: Server[] = [];
const feeds: LiveSyncFeed[] = [];
const receivers: LiveSyncReceiver[] = [];
const wires: LiveSyncWire[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(receivers.splice(0).map((receiver) => receiver.stop()));
  await Promise.all(wires.splice(0).map((wire) => wire.close()));
  for (const feed of feeds.splice(0)) feed.close();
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

function ingested(extra: Partial<LiveIngestResult> = {}): LiveIngestResult {
  return { applied: 0, rowsTouched: 0, sqlRowsTouched: 0, conflicts: 0, quarantined: 0, rejected: 0, staged: 0, duplicates: 0, deferred: false, ...extra };
}

function rowPacket(seq: number, text: string, size = 0): LiveSyncPacket {
  const value = { id: `row-${seq}`, role: "bot", kind: "text", at: 10 + seq, text: text + "x".repeat(size), parentId: null };
  const payload = JSON.stringify({ seq, seen: {}, kind: "row", rowId: value.id, baseStamp: null, value, origin: "pc-a" });
  return { seq, hash: "0".repeat(64), bytes: Buffer.from(payload, "utf8").toString("base64") };
}

/** Saved rows on A, as the chat sync store hands them to live sync. */
function savedRows() {
  const rows: LiveSyncPacket[] = [];
  const source: Pick<LiveSyncPacketSource, "localPackets" | "progress"> = {
    localPackets: (threadId, afterSeq = 0, limit = 128) => {
      const packets = rows.filter((row) => row.seq > afterSeq).slice(0, limit);
      return threadId === THREAD && packets.length ? { ...SCOPE, writerId: WRITER_A, packets } : null;
    },
    progress: () => [],
  };
  const save = (text: string, size = 0) => {
    const seq = rows.length + 1;
    rows.push(rowPacket(seq, text, size));
    return { ...SCOPE, writerId: WRITER_A, firstSeq: seq, lastSeq: seq };
  };
  return { rows, source, save };
}

async function serve(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  // SAFETY: The server listens on an IPv4 loopback TCP port.
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** What B's window shows of A's answer after each frame, stitched as src/lib/live-sync-preview.ts stitches it. */
interface ShownPreview {
  current: { key: string; text: string; end: number } | null;
}

function shown(frames: readonly PeerPreviewBroadcast[], threadId = THREAD): string[] {
  const state: ShownPreview = { current: null };
  const seen: string[] = [];
  for (const frame of frames) {
    const { current } = state;
    if (frame.threadId !== threadId) continue;
    if ("delta" in frame) {
      const { turnId, itemId, offset, text, replace } = frame.delta;
      const key = `${turnId}\0${itemId}`;
      const end = offset + text.length;
      if (current?.key !== key) {
        if (offset === 0 || replace) state.current = { key, text, end };
      } else if (replace) {
        state.current = { key, text, end };
      } else if (offset <= current.end && end > current.end) {
        state.current = { key, text: current.text + text.slice(current.end - offset), end };
      }
    } else if ("clear" in frame) {
      const { turnId, itemId } = frame.clear;
      if (current && (turnId === undefined || current.key.startsWith(`${turnId}\0`)) && (itemId === undefined || current.key.endsWith(`\0${itemId}`))) state.current = null;
    }
    seen.push(state.current?.text ?? "");
  }
  return seen;
}

/** A's bare feed on loopback and B's receiver, recording what B's windows get and what B's store takes. */
async function feedToReceiver(options: { source?: Pick<LiveSyncPacketSource, "localPackets" | "progress">; isThreadEligible?: () => boolean; ingest?: (packets: readonly LiveSyncPacket[]) => LiveIngestResult | Promise<LiveIngestResult> } = {}) {
  const dirA = tempDir("text-a-");
  const dirB = tempDir("text-b-");
  const keyA = seatKey(dirA);
  const keyB = seatKey(dirB);
  const auth = createLiveSyncAuth({ dataDir: dirA, deviceId: "pc-a", ownerSub: () => "owner-1", workspaceId: () => "ws-1", peerPublicKey: (id) => (id === "pc-b" ? keyB : null) });
  const source = options.source ?? { localPackets: () => null, progress: () => [] };
  const feed = createLiveSyncFeed({ auth, source: { writerId: WRITER_A, ...source }, heartbeatMs: 0, isThreadEligible: options.isThreadEligible ?? (() => true) });
  feeds.push(feed);
  const { server, url } = await serve(async (req, res) => {
    if (!(await feed.handle(req, res)) && !res.headersSent) {
      res.writeHead(404);
      res.end();
    }
  });
  const frames: PeerPreviewBroadcast[] = [];
  const taken: LiveSyncPacket[] = [];
  const ingestLivePackets: LiveSyncStore["ingestLivePackets"] = async (input) => {
    taken.push(...input.packets);
    return options.ingest?.(input.packets) ?? ingested({ applied: input.packets.length });
  };
  const wire = () => {
    const made = createLiveSyncWire({
      dataDir: dirB, deviceId: () => "pc-b", ownerSub: () => "owner-1", workspaceId: () => "ws-1",
      devices: () => [device("pc-b", { current: true, syncWriter: WRITER_B, syncKey: keyB }), device("pc-a", { syncWriter: WRITER_A, syncKey: keyA })],
      sync: () => store({ writerId: WRITER_B, ingestLivePackets }),
      isThreadEligible: () => true, pull: () => {}, preview: (frame) => frames.push(frame),
      peerUrls: (pc) => pc.deviceId === "pc-a" ? [url] : [],
      receiverOptions: { allowInsecureHttp: true, staleMs: 0, retryMinMs: 5, retryMaxMs: 20 },
    });
    wires.push(made);
    made.recheck();
    return made;
  };
  const receiver = (extra: Partial<LiveSyncReceiverOptions> = {}) => {
    const made = createLiveSyncReceiver({
      url,
      allowInsecureHttp: true,
      peerClient: createLiveSyncPeerClient({ dataDir: dirB, deviceId: "pc-b", hostDeviceId: "pc-a", ownerSub: () => "owner-1", workspaceId: () => "ws-1", hostPublicKey: () => keyA }),
      hostWriterId: () => WRITER_A,
      sink: { ingestLivePackets },
      onDelta: ({ v: _v, kind: _kind, ...delta }) => frames.push({ kind: "peer.preview", threadId: delta.threadId, delta }),
      onPreviewClear: ({ v: _v, kind: _kind, ...clear }) => frames.push({ kind: "peer.preview", threadId: clear.threadId, clear }),
      staleMs: 0,
      retryMinMs: 5,
      retryMaxMs: 20,
      ...extra,
    });
    receivers.push(made);
    return made;
  };
  return { feed, server, frames, taken, receiver, wire };
}

function device(deviceId: string, extra: Partial<DeviceListItem> = {}): DeviceListItem {
  return { deviceId, name: deviceId, host: `${deviceId}.test-net.ts.net`, lastSeen: Date.now(), current: false, offline: false, ...extra };
}

const store = (extra: Partial<LiveSyncStore> = {}): LiveSyncStore => ({
  writerId: WRITER_A,
  localPackets: () => null,
  missingPackets: () => null,
  progress: () => [],
  ingestLivePackets: async (input) => ingested({ applied: input.packets.length }),
  ...extra,
});

/** A's and B's wires as the app runs them, A serving on loopback and B receiving from it. */
async function wiredPair(storeA: LiveSyncStore = store()) {
  const dirA = tempDir("wire-a-");
  const dirB = tempDir("wire-b-");
  const pcA = device("pc-a", { syncWriter: WRITER_A, syncKey: seatKey(dirA) });
  const pcB = device("pc-b", { syncWriter: WRITER_B, syncKey: seatKey(dirB) });
  const common = { ownerSub: () => "owner-1", workspaceId: () => "ws-1", isThreadEligible: () => true, pull: () => {} };
  const a = createLiveSyncWire({
    ...common,
    dataDir: dirA,
    deviceId: () => "pc-a",
    devices: () => [{ ...pcA, current: true }, pcB],
    sync: () => storeA,
    preview: () => {},
    peerUrls: () => [],
    feedOptions: { heartbeatMs: 0 },
  });
  wires.push(a);
  const { server, url } = await serve((req, res) => a.handle(req, res));
  const log: string[] = [];
  const frames: PeerPreviewBroadcast[] = [];
  const b = createLiveSyncWire({
    ...common,
    dataDir: dirB,
    deviceId: () => "pc-b",
    devices: () => [{ ...pcB, current: true }, pcA],
    sync: () => store({
      writerId: WRITER_B,
      ingestLivePackets: async (input) => {
        for (const packet of input.packets) log.push(`row:${JSON.parse(Buffer.from(packet.bytes, "base64").toString("utf8")).value.text}`);
        return ingested({ applied: input.packets.length });
      },
    }),
    preview: (frame) => {
      frames.push(frame);
      if ("ended" in frame) log.push(`ended:${frame.ended.itemId ?? "*"}`);
      else log.push("delta" in frame ? `delta:${frame.delta.itemId}:${frame.delta.text}` : `clear:${frame.clear.itemId ?? "*"}:${frame.clear.reason}`);
    },
    peerUrls: (pc) => (pc.deviceId === "pc-a" ? [url] : []),
    receiverOptions: { allowInsecureHttp: true, staleMs: 0, retryMinMs: 5, retryMaxMs: 20 },
  });
  wires.push(b);
  a.recheck();
  b.recheck();
  await vi.waitFor(() => expect(b.peers()).toEqual([{ deviceId: "pc-a", state: "connected" }]));
  return { a, b, server, frames, log };
}

const delta = (text: string, extra: Partial<{ threadId: string; itemId: string }> = {}) => ({ type: "content.delta", threadId: THREAD, turnId: "turn-1", streamKind: "assistant_text", delta: text, ...extra });
const textDone = { type: "item.completed", threadId: THREAD, turnId: "turn-1", itemType: "assistant_text" };
const turnDone = { type: "turn.completed", threadId: THREAD, turnId: "turn-1", ok: true };

describe("live chat sync text after a short disconnect", () => {
  it("shows B the whole reply when a word went out while B was away", async () => {
    const clock = new FakeClock(1_000_000);
    const { feed, server, frames, receiver } = await feedToReceiver();
    const b = receiver({ clock });
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    const say = (text: string) => feed.publishDelta({ threadId: THREAD, turnId: "turn-1", itemId: "text-1", text });

    say("We should ");
    await vi.waitFor(() => expect(shown(frames).at(-1)).toMatch(/^We should/));
    server.closeAllConnections();
    await vi.waitFor(() => expect(feed.stats().clients).toBe(0));
    await vi.waitFor(() => expect(clock.pending).toBeGreaterThan(0));
    say("never ");
    clock.advance(clock.nextAt! - clock.now());
    await vi.waitFor(() => expect(feed.stats().clients).toBe(1));
    say("do that.");
    feed.clearPreview({ threadId: "thread-2", reason: "aborted" });
    await vi.waitFor(() => expect(frames.some((frame) => frame.threadId === "thread-2")).toBe(true));

    const texts = shown(frames).filter(Boolean);
    expect(texts.at(-1)).toMatch(/^We should never do/);
    expect(texts.some((text) => text.includes("should do"))).toBe(false);
  });
});

describe("live chat sync on a PC no other PC listens to", () => {
  it.each(["new feed", "newly shared chat"])("never starts a preview in the middle on a %s", async (change) => {
    let shared = change === "new feed";
    const first = await feedToReceiver({ isThreadEligible: () => shared });
    const next = shared ? await feedToReceiver() : first;
    let feed = first.feed;
    const runtime = createRuntimeText(() => feed);
    const readers = [...new Set([first, next])].map((pc) => pc.receiver());
    for (const reader of readers) reader.start();
    await vi.waitFor(() => expect(readers.every((reader) => reader.state() === "connected")).toBe(true));
    runtime(delta("Do not "));
    shared = true;
    feed = next.feed;
    runtime(delta("publish the draft.\n"));
    runtime(textDone);
    runtime(delta("A new block.\n"));
    runtime(turnDone);
    await vi.waitFor(() => expect(shown(next.frames)).toContain("A new block.\n"));
    expect(shown(next.frames).some((text) => text.startsWith("publish"))).toBe(false);
  });

  it.each(["offline", "alone"])("withholds a block begun %s from its first listener, then sends the next block", async (start) => {
    const { feed, receiver } = await feedToReceiver();
    const publish = vi.spyOn(feed, "publishDelta");
    let online = start === "alone";
    const runtime = createRuntimeText(() => online ? feed : null);
    runtime(delta("Do not "));
    online = true;
    const b = receiver();
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    runtime(delta("publish the draft.\n"));
    runtime(textDone);
    runtime(delta("Next block.\n"));
    expect(publish.mock.calls.map(([line]) => line.text)).toEqual(["Next block.\n"]);
  });

  it("never replays an older PC's tail as the beginning of the answer", () => {
    const snapshot = createPeerPreviewSnapshot();
    const line = { source: "pc-a", threadId: THREAD, turnId: "turn-1", itemId: "text", offset: 7, text: "publish", replace: true };
    const frame = snapshot.note({ kind: "peer.preview", threadId: THREAD, delta: line });
    expect(snapshot.frames()).toEqual([]);
    expect("delta" in frame && frame.delta.replace).toBeFalsy();
    snapshot.note({ kind: "peer.preview", threadId: THREAD, delta: { ...line, text: "Do not ", offset: 0 } });
    snapshot.note({ kind: "peer.preview", threadId: THREAD, delta: line });
    expect(snapshot.frames()).toMatchObject([{ delta: { offset: 0, text: "Do not publish" } }]);
  });

  it("checks no turn or item id per token, alone or while the other PC is away", async () => {
    const parse = vi.spyOn(liveSyncIdSchema, "safeParse");
    const alone = createLiveSyncWire({
      dataDir: tempDir("alone-"),
      deviceId: () => "pc-a",
      ownerSub: () => "owner-1",
      workspaceId: () => "ws-1",
      devices: () => [device("pc-a", { current: true })],
      sync: () => store(),
      isThreadEligible: () => true,
      preview: () => {},
      pull: () => {},
    });
    wires.push(alone);
    alone.recheck();
    for (let index = 0; index < 50; index++) alone.runtime(delta(`word${index} `, { itemId: "item-1" }));
    alone.runtime(textDone);
    alone.runtime(turnDone);
    expect(parse).not.toHaveBeenCalled();

    const { a, b } = await wiredPair();
    await b.close();
    let probe = 0;
    await vi.waitFor(() => {
      parse.mockClear();
      a.runtime(delta("probe ", { threadId: `probe-${probe++}`, itemId: "item-1" }));
      expect(parse).not.toHaveBeenCalled();
    });
    parse.mockClear();
    for (let index = 0; index < 50; index++) a.runtime(delta(`word${index} `, { itemId: "item-1" }));
    expect(parse).not.toHaveBeenCalled();
  });
});

describe("live chat sync with several text blocks in one turn", () => {
  it("gives each block its own preview and lands its row and clear before the next block types", async () => {
    const rows = savedRows();
    const { a, frames, log } = await wiredPair(store({ ...rows.source }));
    // As the app does: a finished block's row is saved right after its event, and the next block can follow at once.
    a.runtime(delta("Checking now. "));
    a.runtime(textDone);
    a.localCommit(rows.save("Checking now. "));
    a.runtime(delta("The result is "));
    await new Promise((resolve) => setImmediate(resolve));
    a.runtime(delta("ready."));
    a.runtime(textDone);
    a.localCommit(rows.save("The result is ready."));
    a.runtime(turnDone);
    await vi.waitFor(() => expect(log).toContain("row:The result is ready."));
    await vi.waitFor(() => expect(log.filter((line) => line.startsWith("clear:")).length).toBeGreaterThanOrEqual(2));

    expect(shown(frames)).toContain("The result is ready.");
    const ids = new Set(frames.flatMap((frame) => ("delta" in frame ? [frame.delta.itemId] : [])));
    expect(ids.size).toBe(2);
    const firstRow = log.indexOf("row:Checking now. ");
    const firstClear = log.findIndex((line) => line.startsWith("clear:"));
    const secondBlock = log.findIndex((line) => line.startsWith("delta:") && line.includes("The result"));
    expect(firstRow).toBeGreaterThanOrEqual(0);
    expect(firstRow).toBeLessThan(firstClear);
    expect(firstClear).toBeLessThan(secondBlock);
  });
});

describe("live chat sync in a window that opens mid-answer", () => {
  it("gives a fresh window the answer so far and keeps it typing", async () => {
    const { a, b, frames } = await wiredPair();
    a.runtime(delta("Hello there, "));
    a.runtime(delta("my friend. "));
    await vi.waitFor(() => expect(shown(frames).at(-1)).toMatch(/^Hello there, my/));

    // The window reloads: it starts from the server's snapshot, then takes frames as they come.
    const fresh = [...b.previews()];
    const before = frames.length;
    // Every window learns when the answer began, so rows that land later can draw below it.
    const began = frames.flatMap((frame) => ("delta" in frame ? [frame.delta.at] : []));
    expect(began[0]).toEqual(expect.any(Number));
    expect(new Set([...began, ...fresh.flatMap((frame) => ("delta" in frame ? [frame.delta.at] : []))]).size).toBe(1);
    a.runtime(delta("How are you today?\n"));
    await vi.waitFor(() => expect(shown(frames).at(-1)).toContain("How are"));
    expect(shown([...fresh, ...frames.slice(before)]).at(-1)).toBe(shown(frames).at(-1));
  });
});

describe("live chat sync of the end of an answer B cannot show yet", () => {
  it("keeps the preview until the saved answer can show, and drops it on disconnect", async () => {
    const rows = savedRows();
    let visible = false;
    const { feed, frames, receiver } = await feedToReceiver({
      source: rows.source,
      ingest: (packets) => (visible ? ingested({ applied: packets.length }) : ingested({ staged: packets.length })),
    });
    const b = receiver();
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    feed.publishDelta({ threadId: THREAD, turnId: "turn-1", itemId: "text-1", text: "The answer is 42.\n" });
    feed.publishCommit(rows.save("The answer is 42.\n"));
    await new Promise((resolve) => setImmediate(resolve));
    feed.clearPreview({ threadId: THREAD, turnId: "turn-1", reason: "completed" });
    feed.clearPreview({ threadId: "thread-2", reason: "aborted" });
    await vi.waitFor(() => expect(frames.some((frame) => frame.threadId === "thread-2")).toBe(true));
    // The question the answer follows has not reached B, so B holds the answer and must keep showing its typing.
    expect(shown(frames).at(-1)).toMatch(/^The answer is 42/);

    await b.stop();
    expect(shown(frames).at(-1)).toBe("");
  });

  it("ends the preview once B's store shows the answer", async () => {
    const rows = savedRows();
    let visible = false;
    const { feed, frames, receiver } = await feedToReceiver({
      source: rows.source,
      ingest: (packets) => (visible ? ingested({ applied: packets.length + 1 }) : ingested({ staged: packets.length })),
    });
    const b = receiver();
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    feed.publishDelta({ threadId: THREAD, turnId: "turn-1", itemId: "text-1", text: "The answer is 42.\n" });
    feed.publishCommit(rows.save("The answer is 42.\n"));
    await new Promise((resolve) => setImmediate(resolve));
    feed.clearPreview({ threadId: THREAD, turnId: "turn-1", reason: "completed" });
    visible = true;
    feed.publishCommit(rows.save("Anything else?\n"));
    await vi.waitFor(() => expect(shown(frames).at(-1)).toBe(""));
  });
});

describe("live chat sync of answers that land while B saves a batch", () => {
  it("leaves the answer being typed alone when older lines come in, and ends it when they let its saved row show", async () => {
    const rows = savedRows();
    for (const text of ["old answer", "old answer 2"]) rows.save(text);
    let shows = true;
    const { feed, frames, taken, wire } = await feedToReceiver({ source: rows.source, ingest: (packets) => ingested(shows ? { applied: packets.length } : { staged: packets.length }) });
    const b = wire();
    await vi.waitFor(() => expect(b.peers()).toEqual([{ deviceId: "pc-a", state: "connected" }]));
    feed.publishDelta({ threadId: THREAD, turnId: "turn-1", itemId: "text-1", text: "Still typing.\n" });
    await vi.waitFor(() => expect(shown(frames).at(-1)).toBe("Still typing.\n"));
    feed.answerMissing("pc-b", { v: 1, kind: "missing.ask", source: "pc-b", threadId: THREAD, first: 1, last: 1 });
    await vi.waitFor(() => expect(taken).toHaveLength(1));
    feed.publishDelta({ threadId: THREAD, turnId: "turn-1", itemId: "text-1", text: "More.\n" });
    await vi.waitFor(() => expect(shown(frames).at(-1)).toBe("Still typing.\nMore.\n"));

    shows = false;
    feed.publishCommit(rows.save("Still typing.\nMore.\n"));
    await vi.waitFor(() => expect(taken).toHaveLength(2));
    expect(shown(frames).at(-1)).toBe("Still typing.\nMore.\n");
    b.imported(THREAD, { id: "row-2", at: 12, role: "bot", kind: "text", text: "old answer 2" });
    b.landed(THREAD);
    expect(shown(frames).at(-1)).toBe("Still typing.\nMore.\n");
    b.imported(THREAD, { id: "row-3", at: 13, role: "bot", kind: "text", text: "Still typing.\nMore.\n" });
    expect(frames.at(-1)).toMatchObject({ ended: { row: "row-3", itemId: "text-1" } });
    b.landed(THREAD);
    expect(shown(frames).at(-1)).toBe("");
  });

  it.each(["fails", "is under way"])("keeps no answer of another chat when the save %s", async (when) => {
    const rows = savedRows();
    const kept = new Set<Set<unknown>>();
    const add = Set.prototype.add;
    const land = (b: LiveSyncReceiver) => {
      const spy = vi.spyOn(Set.prototype, "add").mockImplementation(function (this: Set<unknown>, value) {
        if (String(value).startsWith("elsewhere-")) kept.add(this);
        return add.call(this, value);
      });
      for (let index = 0; index < 20; index++) b.importedText("thread-2", `elsewhere-${index}`);
      spy.mockRestore();
    };
    const { feed, taken, receiver } = await feedToReceiver({ source: rows.source, ingest: (packets) => {
      if (when === "fails") throw new Error("the disk is full");
      land(b);
      return ingested({ applied: packets.length });
    } });
    const clock = new FakeClock(1_000_000);
    const b = receiver({ clock });
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    feed.publishCommit(rows.save("An answer from A."));
    await vi.waitFor(() => expect(taken).toHaveLength(1));
    if (when === "fails") {
      await vi.waitFor(() => expect(b.state()).toBe("reconnecting"));
      land(b);
    }
    expect([...kept].map((ids) => ids.size)).toEqual([]);
  });
});

describe("live chat sync of a backlog after B slept", () => {
  it("hands a returning PC every saved row it missed, paced by its connection", async () => {
    const rows = savedRows();
    const { feed, taken, receiver } = await feedToReceiver({ source: rows.source });
    const first = receiver();
    first.start();
    await vi.waitFor(() => expect(first.state()).toBe("connected"));
    const cursor = first.cursor();
    await first.stop();
    await vi.waitFor(() => expect(feed.stats().clients).toBe(0));

    for (let index = 0; index < 96; index++) feed.publishCommit(rows.save(`row ${index} `, 32 * 1024));
    await new Promise((resolve) => setImmediate(resolve));
    const back = receiver({ initialCursor: cursor! });
    back.start();
    await vi.waitFor(() => expect(taken).toHaveLength(96), { timeout: 10_000 });
    expect(feed.stats().evictedSlowClients).toBe(0);
    expect(back.state()).toBe("connected");
  });
});

describe("live chat sync of lines that come in while B saves one", () => {
  async function holdFirstSave(refused?: number, extra: Partial<LiveSyncReceiverOptions> = {}) {
    const rows = savedRows();
    const order: string[] = [];
    const cards = vi.fn();
    let finish = () => {};
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const { feed, server, receiver } = await feedToReceiver({ source: rows.source, ingest: async (packets) => {
      const lines = packets.map(({ seq }) => seq);
      if (refused && lines.includes(refused)) return ingested({ rejected: lines.length });
      order.push(`saves ${lines}`);
      if (order.length === 1) await held;
      return ingested({ applied: lines.length, staged: lines.length });
    } });
    const b = receiver({ onCard: cards, onDelta: () => order.push("types"), ...extra });
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    const line = async () => {
      feed.publishCommit(rows.save("line"));
      await new Promise((resolve) => setImmediate(resolve));
    };
    await line();
    await vi.waitFor(() => expect(order).toEqual(["saves 1"]));
    const release = async () => {
      // B reads a card at once, so all that was sent before it has arrived too.
      feed.sendCard("pc-b", { v: 1, kind: "card.claim", source: "pc-a", threadId: THREAD, cardId: "question", seq: 1 });
      await vi.waitFor(() => expect(cards).toHaveBeenCalled());
      finish();
    };
    const mend = () => { refused = undefined; };
    return { feed, server, b, line, order, release, mend };
  }

  it("saves them together, in order and not past what is typed in between", async () => {
    const { feed, b, line, order, release } = await holdFirstSave();
    for (let index = 0; index < 4; index++) await line();
    feed.publishDelta({ threadId: THREAD, turnId: "turn-1", itemId: "text-1", text: "And then.\n" });
    await line();
    await line();
    await release();
    await vi.waitFor(() => expect(order.at(-1)).toMatch(/7$/));
    expect(order).toEqual(["saves 1", "saves 2,3,4,5", "types", "saves 6,7"]);
    await vi.waitFor(() => expect(b.cursor()).toMatch(/:7$/));
  });

  it("saves every good one when one of them is refused", async () => {
    const { line, order, release } = await holdFirstSave(3);
    for (let index = 0; index < 3; index++) await line();
    await release();
    await vi.waitFor(() => expect(order.at(-1)).toBe("saves 4"));
    expect(order).toEqual(["saves 1", "saves 2", "saves 4"]);
  });

  it.each(["a later line", "the end of the typing"])("gets a refused line again on the next connection when %s came behind it", async (behind) => {
    const { feed, server, line, order, release, mend } = await holdFirstSave(3);
    await line();
    await line();
    if (behind === "a later line") await line();
    else feed.clearPreview({ threadId: THREAD, reason: "completed" });
    await release();
    const last = behind === "a later line" ? "saves 4" : "saves 2";
    await vi.waitFor(() => expect(order.at(-1)).toBe(last));
    mend();
    server.closeAllConnections();
    await vi.waitFor(() => expect(order.slice(order.indexOf(last) + 1).join()).toContain("saves 3"));
  });

  it("replays the refused line without the lines saved after it", async () => {
    const { server, b, line, order, release, mend } = await holdFirstSave(3, { onMissing: vi.fn() });
    for (let index = 0; index < 4; index++) await line();
    await release();
    await vi.waitFor(() => expect(order.at(-1)).toBe("saves 5"));
    expect(b.cursor()).toMatch(/:2$/);
    mend();
    server.closeAllConnections();
    await vi.waitFor(() => expect(b.cursor()).toMatch(/:5$/));
    await line();
    await vi.waitFor(() => expect(b.cursor()).toMatch(/:6$/));
    expect(order.slice(order.indexOf("saves 5") + 1)).toEqual(["saves 3", "saves 6"]);
  });

  it("keeps the new connection when the old one ends behind a slow save", async () => {
    const clock = new FakeClock(1_000_000);
    const { feed, b, line, order, release } = await holdFirstSave(undefined, { clock, staleMs: 45_000 });
    await line();
    clock.advance(45_000);
    expect(b.state()).toBe("reconnecting");
    await vi.waitFor(() => expect(feed.stats().clients).toBe(0));
    clock.advance(20);
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    await line();
    await release();
    await vi.waitFor(() => expect(order.at(-1)).toMatch(/3$/));
    expect(b.state()).toBe("connected");
  });
});

describe("live chat sync of a deleted chat", () => {
  it("sends the deletion the chat sync store committed for a chat this PC no longer has", async () => {
    const rows = savedRows();
    const { feed, taken, receiver } = await feedToReceiver({ source: rows.source, isThreadEligible: () => false });
    const b = receiver();
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    feed.publishCommit({ ...rows.save("deleted"), deleted: true });
    await vi.waitFor(() => expect(taken).toHaveLength(1));
  });

  it("sends nothing else for a chat this PC does not share", async () => {
    const rows = savedRows();
    const { feed, taken, receiver } = await feedToReceiver({ source: rows.source, isThreadEligible: () => false });
    const b = receiver();
    b.start();
    await vi.waitFor(() => expect(b.state()).toBe("connected"));
    feed.publishCommit(rows.save("private"));
    feed.publishCommit({ ...rows.save("deleted"), deleted: true });
    await vi.waitFor(() => expect(taken.length).toBeGreaterThan(0));
    expect(taken.map((packet) => packet.seq)).toEqual([2]);
  });
});
