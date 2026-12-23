import { appendFileSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Message } from "../store.ts";
import { listDevices, writeDeviceRecord } from "../device-sync.ts";
import { FakeDrive } from "../testing/fake-drive.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import type { RawSyncPacket } from "../thread-sync-v2-engine.ts";
import type { LocalCommitNotice, LiveIngestResult, LivePacketBatch, LiveThreadProgress } from "../thread-sync-v2-store.ts";
import type { LiveSyncDeltaFrame } from "./protocol.ts";
import type { PeerNodeCallArgs, PeerNodeInit, PeerSnapshot } from "./testing/peer-node.ts";

interface PeerHandle {
  info: { deviceId: string; writerId: string; publicKey: string; port: number };
  url: string;
  call<T>(method: string, args?: PeerNodeCallArgs): Promise<T>;
  snapshot(): Promise<PeerSnapshot>;
  close(): Promise<void>;
}

const roots: string[] = [];
const handles: PeerHandle[] = [];
const servers: Server[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
}

async function startFakeDriveBridge() {
  const drive = new FakeDrive();
  drive.root();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (key.toLowerCase() === "host" || value === undefined) continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
      void drive.fetch(`https://www.googleapis.com${req.url ?? "/"}`, { method, headers, body }).then(async (response) => {
        const outHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => { outHeaders[key] = value; });
        res.writeHead(response.status, outHeaders);
        res.end(Buffer.from(await response.arrayBuffer()));
      }, (error: Error) => {
        res.writeHead(500);
        res.end(error.message);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  // SAFETY: Server is listening on an IPv4 loopback TCP port.
  const port = (server.address() as AddressInfo).port;
  return { drive, url: `http://127.0.0.1:${port}` };
}

async function spawnPeer(init: PeerNodeInit): Promise<PeerHandle> {
  const worker = new Worker(new URL("./testing/peer-node.ts", import.meta.url), {
    workerData: init,
    env: { ...process.env, OMB_DATA_DIR: init.dataDir },
    execArgv: ["--experimental-strip-types"],
  });
  let seq = 0;
  let gone: Error | null = null;
  type PeerReplyValue =
    | PeerHandle["info"]
    | PeerSnapshot
    | LiveIngestResult
    | { message: Message; sentNs: string }
    | { message: Message | null; sentNs: string }
    | { sentNs: string[] }
    | { packets: RawSyncPacket[] }
    | string
    | number
    | boolean
    | null;
  const pending = new Map<number, { resolve: (value: PeerReplyValue) => void; reject: (error: Error) => void }>();
  worker.on("message", ({ id, value, error }: { id: number; value: PeerReplyValue; error?: string }) => {
    const entry = pending.get(id);
    pending.delete(id);
    if (error) entry?.reject(new Error(error));
    else entry?.resolve(value);
  });
  worker.on("error", (error) => {
    gone = error instanceof Error ? error : new Error(String(error));
    for (const entry of pending.values()) entry.reject(gone);
    pending.clear();
  });
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    gone = new Error(`peer worker exited (${code})`);
    for (const entry of pending.values()) entry.reject(gone);
    pending.clear();
    resolve();
  }));
  function call<T>(method: string, args: PeerNodeCallArgs = {}): Promise<T> {
    if (gone) return Promise.reject(gone);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      // SAFETY: Test callers match each peer worker command with its response contract.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const info = await call<PeerHandle["info"]>("info");
  const handle: PeerHandle = {
    info,
    url: `http://127.0.0.1:${info.port}`,
    call,
    snapshot: () => call<PeerSnapshot>("snapshot"),
    async close() {
      const timer = setTimeout(() => void worker.terminate(), 10_000);
      try {
        await call("close").catch(() => {});
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  handles.push(handle);
  return handle;
}

function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

async function setupSeededPair(options: { autoBroadcastCommits?: boolean; writerA?: string; writerB?: string } = {}) {
  const { drive, url: driveBaseUrl } = await startFakeDriveBridge();
  const rootA = tempDir("live-e2e-a-");
  const rootB = tempDir("live-e2e-b-");
  const a = await spawnPeer({
    dataDir: join(rootA, "data"),
    mirrorDir: join(rootA, "mirror"),
    deviceId: "pc-a",
    ownerSub: "owner-1",
    workspaceId: "ws-1",
    driveBaseUrl,
    writerId: options.writerA ?? "1a000000-0000-4000-8000-000000000000",
    autoBroadcastCommits: options.autoBroadcastCommits ?? true,
  });
  const b = await spawnPeer({
    dataDir: join(rootB, "data"),
    mirrorDir: join(rootB, "mirror"),
    deviceId: "pc-b",
    ownerSub: "owner-1",
    workspaceId: "ws-1",
    driveBaseUrl,
    writerId: options.writerB ?? "fc000000-0000-4000-8000-000000000000",
    autoBroadcastCommits: false,
  });
  await a.call("allowPeer", { peerDeviceId: "pc-b", peerPublicKey: b.info.publicKey });
  await b.call("allowPeer", { peerDeviceId: "pc-a", peerPublicKey: a.info.publicKey });

  // Seed one shared message through Drive so both peers start from identical state.
  await a.call("append", { role: "user", text: "Seed message", at: 1000 });
  await a.call("flush");
  await a.call("driveSync");
  await b.call("driveSync");
  await b.call("pull");
  await b.call("clearRecorded");
  await a.call("clearRecorded");
  return { drive, a, b };
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

describe("live-sync two-loopback-PC integration", () => {
  it("keeps a steered pick after another steer linked and closed on a PC loading the chat later", async () => {
    const { url: driveBaseUrl } = await startFakeDriveBridge();
    const pc = (deviceId: string) => {
      const root = tempDir("live-card-");
      return spawnPeer({ dataDir: join(root, "data"), mirrorDir: join(root, "mirror"), deviceId, ownerSub: "owner-1", workspaceId: "ws-1", driveBaseUrl });
    };
    const a = await pc("pc-a");
    const threadId = "thread-shared";
    const { message } = await a.call<{ message: Message }>("append", { role: "bot", text: "Ready", at: 1000 });
    await a.call("prepareCard", { id: "question", parentId: message.id });
    await a.call("tap", { threadId, text: "Check the build" });
    await a.call("tap", { threadId, id: "question", text: "Yes" });
    await a.call("flush");
    await a.call("driveSync");
    const b = await pc("pc-b");
    await b.call("driveSync");
    await b.call("pull");
    const rows = await b.call<Message[]>("rows");
    const { openQuestions } = await vi.importActual<{ openQuestions(chat: { messages: Message[] }): readonly Message[] }>("../../src/lib/open-question.ts");
    const previous = rows.find(row => row.text === "Check the build");
    const pick = rows.find(row => row.text === "Yes");
    expect(previous).toMatchObject({ steered: true, parentId: rows.find(row => row.text === "Still working")!.id });
    expect(pick).toMatchObject({ steered: true, parentId: previous!.id });
    expect({ link: pick?.answersCard, saved: rows.find(row => row.id === "question")?.card?.answered,
      open: openQuestions({ messages: rows }).map(row => row.id) }).toEqual({ link: "question", saved: "Yes", open: [] });
  });

  it("streams masked assistant deltas with low latency and zero DB writes per token, lands committed rows directly, and converges with zero Drive duplicates", async () => {
    // Reference exported store types to keep the public v2 contract covered.
    const _contractCheck: [LocalCommitNotice | null, LiveThreadProgress | null, LivePacketBatch | null] = [null, null, null];
    expect(_contractCheck.length).toBe(3);

    const { drive, a, b } = await setupSeededPair();
    const uploadsBeforeLive = drive.uploads.length;

    await b.call("connect", { peerDeviceId: "pc-a", peerWriterId: a.info.writerId, peerUrl: a.url });
    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.receiverState).toBe("connected");
      expect(snap.hellos.length).toBe(1);
    });

    const commitSent: Array<{ id: string; sentNs: bigint }> = [];
    const q = await a.call<{ message: Message; sentNs: string }>("append", { role: "user", text: "Explain live sync", at: 2000 });
    commitSent.push({ id: q.message.id, sentNs: BigInt(q.sentNs) });
    await vi.waitFor(async () => {
      expect((await b.snapshot()).allIds).toContain(q.message.id);
    });

    const rowsBeforeDeltas = (await b.snapshot()).messageCount;
    const rawSecret = "sk-ant-api03-9999999999abcdef999999";
    const deltaBatch: Array<{ text: string; streamKind?: string }> = [];
    const assistantIndices: number[] = [];
    for (let i = 0; i < 60; i++) {
      assistantIndices.push(deltaBatch.length);
      deltaBatch.push({ text: `chunk${i} ` });
    }
    // Interleave a reasoning delta that must be suppressed.
    deltaBatch.push({ text: "internal reasoning must not cross", streamKind: "reasoning_text" });
    // Split a secret across two chunks so redaction masks it cleanly.
    deltaBatch.push({ text: "token sk-ant" });
    deltaBatch.push({ text: "-api03-9999999999abcdef999999 ok" });

    const { sentNs } = await a.call<{ sentNs: string[] }>("emitDeltas", { turnId: "turn-1", itemId: "item-1", deltas: deltaBatch });
    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.deltas.length).toBeGreaterThanOrEqual(61);
      expect(snap.deltas.map((entry) => entry.frame.text).join("")).toContain("ok");
    });

    const midSnap = await b.snapshot();
    // Zero DB rows added per streaming token.
    expect(midSnap.messageCount).toBe(rowsBeforeDeltas);
    expect(midSnap.deltas.every((entry) => entry.messageCountAtReceipt === rowsBeforeDeltas)).toBe(true);
    const combinedPreview = midSnap.deltas.map((entry) => entry.frame.text).join("");
    for (let i = 0; i < 60; i++) expect(combinedPreview).toContain(`chunk${i} `);
    expect(combinedPreview).not.toContain("internal reasoning");
    expect(combinedPreview).not.toContain(rawSecret);
    expect(combinedPreview).toContain("redacted");

    // First-delta and p95 latency across the 60 unheld assistant chunks.
    const deltaLatenciesMs = assistantIndices.map((idx, order) => {
      const emitted = BigInt(sentNs[idx]!);
      const received = BigInt(midSnap.deltas[order]!.receivedNs);
      return Math.max(0, Number(received - emitted) / 1e6);
    });
    const sortedDeltas = [...deltaLatenciesMs].sort((x, y) => x - y);
    const firstDeltaMs = deltaLatenciesMs[0]!;
    const p95DeltaMs = percentile(sortedDeltas, 95);
    expect(firstDeltaMs).toBeLessThan(100);
    expect(p95DeltaMs).toBeLessThan(1000);

    // Append tool start, patch it complete, and append the final assistant answer.
    const tool = await a.call<{ message: Message; sentNs: string }>("append", {
      role: "bot", kind: "activity", text: "Checking", at: 2100, tool: { name: "search" },
    });
    commitSent.push({ id: tool.message.id, sentNs: BigInt(tool.sentNs) });
    await vi.waitFor(async () => {
      expect((await b.snapshot()).allIds).toContain(tool.message.id);
    });

    const patched = await a.call<{ message: Message; sentNs: string }>("patch", {
      id: tool.message.id, tool: { name: "search", ok: true },
    });
    commitSent.push({ id: patched.message.id, sentNs: BigInt(patched.sentNs) });
    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.activePath.find((row) => row.id === tool.message.id)?.toolOk).toBe(true);
    });

    const finalMsg = await a.call<{ message: Message; sentNs: string }>("append", {
      role: "bot", kind: "text", text: "Live sync delivered every word.", at: 2200,
    });
    commitSent.push({ id: finalMsg.message.id, sentNs: BigInt(finalMsg.sentNs) });
    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.allIds).toContain(finalMsg.message.id);
      expect(snap.clears.some((clear) => clear.reason === "completed")).toBe(true);
    });

    const beforeDrive = await b.snapshot();
    const snapA = await a.snapshot();
    expect(beforeDrive.activePath).toEqual(snapA.activePath);
    expect(beforeDrive.quarantineCount).toBe(0);
    expect(beforeDrive.gzipFiles).toEqual([]);
    expect(beforeDrive.headCount).toBe(1); // only the initial seed head from Drive
    expect(beforeDrive.fileCount).toBe(0);
    expect(drive.uploads.length).toBe(uploadsBeforeLive);

    const commitLatenciesMs = commitSent.map(({ id, sentNs: emitted }, index) => {
      const event = index === 2
        ? beforeDrive.commitEvents.find((item) => item.type === "message.patch" && item.messageId === id)
        : beforeDrive.commitEvents.find((item) => item.type === "message" && item.messageId === id);
      return event ? Math.max(0, Number(BigInt(event.receivedNs) - emitted) / 1e6) : -1;
    });
    expect(commitLatenciesMs.every((ms) => ms >= 0 && ms < 1000)).toBe(true);
    const sortedCommits = [...commitLatenciesMs].sort((x, y) => x - y);
    console.log(
      `[live-sync-bench] deltas=${deltaLatenciesMs.length} firstMs=${firstDeltaMs.toFixed(2)} medianMs=${percentile(sortedDeltas, 50).toFixed(2)} p95Ms=${p95DeltaMs.toFixed(2)} maxMs=${sortedDeltas.at(-1)!.toFixed(2)} commits=${commitLatenciesMs.length} commitFirstMs=${commitLatenciesMs[0]!.toFixed(2)} commitMedianMs=${percentile(sortedCommits, 50).toFixed(2)} commitMaxMs=${sortedCommits.at(-1)!.toFixed(2)}`,
    );

    // Subsequent Drive sync must add zero duplicate messages, zero changes, and zero quarantines.
    await a.call("settle");
    await a.call("driveSync");
    expect(drive.uploads.length).toBeGreaterThan(uploadsBeforeLive);
    await b.call("driveSync");
    await b.call("pull");

    const afterDrive = await b.snapshot();
    expect(afterDrive.messageCount).toBe(beforeDrive.messageCount);
    expect(afterDrive.packetCount).toBe(beforeDrive.packetCount);
    expect(afterDrive.changeCount).toBe(beforeDrive.changeCount);
    expect(afterDrive.quarantineCount).toBe(0);
    expect(afterDrive.activePath).toEqual(snapA.activePath);
  });

  it("holds an out-of-order child range until its parent arrives, then converges cleanly with Drive", async () => {
    const { a, b } = await setupSeededPair({ autoBroadcastCommits: false });
    const seedEnd = (await a.snapshot()).packetCount;
    const baseB = await b.snapshot();

    const parent = await a.call<{ message: Message }>("append", { role: "user", text: "Parent", at: 3000 });
    const afterParent = (await a.call<{ packets: RawSyncPacket[] }>("localPackets", { afterSeq: seedEnd })).packets;
    const child = await a.call<{ message: Message }>("append", { role: "bot", text: "Child", at: 3100 });
    const allNew = (await a.call<{ packets: RawSyncPacket[] }>("localPackets", { afterSeq: seedEnd })).packets;
    const childOnly = allNew.slice(afterParent.length);

    const holdRes = await b.call<LiveIngestResult>("ingest", { writerId: a.info.writerId, packets: childOnly });
    expect(holdRes.staged).toBe(childOnly.length);
    expect(holdRes.applied).toBe(0);
    const heldSnap = await b.snapshot();
    expect(heldSnap.messageCount).toBe(baseB.messageCount);
    expect(heldSnap.pendingCount).toBe(childOnly.length);

    const landRes = await b.call<LiveIngestResult>("ingest", { writerId: a.info.writerId, packets: afterParent });
    expect(landRes.applied).toBe(afterParent.length + childOnly.length);
    const landedSnap = await b.snapshot();
    expect(landedSnap.allIds).toContain(parent.message.id);
    expect(landedSnap.allIds).toContain(child.message.id);
    expect(landedSnap.pendingCount).toBe(0);

    await a.call("settle");
    await a.call("driveSync");
    await b.call("driveSync");
    await b.call("pull");
    const afterDrive = await b.snapshot();
    expect(afterDrive.messageCount).toBe(landedSnap.messageCount);
    expect(afterDrive.quarantineCount).toBe(0);
    expect(afterDrive.activePath).toEqual((await a.snapshot()).activePath);
  });

  it("defers projection while B is busy during simultaneous writes, then settles and preserves both histories", async () => {
    const { a, b } = await setupSeededPair();
    const seedLeaf = (await a.snapshot()).leaf;
    await b.call("connect", { peerDeviceId: "pc-a", peerWriterId: a.info.writerId, peerUrl: a.url });
    await vi.waitFor(async () => expect((await b.snapshot()).receiverState).toBe("connected"));

    await b.call("setRunning", { running: true });
    const msgA = await a.call<{ message: Message }>("append", { role: "user", text: "Written on A", at: 4000, parentId: seedLeaf });

    // Wait for B to stage A's packets while busy, without projecting the row into messages.
    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.pendingCount).toBeGreaterThan(0);
    });
    const busySnap = await b.snapshot();
    expect(busySnap.allIds).not.toContain(msgA.message.id);

    // Meanwhile B appends its own message from the same seed parent.
    const msgB = await b.call<{ message: Message }>("append", { role: "user", text: "Written on B", at: 4100, parentId: seedLeaf });

    // Release busy and settle B: deferred remote packets project cleanly and both rows remain.
    await b.call("setRunning", { running: false });
    await b.call("settle");

    const settledB = await b.snapshot();
    expect(settledB.pendingCount).toBe(0);
    expect(settledB.allIds).toContain(msgA.message.id);
    expect(settledB.allIds).toContain(msgB.message.id);
    expect(settledB.quarantineCount).toBe(0);

    // After Drive exchange both PCs keep both messages with identical active paths and zero quarantines.
    await b.call("driveSync");
    await a.call("settle");
    await a.call("driveSync");
    await a.call("pull");
    await a.call("settle");
    await a.call("driveSync");
    await b.call("driveSync");
    await b.call("pull");

    const finalA = await a.snapshot();
    const finalB = await b.snapshot();
    expect(finalA.allIds).toEqual(expect.arrayContaining([msgA.message.id, msgB.message.id]));
    expect(finalB.allIds).toEqual(expect.arrayContaining([msgA.message.id, msgB.message.id]));
    expect(finalA.quarantineCount).toBe(0);
    expect(finalB.quarantineCount).toBe(0);
    const stripNotices = (snap: PeerSnapshot) => snap.activePath.filter((row) => !(row.kind === "activity" && row.toolOk === false)).map((row) => row.id);
    expect(stripNotices(finalB)).toEqual(stripNotices(finalA));
  });

  it("resumes missed committed packets by cursor and stops delivery immediately on peer revocation", async () => {
    const { a, b } = await setupSeededPair();
    await b.call("connect", { peerDeviceId: "pc-a", peerWriterId: a.info.writerId, peerUrl: a.url });
    await vi.waitFor(async () => expect((await b.snapshot()).receiverState).toBe("connected"));

    const m1 = await a.call<{ message: Message }>("append", { role: "user", text: "Before drop", at: 5000 });
    await vi.waitFor(async () => expect((await b.snapshot()).allIds).toContain(m1.message.id));
    const cursor = (await b.snapshot()).receiverCursor;
    expect(cursor).toBeTruthy();

    // Disconnect B, emit a commit on A, and reconnect with the saved cursor.
    await b.call("disconnect");
    const m2 = await a.call<{ message: Message }>("append", { role: "user", text: "While disconnected", at: 5100 });
    await b.call("connect", { peerDeviceId: "pc-a", peerWriterId: a.info.writerId, peerUrl: a.url, initialCursor: cursor });
    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.allIds).toContain(m2.message.id);
      expect(snap.hellos.at(-1)?.resumed).toBe(true);
    });

    // Start a live preview on B, then revoke B on A.
    await a.call("emitDeltas", { turnId: "turn-rev", itemId: "item-rev", deltas: [{ text: "In flight " }] });
    await vi.waitFor(async () => expect((await b.snapshot()).deltas.some((entry) => entry.frame.text === "In flight ")).toBe(true));

    await a.call("revokePeer", { peerDeviceId: "pc-b" });
    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.receiverState).not.toBe("connected");
      expect(snap.rejections.some((entry) => entry.status === 403)).toBe(true);
      expect(snap.clears.some((clear) => clear.reason === "disconnected")).toBe(true);
    });

    const m3 = await a.call<{ message: Message }>("append", { role: "user", text: "After revoke", at: 5200 });
    await a.call("emitDeltas", { turnId: "turn-rev", itemId: "item-rev", deltas: [{ text: "must-not-arrive" }] });
    await b.call("disconnect");
    await b.call("connect", { peerDeviceId: "pc-a", peerWriterId: a.info.writerId, peerUrl: a.url });
    await vi.waitFor(async () => expect((await b.snapshot()).rejections.length).toBeGreaterThanOrEqual(2));

    const afterRevoke = await b.snapshot();
    expect(afterRevoke.allIds).not.toContain(m3.message.id);
    expect(afterRevoke.deltas.map((entry) => entry.frame.text).join("")).not.toContain("must-not-arrive");
  });
});

