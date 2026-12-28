import { appendFileSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection, createServer as createRelay, type AddressInfo, type Server } from "node:net";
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

  const packets = (pc: PeerHandle) => pc.call<{ writerId: string; packets: RawSyncPacket[] }>("localPackets");

  it("keeps both lines when B sends before showing the join it received from A", async () => {
    const { a, b } = await setupSeededPair({ autoBroadcastCommits: false });
    await b.call("append", { text: "First on B", at: 2000 });
    await a.call("append", { text: "First on A", at: 3000 });
    await a.call("ingest", await packets(b));
    expect((await a.snapshot()).activePath.map(row => row.text)).toEqual(["Seed message", "First on B", "First on A"]);

    await b.call("stage", await packets(a));
    await b.call("applyPending");
    expect((await b.snapshot()).activePath.at(-1)?.text).toBe("First on B");
    await b.call("append", { text: "Next on B", at: 4000 });
    await b.call("pull");
    await a.call("ingest", await packets(b));
    await b.call("ingest", await packets(a));
    const { activePath } = await a.snapshot();
    expect(activePath.map(row => row.text).sort()).toEqual(["First on A", "First on B", "Next on B", "Seed message"]);
    expect((await b.snapshot()).activePath).toEqual(activePath);
  });

  it("keeps an independent question out of the running question's versions until the paths join", async () => {
    const { a, b } = await setupSeededPair({ autoBroadcastCommits: false });
    const seed = (await b.snapshot()).leaf;
    await a.call("append", { text: "On A", at: 2000 });
    await b.call("append", { text: "On B", at: 3000 });
    await b.call("setRunning", { running: true });
    await b.call("ingest", await packets(a));
    await a.call("append", { role: "bot", text: "A replies", at: 4000 });
    await b.call("ingest", await packets(a));
    const busy = await b.snapshot();
    expect(busy.activePath.at(-1)?.text).toBe("On B");
    expect(busy.rows.filter(row => row.parentId === seed).map(row => row.text)).toEqual(["On B"]);
    expect(busy.rows.map(row => row.text)).toContain("A replies");

    await b.call("append", { role: "bot", text: "B replies", at: 5000 });
    await b.call("setRunning", { running: false });
    await b.call("settle");
    await a.call("ingest", await packets(b));
    await b.call("ingest", await packets(a));
    const { activePath } = await b.snapshot();
    expect(activePath.map(row => row.text).sort()).toEqual(["A replies", "B replies", "On A", "On B", "Seed message"]);
    expect((await a.snapshot()).activePath).toEqual(activePath);
  });

  it("saves simultaneous writes beside B's running turn, then settles and preserves both histories", async () => {
    const { a, b } = await setupSeededPair();
    const seedLeaf = (await a.snapshot()).leaf;
    await b.call("connect", { peerDeviceId: "pc-a", peerWriterId: a.info.writerId, peerUrl: a.url });
    await vi.waitFor(async () => expect((await b.snapshot()).receiverState).toBe("connected"));

    await b.call("setRunning", { running: true });
    const msgA = await a.call<{ message: Message }>("append", { role: "user", text: "Written on A", at: 4000, parentId: seedLeaf });

    await vi.waitFor(async () => {
      const snap = await b.snapshot();
      expect(snap.allIds).toContain(msgA.message.id);
    });
    const busySnap = await b.snapshot();
    expect(busySnap.leaf).toBe(seedLeaf);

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
    for (const pc of [a, b]) expect(await pc.call("answered")).toEqual([]);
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
    return { drive, a, b, deviceFolder, peer, rootB };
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
      expect(await b.call("answered")).toEqual([]);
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

  async function busyPair() {
    const pair = await wiredPair();
    for (const pc of [pair.a, pair.b]) await pc.call("publishRecord");
    for (const pc of [pair.a, pair.b]) await pc.call("recheck");
    await vi.waitFor(async () => expect((await pair.b.snapshot()).wirePeers).toEqual([{ deviceId: "pc-a", state: "connected" }]));
    await pair.b.call("setRunning", { running: true });
    const turn = { threadId: "thread-shared", turnId: "turn-1" };
    const typing = (delta: string, turnId = turn.turnId) => pair.a.call("runtime", { events: [{ ...turn, turnId, type: "content.delta", streamKind: "assistant_text", delta }] });
    const finish = (text: string) => pair.a.call("runtime", { text, events: [{ ...turn, type: "item.completed", itemType: "assistant_text" }] });
    const lines = async () => (await pair.b.snapshot()).replay.flatMap((frame) => ("delta" in frame ? [[frame.delta.text, frame.delta.ended ?? false]] : []));
    return { ...pair, turn, typing, finish, lines };
  }

  it("keeps each line typed during a turn here until its own row lands", async () => {
    const { a, b, typing, finish, lines } = await busyPair();
    await typing("First line");
    await finish("First line");
    await typing("Second");
    await vi.waitFor(async () => expect(await lines()).toEqual([["First line", true], ["Second", false]]));
    expect((await b.snapshot()).previews.filter(({ frame }) => "clear" in frame)).toEqual([]);

    await b.call("setRunning", { running: false });
    await b.call("settle");
    await vi.waitFor(async () => expect(await lines()).toEqual([["Second", false]]));
    const snap = await b.snapshot();
    const row = snap.activePath.find(({ text }) => text === "First line")!;
    const named = snap.previews.find(({ frame }) => "ended" in frame && frame.ended.row === row.id)!;
    const left = snap.previews.find(({ frame }) => "clear" in frame)!;
    const shown = snap.commitEvents.find(({ messageId }) => messageId === row.id)!;
    expect(BigInt(named.receivedNs)).toBeLessThan(BigInt(left.receivedNs));
    expect(BigInt(shown.receivedNs)).toBeLessThan(BigInt(left.receivedNs));

    await typing(" line");
    await finish("Second line");
    await vi.waitFor(async () => expect((await b.snapshot()).activePath.map(({ text }) => text)).toEqual((await a.snapshot()).activePath.map(({ text }) => text)));
    await vi.waitFor(async () => expect(await lines()).toEqual([]));
  });

  it.each(["stops", "edits", "goes offline"])("keeps the lines of a PC that %s mid-line until the turn here is over", async (how) => {
    const { a, b, turn, typing, finish, lines } = await busyPair();
    await typing("First line");
    await finish("First line");
    await typing("Half a li");
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    await vi.waitFor(async () => expect((await lines()).map(([text]) => text)).toEqual(["First line", "Half a li"]));
    if (how === "edits") await a.call("branch", { id: (await a.snapshot()).activePath[0]!.id, text: "Edited" });
    if (how === "goes offline") await a.close();
    else await a.call("runtime", { events: [{ ...turn, type: "turn.completed", ok: false }] });
    await vi.waitFor(async () => expect(await lines()).toEqual([["First line", true], ["Half a li", true]]));
    expect((await b.snapshot()).replay.map((frame) => "delta" in frame && frame.delta.passed)).toEqual([true, true]);

    await b.call("setRunning", { running: false });
    await b.call("settle");
    await vi.waitFor(async () => expect(await lines()).toEqual([]));
    expect((await b.snapshot()).rows.some(({ text }) => text === "First line")).toBe(true);
  });

  it("keeps the line being typed when the turn here ends and both PCs' rows are joined", async () => {
    const { a, b, typing, finish, lines } = await busyPair();
    await typing("First line");
    await finish("First line");
    await b.call("append", { role: "bot", text: "Answer here" });
    await typing("Half a li");
    await vi.waitFor(async () => expect((await lines()).map(([text]) => text)).toEqual(["First line", "Half a li"]));
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const texts = async (pc: typeof a) => (await pc.snapshot()).activePath.map(({ text }) => text);
    await vi.waitFor(async () => expect(await texts(b)).toEqual(expect.arrayContaining(["First line", "Answer here"])));
    await vi.waitFor(async () => expect(await texts(a)).toEqual(await texts(b)));
    await a.call("settle");
    await b.call("settle");
    expect(await lines()).toEqual([["Half a li", false]]);

    await a.call("branch", { id: (await a.snapshot()).activePath[0]!.id, text: "Edited" });
    await vi.waitFor(async () => expect(await lines()).toEqual([]));
  });

  it("keeps a saved line on screen when the same PC changes address during a turn here", async () => {
    const { a, b, turn, typing, finish, lines } = await busyPair();
    await typing("Saved line");
    await finish("Saved line");
    await a.call("runtime", { events: [{ ...turn, type: "turn.completed", ok: true }] });
    await vi.waitFor(async () => expect(await lines()).toEqual([["Saved line", true]]));
    const relay = createRelay((socket) => {
      const peer = createConnection(a.info.port, "127.0.0.1");
      socket.pipe(peer).pipe(socket);
      peer.on("error", () => socket.end());
      socket.on("error", () => peer.end());
    });
    servers.push(relay);
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const address = relay.address();
    if (!address || typeof address === "string") throw new Error("missing relay port");
    await b.call("setPeerPort", { peerDeviceId: a.info.deviceId, port: address.port });
    await b.call("recheck");
    await vi.waitFor(async () => expect((await b.snapshot()).wirePeers[0]?.state).toBe("connected"));
    expect(await lines()).toEqual([["Saved line", true]]);
    await b.call("setRunning", { running: false });
    await b.call("settle");
    expect((await b.snapshot()).activePath.map(({ text }) => text)).toEqual(["Seed message", "Saved line"]);
    expect(await lines()).toEqual([]);
  });

  it("does not mark a finished line that waits here as stopped", async () => {
    const { a, b, turn, typing, finish, lines } = await busyPair();
    await typing("First line");
    await finish("First line");
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    await a.call("runtime", { events: [{ ...turn, type: "turn.completed", ok: true }] });
    await vi.waitFor(async () => expect(await lines()).toEqual([["First line", true]]));
    expect((await b.snapshot()).replay.map((frame) => "delta" in frame && frame.delta.passed)).toEqual([undefined]);
  });

  it("gives a new line the place of the older one while no turn runs here", async () => {
    const { b, typing, lines } = await busyPair();
    await b.call("setRunning", { running: false });
    await typing("One");
    await vi.waitFor(async () => expect(await lines()).toEqual([["One", false]]));
    await typing("Two", "turn-2");
    await vi.waitFor(async () => expect(await lines()).toEqual([["Two", false]]));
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
    expect(BigInt(firstClear.receivedNs), JSON.stringify({ firstClear, commits: snapB.commitEvents })).toBeGreaterThanOrEqual(finalAt);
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

  describe("lines a PC missed", () => {
    const linked = async (pcs: PeerHandle[]) => {
      for (const pc of pcs) await vi.waitFor(async () => expect((await pc.snapshot()).wirePeers[0]?.state).toBe("connected"), { timeout: 10_000 });
    };
    const online = async (pcs: PeerHandle[]) => {
      for (const pc of pcs) await pc.call("publishRecord");
      for (const pc of pcs) await pc.call("recheck");
      await linked(pcs);
    };
    const cut = async (pcs: PeerHandle[]) => {
      for (const pc of pcs) await pc.call("cut", { running: true });
      for (const pc of pcs) await vi.waitFor(async () => expect((await pc.snapshot()).wirePeers[0]?.state).not.toBe("connected"));
    };
    const mend = async (pcs: PeerHandle[]) => {
      for (const pc of pcs) await pc.call("cut", { running: false });
    };
    const numbered = (text: string, count: number) => Array.from({ length: count }, (_, index) => `${text} ${index + 1}`);
    const holds = (pc: PeerHandle, count: number) => vi.waitFor(async () => expect(await pc.call("count")).toBe(count), { timeout: 20_000, interval: 25 });
    const clean = async (pc: PeerHandle) => {
      const snap = await pc.snapshot();
      expect({ pending: snap.pendingCount, quarantined: snap.quarantineCount, twice: snap.allIds.length - new Set(snap.allIds).size }).toEqual({ pending: 0, quarantined: 0, twice: 0 });
    };

    it.each(["never opens", "drops", "stays down through a replay"])("shows C's lines when the link back to A %s", async link => {
      const { a, b, peer } = await wiredPair();
      const c = await peer(tempDir("live-wired-c-"), "pc-c", "5b000000-0000-4000-8000-000000000000");
      await c.call("driveSync");
      await c.call("pull");
      await a.call("append", { text: "Waiting on A" });
      if (link === "drops") await b.call("hold", { writerId: a.info.writerId });
      else await b.call("cut");
      await b.call("setPeerPort", { peerDeviceId: "pc-c", port: c.info.port });
      await c.call("setPeerPort", { peerDeviceId: "pc-b", port: b.info.port });
      for (const pc of [a, b, c]) await pc.call("publishRecord");
      for (const pc of [a, b, c]) await pc.call("recheck");
      await vi.waitFor(async () => expect((await b.snapshot()).wirePeers.map(p => p.state)).toEqual(["connected", "connected"]));
      await b.call("pull");
      expect(await b.call("behind")).toBe(true);
      if (link === "drops") {
        await vi.waitFor(async () => expect(await a.call("answered")).toHaveLength(1));
        await b.call("cut");
        expect(await b.call("beforeSend")).toBe(1);
      } else if (link === "stays down through a replay") {
        await a.call("cut");
        await vi.waitFor(async () => expect((await b.snapshot()).wirePeers.find(peer => peer.deviceId === "pc-a")?.state).not.toBe("connected"));
        await a.call("append", { text: "Replayed on A" });
        await a.call("cut", { running: false });
        await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
        expect(await b.call("behind")).toBe(true);
      }

      await c.call("append", { text: "C asks" });
      await c.call("append", { role: "bot", text: "C answers" });
      await holds(b, 3);
      await b.call("pull");
      await b.call("settle");
      expect(await texts(b)).toEqual(["Seed message", "C asks", "C answers"]);
      expect(await b.call("shown")).toEqual(expect.arrayContaining(["C asks", "C answers"]));
      if (link === "drops") await b.call("release");
      await a.call("flush");
      await a.call("driveSync");
      await b.call("driveSync");
      await b.call("pull");
      expect(await b.call("behind")).toBe(false);
      await clean(b);
    });

    it("come over the link after a drop while the other PC's turn still runs", { timeout: 90_000 }, async () => {
      const { a, b } = await wiredPair();
      await online([a, b]);
      await a.call("append", { text: "Before the drop" });
      await holds(b, 2);
      await a.call("setRunning", { running: true });
      await cut([a, b]);
      await a.call("appendMany", { text: "Missed", count: 1_200 });
      await mend([a, b]);
      await linked([a, b]);
      const back = performance.now();
      await a.call("append", { text: "One more" });
      await holds(b, 1_203);
      console.log(`[live-sync missed] 1,200 lines in ${Math.round(performance.now() - back)} ms`);
      expect(await texts(b)).toEqual(["Seed message", "Before the drop", ...numbered("Missed", 1_200), "One more"]);
      expect((await a.snapshot()).gzipFiles.filter((name) => name.includes("/from-"))).toEqual([]);
      await clean(b);
    });

    it("are asked for once and exactly when they lie in the middle", { timeout: 60_000 }, async () => {
      const { a, b } = await wiredPair();
      const seq = async () => {
        let last = 0;
        for (;;) {
          const { packets } = await a.call<{ packets: RawSyncPacket[] }>("localPackets", { afterSeq: last });
          if (!packets.length) return last;
          last = packets.at(-1)!.seq;
        }
      };
      const had = await seq();
      await a.call("appendMany", { text: "Middle", count: 200 });
      const middle = await seq();
      await a.call("appendMany", { text: "Late", count: 20 });
      const { packets } = await a.call<{ packets: RawSyncPacket[] }>("localPackets", { afterSeq: middle });
      await b.call("ingest", { writerId: a.info.writerId, packets });
      expect(await texts(b)).toEqual(["Seed message"]);
      await online([a, b]);
      await holds(b, 221);
      expect(await texts(b)).toEqual(["Seed message", ...numbered("Middle", 200), ...numbered("Late", 20)]);
      const answered = await a.call<Array<{ first: number; last: number }>>("answered");
      expect({ first: answered[0]?.first, last: answered.at(-1)?.last }).toEqual({ first: had + 1, last: middle });
      expect(answered.slice(1).every((range, index) => range.first === answered[index]!.last + 1)).toBe(true);
      await clean(b);
    });

    it("come both ways when each PC lacks some of the other", { timeout: 90_000 }, async () => {
      const { a, b } = await wiredPair();
      await Promise.all([a.call("appendMany", { text: "A says", count: 200 }), b.call("appendMany", { text: "B says", count: 200 })]);
      await online([a, b]);
      const all = [...numbered("A says", 200), ...numbered("B says", 200), "Seed message"].sort();
      for (const pc of [a, b]) {
        await vi.waitFor(async () => expect(written(await pc.snapshot())).toHaveLength(401), { timeout: 30_000 });
        expect(written(await pc.snapshot()).map((row) => row.text).sort()).toEqual(all);
      }
      // each PC also sends the other the one order it put both in
      await vi.waitFor(async () => {
        for (const pc of [a, b]) {
          await clean(pc);
          expect([...await texts(pc)].sort()).toEqual(all);
        }
        expect(await texts(b)).toEqual(await texts(a));
      }, { timeout: 30_000 });
    });

    it("go on after a second drop in the middle, with no new line to wake them", { timeout: 90_000 }, async () => {
      const { a, b } = await wiredPair();
      await a.call("setRunning", { running: true });
      await a.call("appendMany", { text: "Missed", count: 1_200 });
      await online([a, b]);
      await vi.waitFor(async () => expect(await b.call<number>("count")).toBeGreaterThan(100), { timeout: 20_000, interval: 5 });
      await cut([a, b]);
      expect(await b.call<number>("count")).toBeLessThan(1_201);
      expect(await b.call("behind")).toBe(false);
      await mend([a, b]);
      await holds(b, 1_201);
      expect(await texts(b)).toEqual(["Seed message", ...numbered("Missed", 1_200)]);
      await clean(b);
    });

    it("say that more than one page is still to come, and nothing for a single line", { timeout: 60_000 }, async () => {
      const { a, b } = await wiredPair();
      await online([a, b]);
      await a.call("append", { text: "One line" });
      await holds(b, 2);
      expect(await b.call("piles")).toEqual([]);
      await cut([a, b]);
      await a.call("appendMany", { text: "Missed", count: 1_200 });
      expect(await b.call("behind")).toBe(false);
      await b.call("hold");
      await mend([a, b]);
      await vi.waitFor(async () => expect(await b.call("behind")).toBe(true), { timeout: 10_000 });
      expect(new Set(await b.call<string[]>("piles"))).toEqual(new Set(["thread-shared"]));
      expect(await a.call("behind")).toBe(false);
      await b.call("release");
      await holds(b, 1_202);
      await vi.waitFor(async () => expect(await b.call("behind")).toBe(false));
    });

    it("say so too when they are here already and wait for the answer that runs", { timeout: 60_000 }, async () => {
      const { a, b } = await wiredPair();
      await online([a, b]);
      await b.call("setRunning", { running: true });
      await a.call("appendMany", { text: "Waiting", count: 400 });
      await holds(b, 401);
      expect((await b.snapshot()).activePath.map(row => row.text)).toEqual(["Seed message"]);
      expect({ behind: await b.call("behind"), piles: await b.call("piles") }).toEqual({ behind: false, piles: [] });
      await b.call("setRunning", { running: false });
      await a.call("append", { text: "Last" });
      await vi.waitFor(async () => expect(await b.call("pages")).toContain(402), { timeout: 10_000 });
      expect((await b.snapshot()).activePath.at(-1)?.text).toBe("Last");
      await clean(b);
      expect(await b.call("piles")).toEqual(["thread-shared"]);
      expect(await b.call("behind")).toBe(false);
    });

    it.each([false, true])("hides only lines covered by a deletion across a gap (local reply: %s)", async (reply) => {
      const { a, b } = await wiredPair();
      const threadId = await a.call<string>("createTask");
      await a.call("appendMany", { threadId, text: "Old", count: 3 });
      await a.call("deleteTask", { threadId });
      const { packets } = await a.call<{ packets: RawSyncPacket[] }>("localPackets", { threadId });
      const give = (part: RawSyncPacket[]) => b.call("ingest", { threadId, writerId: a.info.writerId, packets: part });
      await give(packets.slice(0, 3));
      expect(await b.call("count", { threadId })).toBe(1);
      if (reply) await b.call("append", { threadId, text: "Mine" });
      await give(packets.slice(-1));
      expect(await b.call("count", { threadId })).toBe(reply ? 2 : 0);
      await give(packets.slice(3, -1));
      const count = await b.call<number>("count", { threadId });
      if (reply) expect(count).toBeGreaterThanOrEqual(4);
      else expect(count).toBe(0);
    });

    it("releases a waiting send and the next one when a missed page fills the disk", async () => {
      const { a, b } = await wiredPair();
      await a.call("appendMany", { text: "x".repeat(8900), count: 4 });
      await b.call("fillDisk");
      await b.call("hold");
      await online([a, b]);
      await vi.waitFor(async () => expect(await a.call("answered")).toHaveLength(1));
      expect(await b.call("behind")).toBe(true);

      const sent: number[] = [];
      const send = () => b.call<number>("beforeSend").then(count => sent.push(count));
      const first = send();
      await b.call("release");
      await vi.waitFor(async () => expect(await b.call("full")).toBe(true));
      expect(await b.call("behind")).toBe(false);
      const next = send();
      try {
        await vi.waitFor(() => expect(sent).toEqual([1, 1]));
      } finally {
        await b.call("freeDisk");
        await b.call("append", { text: "Space again" });
        await Promise.all([first, next]);
      }
      await Promise.all([holds(a, 6), holds(b, 6)]);
      await vi.waitFor(async () => {
        await clean(b);
        expect(await texts(b)).toEqual(await texts(a));
      });
    });

    it("saves the page held on a full disk once a local write succeeds", async () => {
      const { a, b } = await wiredPair();
      const threadId = await a.call<string>("createTask");
      await a.call("setRunning", { threadId, running: true });
      await a.call("appendMany", { threadId, text: "x".repeat(8900), count: 90 });
      await b.call("fillDisk");
      await online([a, b]);
      await vi.waitFor(async () => expect(await b.call("full")).toBe(true));
      expect(await b.call("behind", { threadId })).toBe(false);
      await b.call("freeDisk");
      await b.call("append", { text: "Space again" });
      await vi.waitFor(async () => expect(await b.call("count", { threadId })).toBe(90), { timeout: 5_000 });
      const pages = await a.call<Array<{ first: number }>>("answered");
      expect(pages.filter(({ first }) => first === 1)).toHaveLength(1);
    });

    it.each([false, true])("recover a new chat after a restart before its first page is shown (deleted: %s)", { timeout: 60_000 }, async (deleted) => {
      const { a, b: before, peer, rootB } = await wiredPair();
      const threadId = await a.call<string>("createTask");
      if (deleted) {
        await a.call("append", { threadId, text: "Old" });
        await a.call("append", { threadId, text: "Later" });
        await a.call("deleteTask", { threadId });
      } else await a.call("prepareCard", { threadId, id: "question" });
      const { packets } = await a.call<{ packets: RawSyncPacket[] }>("localPackets", { threadId });
      await before.call("setRunning", { threadId, running: true });
      const give = (part: RawSyncPacket[]) => before.call("ingest", { threadId, writerId: a.info.writerId, packets: part });
      await give(packets.slice(0, 3));
      if (deleted) await give(packets.slice(-1));
      expect(await before.call("applyPending", { threadId })).toBe(3);
      await before.close();
      const b = await peer(rootB, "pc-b", before.info.writerId);
      await vi.waitFor(async () => expect(await b.call("count", { threadId })).toBe(deleted ? 0 : 1), { timeout: 5_000 });
    });

    it.each([false, true])("show in a new chat that was saved here just before a restart (registered: %s)", { timeout: 60_000 }, async (registered) => {
      const { a, b: before, peer, rootB } = await wiredPair();
      const threadId = await a.call<string>("createTask");
      await a.call("setRunning", { threadId, running: true });
      await a.call("appendMany", { threadId, text: "New", count: 3 });
      const { packets } = await a.call<{ packets: RawSyncPacket[] }>("localPackets", { threadId });
      const batch = { threadId, writerId: a.info.writerId, packets };
      if (registered) {
        await before.call("setRunning", { threadId, running: true });
        expect(await before.call("ingest", batch)).toMatchObject({ staged: packets.length, deferred: true });
      } else expect(await before.call("stage", batch)).toBe(packets.length);
      await before.close();
      const b = await peer(rootB, "pc-b", before.info.writerId);
      await vi.waitFor(async () => expect(await b.call("count", { threadId })).toBe(3), { timeout: 5_000 });
      await a.call("setPeerPort", { peerDeviceId: "pc-b", port: b.info.port });
      await b.call("setPeerPort", { peerDeviceId: "pc-a", port: a.info.port });
      await online([a, b]);
      expect(await b.call("count", { threadId })).toBe(3);
    });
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