describe("live chat sync through the app's wired entry points", () => {
  it.each([false, true])("dispatches one answer across two PCs before replication (group: %s)", async (group) => {
    const { a, b } = await wiredPair();
    const card = { id: "question", threadId: group ? "room-shared" : "thread-shared", group };
    for (const pc of [a, b]) {
      await pc.call("publishRecord");
      await pc.call("setAutoBroadcast", { autoBroadcastCommits: false });
      await pc.call("prepareCard", card);
    }
    for (const pc of [a, b]) await pc.call("recheck");
    for (const pc of [a, b]) await vi.waitFor(async () => expect((await pc.snapshot()).wirePeers[0]?.state).toBe("connected"));
    const tap = (pc: PeerHandle, text: string) => pc.call<{ starts: number; status: number; answered: string }>("tap", { ...card, text });
    const [first, second] = await Promise.all([tap(a, "Yes"), tap(b, "Yes")]);
    expect(first.starts + second.starts).toBe(1);
    expect([first.status, second.status].sort()).toEqual([202, 409]);
    expect([first.answered, second.answered]).toEqual(["Yes", "Yes"]);
    const other = first.starts ? b : a;
    const rows = await other.call<Message[]>("rows", card);
    expect(rows.some(row => row.answersCard === card.id)).toBe(false);
    expect(await tap(other, "No")).toEqual({ starts: 0, status: 409, answered: "Yes" });
  });

  async function wiredPair(relay = false) {
    const { drive, url: driveBaseUrl } = await startFakeDriveBridge();
    const deviceFolder = tempDir("live-wired-devices-");
    const rootA = tempDir("live-wired-a-");
    const rootB = tempDir("live-wired-b-");
    const peer = (root: string, deviceId: string, writerId: string) => spawnPeer({
      dataDir: join(root, "data"),
      mirrorDir: join(root, "mirror"),
      deviceId,
      ownerSub: "owner-1",
      workspaceId: "ws-1",
      driveBaseUrl,
      writerId,
      wired: { deviceFolder, relay },
    });
    const a = await peer(rootA, "pc-a", "1a000000-0000-4000-8000-000000000000");
    const b = await peer(rootB, "pc-b", "fc000000-0000-4000-8000-000000000000");
    await a.call("setPeerPort", { peerDeviceId: "pc-b", port: b.info.port });
    await b.call("setPeerPort", { peerDeviceId: "pc-a", port: a.info.port });
    await a.call("append", { role: "user", text: "Seed message", at: 1000 });
    await a.call("flush");
    await a.call("driveSync");
    await b.call("driveSync");
    await b.call("pull");
    return { drive, a, b, deviceFolder, peer };
  }

  const question = { id: "question", threadId: "thread-shared" };
  const pick = (pc: PeerHandle, text: string, holdAfterWrite = false) => pc.call<{ starts: number; status: number; answered: string }>("tap", { ...question, text, holdAfterWrite });
  const state = (pc: PeerHandle) => pc.call<{ claims: number; pendingClaims: number; blocked: boolean; loaded: boolean; strayReplies: number }>("cardState");
  async function prepare(pcs: PeerHandle[]) {
    for (const pc of pcs) {
      await pc.call("setAutoBroadcast", { autoBroadcastCommits: false });
      await pc.call("prepareCard", question);
      await pc.call("publishRecord");
    }
  }

  async function connect(pcs: PeerHandle[]) {
    for (const pc of pcs) await pc.call("recheck");
    for (const pc of pcs) await vi.waitFor(async () => {
      expect((await pc.snapshot()).wirePeers.map(peer => peer.state)).toEqual(pcs.slice(1).map(() => "connected"));
    });
  }

  it("delivers a pick promptly when a connected PC freezes without closing", async () => {
    const { a, b } = await wiredPair();
    await prepare([a, b]);
    await connect([a, b]);
    const times = (await a.call<number[]>("claimTimes", question)).sort((x, y) => x - y);
    expect((await state(b)).claims).toBe(times.length);
    await b.call("freeze");
    const start = performance.now();
    expect((await pick(a, "Yes")).starts).toBe(1);
    const elapsed = performance.now() - start;
    if (process.env.LIVE_SYNC_REPORT) appendFileSync(process.env.LIVE_SYNC_REPORT,
      `[card] claim_rtt_ms=${percentile(times, 50).toFixed(3)}/${percentile(times, 95).toFixed(3)} frozen_peer_pick_ms=${elapsed.toFixed(2)}\n`);
    // the pick waits 75 ms for the frozen PC; the next longer wait is the 1 s reconnect
    expect(elapsed).toBeLessThan(500);
  }, 60_000);

  it("answers a claim while an earlier row is still saving", async () => {
    const { a, b } = await wiredPair();
    await prepare([a, b]);
    await connect([a, b]);
    await pick(b, "No");
    await b.call("hold");
    await a.call("setAutoBroadcast", { autoBroadcastCommits: true });
    await a.call("append", { role: "bot", text: "Still working" });
    await a.call("flush");
    await vi.waitFor(async () => expect((await state(b)).blocked).toBe(true));
    const pending = pick(a, "Yes");
    try {
      await vi.waitFor(async () => expect((await state(b)).claims).toBe(1));
      expect(await pending).toMatchObject({ status: 409, answered: "No" });
    } finally {
      await b.call("release");
      await pending;
    }
  });

  it("answers a claim without loading a cold transcript", async () => {
    const { a, b } = await wiredPair();
    await prepare([a, b]);
    await connect([a, b]);
    await b.call("evict");
    expect((await state(b)).loaded).toBe(false);
    expect((await pick(a, "Yes")).starts).toBe(1);
    expect(await state(b)).toMatchObject({ claims: 1, loaded: false });
  });

  it.each(["offline", "closed"])("a fresh counter cannot beat an answer already sending (%s)", async (start) => {
    const { a, b } = await wiredPair();
    await prepare([a, b]);
    await b.call("claimTimes", question);
    if (start === "closed") {
      await connect([a, b]);
      await a.call("freeze");
    }
    await b.call("hold");
    const first = pick(b, "No");
    try {
      if (start === "closed") {
        await vi.waitFor(async () => expect((await state(a)).claims).toBe(1));
        await a.call("setPeerPort", { peerDeviceId: "pc-b", port: 0 });
        await a.call("recheck");
        await a.call("freeze", { running: false });
        await a.call("setPeerPort", { peerDeviceId: "pc-b", port: b.info.port });
      }
      await vi.waitFor(async () => expect((await state(b)).blocked).toBe(true));
      await connect([a, b]);
      const later = pick(a, "Yes");
      await vi.waitFor(async () => expect((await state(a)).pendingClaims).toBe(1));
      for (const pc of [a, b]) {
        const rows = await pc.call<Message[]>("rows", question);
        expect(rows.some(row => row.answersCard === question.id)).toBe(false);
      }
      await b.call("release");
      const other = await later;
      expect((await first).starts + other.starts).toBe(1);
      expect(other).toMatchObject({ status: 409, answered: "No" });
    } finally {
      await b.call("release");
    }
  });

  it("uses the new relay connection for replies when the old one still accepts writes", async () => {
    const { a, b, deviceFolder } = await wiredPair(true);
    await prepare([a, b]);
    await pick(b, "No");
    await a.call("setPeerPort", { peerDeviceId: "pc-b", port: 0 });
    for (const pc of [a, b]) await pc.call("recheck");
    await vi.waitFor(() => {
      expect(listDevices(deviceFolder, "pc-a", Date.now()).filter(pc => pc.syncRelayHost)).toHaveLength(2);
    }, { timeout: 5_000 });
    await b.call("recheck");
    await a.call("allowPeer", { peerDeviceId: "pc-b", peerPublicKey: b.info.publicKey });
    await a.call("connect", { peerDeviceId: "pc-b", peerWriterId: b.info.writerId, peerUrl: b.url, retryMinMs: 60_000 });
    await vi.waitFor(async () => expect((await a.snapshot()).receiverState).toBe("connected"));
    await a.call("setPeerPort", { peerDeviceId: "pc-b", port: b.info.port });
    await connect([a, b]);
    let settled = false;
    const pending = pick(a, "Yes").then(result => { settled = true; return result; });
    try {
      await vi.waitFor(async () => expect(settled || (await state(a)).strayReplies > 0).toBe(true));
      expect((await state(a)).strayReplies).toBe(0);
      expect(await pending).toMatchObject({ status: 409, answered: "No" });
      await vi.waitFor(async () => expect((await a.snapshot()).receiverState).not.toBe("connected"));
    } finally {
      await a.call("disconnect");
      if (!settled) await a.call("setPeerPort", { peerDeviceId: "pc-b", port: 0 });
      if (!settled) await a.call("recheck");
      await pending;
    }
  });

  it("settles two of three simultaneous picks before the winning engine returns", async () => {
    const { a, b, peer } = await wiredPair();
    const c = await peer(tempDir("live-wired-c-"), "pc-c", "cc000000-0000-4000-8000-000000000000");
    const pcs = [a, b, c];
    for (const pc of pcs) for (const other of pcs) {
      if (pc !== other) await pc.call("setPeerPort", { peerDeviceId: other.info.deviceId, port: other.info.port });
    }
    await prepare(pcs);
    await connect(pcs);
    for (const pc of pcs) await pc.call("hold");
    const replies: number[] = [];
    const picks = pcs.map(async pc => {
      const result = await pick(pc, "Yes", true);
      replies.push(result.status);
      return result;
    });
    try {
      await vi.waitFor(async () => expect((await Promise.all(pcs.map(state))).filter(s => s.blocked)).toHaveLength(1));
      await vi.waitFor(async () => expect((await Promise.all(pcs.map(state))).map(s => s.claims)).toEqual([2, 2, 2]));
      await vi.waitFor(() => expect(replies).toEqual([409, 409]));
    } finally {
      for (const pc of pcs) await pc.call("release");
    }
    expect((await Promise.all(picks)).map(p => p.starts).sort()).toEqual([0, 0, 1]);
  });

  it("replays only the saved reply to a fresh window after a busy peer settles", async () => {
    const { a, b } = await wiredPair();
    for (const peer of [a, b]) await peer.call("publishRecord");
    for (const peer of [a, b]) await peer.call("recheck");
    await vi.waitFor(async () => expect((await b.snapshot()).wirePeers).toEqual([{ deviceId: "pc-a", state: "connected" }]));
    await b.call("setRunning", { running: true });
    const turn = { threadId: "thread-shared", turnId: "turn-1" };
    const text = "Finished on A";
    await a.call("runtime", { text, events: [
      { ...turn, type: "content.delta", delta: text },
      { ...turn, type: "item.completed", itemType: "assistant_text" },
      { ...turn, type: "turn.completed", ok: true },
    ] });
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    const busy = await b.snapshot();
    expect(busy.replay).toMatchObject([{ delta: { text } }]);
    expect(busy.activePath.some((row) => row.text === text)).toBe(false);
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const fresh = await b.snapshot();
    const client = "../../src/lib/live-sync-preview.ts";
    type Preview = { text: string };
    type PreviewState = { byThread: Record<string, Record<string, Preview>> };
    const { applyPeerPreviewDelta, createPeerPreviewState, peerPreviewsForThread }: {
      createPeerPreviewState(): PreviewState;
      applyPeerPreviewDelta(state: PreviewState, delta: Omit<LiveSyncDeltaFrame, "v" | "kind">, anchor: string | null): PreviewState;
      peerPreviewsForThread(state: PreviewState, threadId: string): Preview[];
    } = await import(client);
    let ui = createPeerPreviewState();
    for (const frame of fresh.replay) if ("delta" in frame) ui = applyPeerPreviewDelta(ui, frame.delta, fresh.leaf);
    expect(fresh.activePath.filter((row) => row.text === text)).toHaveLength(1);
    expect(peerPreviewsForThread(ui, turn.threadId)).toEqual([]);
    expect(fresh.replay).toEqual([]);
  });

  it.each([false, true])("types A's answer on B within a second, lands every row within a second, and the next Drive pass adds nothing (relay only: %s)", async (relay) => {
    const { drive, a, b, deviceFolder } = await wiredPair(relay);
    await a.call("publishRecord");
    await b.call("publishRecord");
    await a.call("recheck");
    await b.call("recheck");
    if (relay) {
      await vi.waitFor(() => {
        const devices = listDevices(deviceFolder, "pc-a", Date.now());
        expect(devices.filter((pc) => pc.syncRelayHost && !pc.host && !pc.relayHost)).toHaveLength(2);
      }, { timeout: 5_000 });
      await a.call("recheck");
      await b.call("recheck");
    }
    await vi.waitFor(async () => expect((await b.snapshot()).wirePeers).toEqual([{ deviceId: "pc-a", state: "connected" }]));
    await b.call("clearRecorded");

    const words = Array.from({ length: 80 }, (_, index) => `word${index} `);
    const delta = (text: string) => ({ type: "content.delta", threadId: "thread-shared", turnId: "turn-1", itemId: "text-1", streamKind: "assistant_text", delta: text });
    const sent: Array<{ id: string; sentNs: string }> = [];
    const append = async (args: PeerNodeCallArgs) => {
      const { message, sentNs } = await a.call<{ message: Message; sentNs: string }>("append", args);
      sent.push({ id: message.id, sentNs });
      return message;
    };
    await append({ role: "user", text: "Please look into it", at: 2000 });
    const first = await a.call<{ sentNs: string[] }>("runtime", { events: words.slice(0, 40).map(delta) });
    const tool = await append({ role: "bot", kind: "activity", text: "Read file", at: 2100, tool: { name: "Read" } });
    const patched = await a.call<{ message: Message; sentNs: string }>("patch", { id: tool.id, tool: { name: "Read", ok: true } });
    await append({ role: "bot", kind: "activity", text: "Run tests", at: 2200, tool: { name: "Bash", ok: true } });
    await a.call("runtime", { events: words.slice(40).map(delta) });
    const answer = words.join("");
    const finish = await a.call<{ sentNs: string[] }>("runtime", {
      text: answer,
      at: 2300,
      events: [
        { type: "item.completed", threadId: "thread-shared", turnId: "turn-1", itemType: "assistant_text" },
        { type: "turn.completed", threadId: "thread-shared", turnId: "turn-1", ok: true },
      ],
    });
    const snapA = await a.snapshot();
    const finalRow = snapA.activePath.at(-1)!;
    expect(finalRow).toMatchObject({ role: "bot", kind: "text", text: answer });
    sent.push({ id: finalRow.id, sentNs: finish.sentNs[0]! });

    await vi.waitFor(async () => expect((await b.snapshot()).activePath).toEqual(snapA.activePath), { timeout: 5_000 });
    await vi.waitFor(async () => expect((await b.snapshot()).previews.some((entry) => "clear" in entry.frame && entry.frame.clear.reason === "completed")).toBe(true));
    const snapB = await b.snapshot();

    // Preview: B's windows get A's typing.
    const previewDeltas = snapB.previews.filter((entry) => "delta" in entry.frame);
    expect(previewDeltas.length).toBeGreaterThan(0);
    const previewMs = Number(BigInt(previewDeltas[0]!.receivedNs) - BigInt(first.sentNs[0]!)) / 1e6;
    let shown = "";
    for (const entry of previewDeltas) {
      if (!("delta" in entry.frame)) continue;
      const { offset, text, replace } = entry.frame.delta;
      if (replace || offset === 0) shown = text;
      else if (offset <= shown.length) shown = shown.slice(0, offset) + text;
    }
    expect(answer.startsWith(shown)).toBe(true);
    expect(shown.length).toBeGreaterThan(answer.length / 2);

    // Rows: each saved row on A lands on B.
    const commitMs = sent.map(({ id, sentNs }) => {
      const landed = snapB.commitEvents.find((event) => event.type === "message" && event.messageId === id);
      expect(landed, id).toBeDefined();
      return Number(BigInt(landed!.receivedNs) - BigInt(sentNs)) / 1e6;
    });
    const patchLanded = snapB.commitEvents.find((event) => event.type === "message.patch" && event.messageId === tool.id);
    expect(patchLanded).toBeDefined();
    commitMs.push(Number(BigInt(patchLanded!.receivedNs) - BigInt(patched.sentNs)) / 1e6);

    // No double: the saved answer lands before the preview is cleared, and no typing follows it.
    const finalAt = BigInt(snapB.commitEvents.find((event) => event.messageId === finalRow.id)!.receivedNs);
    const firstClear = snapB.previews.find((entry) => "clear" in entry.frame)!;
    expect(BigInt(firstClear.receivedNs)).toBeGreaterThanOrEqual(finalAt);
    expect(previewDeltas.filter((entry) => BigInt(entry.receivedNs) > finalAt)).toEqual([]);

    const report = `[live-sync ${relay ? "relay" : "wired"}] preview_ms=${previewMs.toFixed(2)} commit_ms max=${Math.max(...commitMs).toFixed(2)} median=${[...commitMs].sort((x, y) => x - y)[Math.floor(commitMs.length / 2)]!.toFixed(2)} rows=${commitMs.length} preview_frames=${previewDeltas.length}`;
    if (process.env.LIVE_SYNC_REPORT) appendFileSync(process.env.LIVE_SYNC_REPORT, `${report}\n`);
    expect(previewMs).toBeLessThan(1_000);
    expect(Math.max(...commitMs)).toBeLessThan(1_000);
    expect(snapB.quarantineCount).toBe(0);

    // The later Drive pass adds nothing.
    const uploads = drive.uploads.length;
    await a.call("settle");
    await a.call("driveSync");
    expect(drive.uploads.length).toBeGreaterThan(uploads);
    await b.call("driveSync");
    await b.call("pull");
    const afterDrive = await b.snapshot();
    expect(afterDrive.messageCount).toBe(snapB.messageCount);
    expect(afterDrive.changeCount).toBe(snapB.changeCount);
    expect(afterDrive.quarantineCount).toBe(0);
    expect(new Set(afterDrive.allIds).size).toBe(afterDrive.allIds.length);
    expect(afterDrive.activePath).toEqual(snapA.activePath);
  });

  it("trusts no PC whose record claims another PC's writer, and that PC's later Drive rows land clean", async () => {
    const { drive, url: driveBaseUrl } = await startFakeDriveBridge();
    const deviceFolder = tempDir("live-claim-devices-");
    const peer = (deviceId: string, writerId: string) => {
      const root = tempDir(`live-claim-${deviceId}-`);
      return spawnPeer({ dataDir: join(root, "data"), mirrorDir: join(root, "mirror"), deviceId, ownerSub: "owner-1", workspaceId: "ws-1", driveBaseUrl, writerId, wired: { deviceFolder } });
    };
    const a = await peer("pc-a", "1a000000-0000-4000-8000-000000000000");
    const b = await peer("pc-b", "fc000000-0000-4000-8000-000000000000");
    const m = await peer("pc-m", "1a000000-0000-4000-8000-000000000000");
    for (const [from, to] of [[b, a], [b, m], [a, b], [m, b]] as const) await from.call("setPeerPort", { peerDeviceId: to.info.deviceId, port: to.info.port });
    for (const node of [a, b, m]) await node.call("publishRecord");
    for (const node of [a, b, m]) await node.call("recheck");
    await m.call("append", { role: "user", text: "Not from pc-a", at: 1000 });
    await m.call("flush");
    const { message } = await a.call<{ message: Message }>("append", { role: "user", text: "From pc-a", at: 1000 });
    await a.call("flush");
    expect((await b.snapshot()).wirePeers).toEqual([]);
    await a.call("driveSync");
    expect(drive.uploads.length).toBeGreaterThan(0);
    await b.call("driveSync");
    await b.call("pull");
    const snapB = await b.snapshot();
    expect(snapB.allIds).toEqual([message.id]);
    expect(snapB.quarantineCount).toBe(0);
  });

  const handedOn = (pc: PeerHandle) => pc.snapshot().then(({ gzipFiles }) => gzipFiles.filter((name) => name.includes("/from-")));
  const texts = async (pc: PeerHandle) => (await pc.snapshot()).activePath.map((row) => row.text);
  const written = ({ rows }: PeerSnapshot) => rows.filter((row) => !row.notice);
  // The lines a PC wrote that are neither on its screen nor above a notice there.
  const unannounced = ({ rows, activePath }: PeerSnapshot, own: string) => {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const place = new Map(activePath.map((row, index) => [row.id, index]));
    const lastNotice = Math.max(-1, ...rows.filter((row) => row.notice && place.has(row.id)).map((row) => place.get(row.id)!));
    return rows.filter((row) => row.text?.startsWith(own) && !place.has(row.id)).filter((row) => {
      let up = row.parentId;
      while (up && !place.has(up)) up = byId.get(up)!.parentId;
      return lastNotice <= (up ? place.get(up)! : -1);
    }).map((row) => row.text);
  };

  it("writes no extra file while both PCs are online, whatever each sends", { timeout: 120_000 }, async () => {
    const { a, b } = await wiredPair();
    for (const pc of [a, b]) await pc.call("publishRecord");
    for (const pc of [a, b]) await pc.call("recheck");
    for (const pc of [a, b]) await vi.waitFor(async () => expect((await pc.snapshot()).wirePeers[0]?.state).toBe("connected"));
    // Both have been up long enough to notice a PC that left.
    for (const pc of [a, b]) await pc.call("later", { at: 180_000 });
    for (let index = 0; index < 200; index++) {
      await Promise.all([a, b].map((pc, side) => pc.call("append", { text: `${side} says ${index}` })));
      if (index % 20 === 0) for (const pc of [a, b]) await pc.call("pull");
      if (index % 50 === 0) for (const pc of [a, b]) await pc.call("flush");
    }
    await vi.waitFor(async () => {
      for (const pc of [a, b]) expect(written(await pc.snapshot())).toHaveLength(401);
    }, { timeout: 30_000 });
    for (const pc of [a, b]) await pc.call("pull");
    for (const pc of [a, b]) expect(await handedOn(pc)).toEqual([]);
    await vi.waitFor(async () => {
      for (const [side, pc] of [a, b].entries()) expect(unannounced(await pc.snapshot(), `${side} says `)).toEqual([]);
    }, { timeout: 30_000 });
    for (const pc of [a, b]) expect(written(await pc.snapshot())).toHaveLength(401);
  });

  it.each([[false, false], [true, false], [false, true]])("brings a PC that left before Drive had its rows to PCs that never met it (removed: %s, clock set back: %s)", { timeout: 60_000 }, async (removed, setBack) => {
    const { a, b: c, deviceFolder, peer, drive } = await wiredPair();
    const b = await peer(tempDir("live-wired-late-"), "pc-late", "5b000000-0000-4000-8000-000000000000");
    await b.call("driveSync");
    await b.call("pull");
    for (const pc of [a, c]) await pc.call("publishRecord");
    for (const pc of [a, c]) await pc.call("recheck");
    await vi.waitFor(async () => expect((await a.snapshot()).wirePeers).toEqual([{ deviceId: "pc-b", state: "connected" }]));
    await c.call("append", { text: "Sent live only" });
    await vi.waitFor(async () => expect(await texts(a)).toEqual(["Seed message", "Sent live only"]));
    // Up long enough that only the link just lost says the other PC may be back in a moment.
    await a.call("later", { at: 180_000 });
    await c.close();
    await vi.waitFor(async () => expect((await a.snapshot()).wirePeers.every(({ state }) => state !== "connected")).toBe(true));
    if (setBack) await a.call("clock", { at: -10_800_000 });
    await a.call("append", { text: "After it left" });
    await a.call("flush");
    await a.call("pull");
    expect(await handedOn(a)).toEqual([]);
    if (removed) {
      writeDeviceRecord(deviceFolder, { deviceId: "pc-a", name: "pc-a", host: "pc-a.test-net.ts.net", chatSync: 2, syncWriter: a.info.writerId, syncKey: a.info.publicKey, removed: { "pc-b": Date.now() } }, Date.now());
      await a.call("recheck");
      expect((await a.snapshot()).wirePeers).toEqual([]);
    }
    await a.call("later", { at: 60_000 });
    await a.call("pull");
    expect(await handedOn(a)).toHaveLength(1);
    await a.call("driveSync");
    const late = await peer(tempDir("live-wired-new-"), "pc-new", "9d000000-0000-4000-8000-000000000000");
    for (const pc of [b, late]) {
      await pc.call("driveSync");
      await pc.call("pull");
      expect(await texts(pc)).toEqual(["Seed message", "Sent live only", "After it left"]);
      expect(await pc.snapshot()).toMatchObject({ pendingCount: 0, quarantineCount: 0 });
      expect((await pc.snapshot()).gzipFiles.filter((name) => name.includes(`/${pc.info.writerId}/from-`))).toEqual([]);
    }
    const uploads = drive.uploads.length;
    for (const pc of [a, b, late]) await pc.call("driveSync");
    expect(drive.uploads.length).toBe(uploads);
  });

  it("deletes a chat on B within a second when A deletes it, before any Drive pass", async () => {
    const { a, b } = await wiredPair();
    await a.call("publishRecord");
    await b.call("publishRecord");
    await a.call("recheck");
    await b.call("recheck");
    await vi.waitFor(async () => expect((await b.snapshot()).wirePeers).toEqual([{ deviceId: "pc-a", state: "connected" }]));
    expect((await b.snapshot()).messageCount).toBeGreaterThan(0);
    expect(await a.call<{ deleted: boolean }>("deleteTask")).toEqual({ deleted: true });
    await vi.waitFor(async () => expect((await b.snapshot()).messageCount).toBe(0), { timeout: 1_000 });
    expect((await b.snapshot()).quarantineCount).toBe(0);
  });

  it.each([false, true])("Drive carries rows when live sync has no route (relay refused: %s)", async (refused) => {
    const { a, b } = await wiredPair(refused);
    if (refused) await b.call("refuseRelay");
    await a.call("publishRecord", { publishWriter: false });
    await b.call("publishRecord");
    await b.call("recheck");
    if (refused) await vi.waitFor(async () => expect(await b.call("joins")).toBe(1));
    expect((await b.snapshot()).wirePeers).toEqual([]);
    const { message } = await a.call<{ message: Message }>("append", { role: "user", text: "From the other PC", at: 3000 });
    await a.call("flush");
    await a.call("driveSync");
    await b.call("driveSync");
    await b.call("pull");
    const snapB = await b.snapshot();
    expect(snapB.allIds).toContain(message.id);
    expect(snapB.quarantineCount).toBe(0);
    expect(snapB.wirePeers).toEqual([]);
  });
});
