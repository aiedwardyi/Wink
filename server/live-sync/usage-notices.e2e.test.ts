import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runtimeErrorTool } from "../chat-error.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { modelPickPatch, usageMovePatch } from "../pending-model.ts";
import { applySyncOperations, createSyncOperation, emptyProfileSyncState, markImported, markSynced, readSyncOperations, remoteFieldsToApply, syncedModelFields, syncedModelPatch, unsyncedChanges, writeSyncOperation } from "../profile-sync.ts";
import type { BotRecord, Message } from "../store.ts";
import { FakeDrive } from "../testing/fake-drive.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import type { PeerNodeCallArgs, PeerNodeInit, PeerSnapshot } from "./testing/peer-node.ts";

type Peer = { url: string; dataDir: string; info: { writerId: string }; call<T>(method: string, args?: PeerNodeCallArgs): Promise<T>; snapshot(): Promise<PeerSnapshot>; close(): Promise<void> };

const roots: string[] = [];
const peers: Peer[] = [];
const servers: Server[] = [];
const devices = [{ deviceId: "pc-a", name: "Desk PC", current: false }, { deviceId: "pc-b", name: "Laptop", current: true }];

async function fakeDrive(): Promise<string> {
  const drive = new FakeDrive();
  drive.root();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (key !== "host" && value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      const method = req.method ?? "GET";
      void drive.fetch(`https://www.googleapis.com${req.url ?? "/"}`, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks) }).then(async (response) => {
        const out: Record<string, string> = {};
        response.headers.forEach((value, key) => { out[key] = value; });
        res.writeHead(response.status, out);
        res.end(Buffer.from(await response.arrayBuffer()));
      }, (error: Error) => { res.writeHead(500); res.end(error.message); });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  // SAFETY: the server listens on an IPv4 loopback port.
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function pc(deviceId: string, driveBaseUrl: string, writerId: string, root = mkdtempSync(join(testHome(), `usage-${deviceId}-`))): Promise<Peer> {
  if (!roots.includes(root)) roots.push(root);
  const init: PeerNodeInit = { dataDir: join(root, "data"), mirrorDir: join(root, "mirror"), deviceId, ownerSub: "owner-1", workspaceId: "ws-1", driveBaseUrl, writerId, autoBroadcastCommits: deviceId === "pc-a" };
  const worker = new Worker(new URL("./testing/peer-node.ts", import.meta.url), { workerData: init, env: { ...process.env, OMB_DATA_DIR: init.dataDir }, execArgv: ["--experimental-strip-types"] });
  let seq = 0;
  type PeerReply = Peer["info"] | PeerSnapshot | { message: Message } | string | number | boolean | null;
  const pending = new Map<number, { resolve(value: PeerReply): void; reject(error: Error): void }>();
  worker.on("message", ({ id, value, error }: { id: number; value: PeerReply; error?: string }) => {
    const entry = pending.get(id);
    pending.delete(id);
    if (error) entry?.reject(new Error(error));
    else entry?.resolve(value);
  });
  const exited = new Promise<void>((resolve) => worker.on("exit", () => {
    for (const entry of pending.values()) entry.reject(new Error("peer worker exited"));
    pending.clear();
    resolve();
  }));
  const call = <T>(method: string, args: PeerNodeCallArgs = {}) => new Promise<T>((resolve, reject) => {
    const id = ++seq;
    // SAFETY: each peer command answers with the shape its caller names.
    pending.set(id, { resolve: (value) => resolve(value as T), reject });
    worker.postMessage({ id, method, args });
  });
  const info = await call<{ writerId: string; port: number }>("info");
  const peer: Peer = {
    url: `http://127.0.0.1:${info.port}`, dataDir: init.dataDir, info, call, snapshot: () => call<PeerSnapshot>("snapshot"),
    async close() {
      const timer = setTimeout(() => void worker.terminate(), 10_000);
      try { await call("close").catch(() => {}); await exited; } finally { clearTimeout(timer); }
    },
  };
  peers.push(peer);
  return peer;
}

async function pair(live: boolean) {
  const drive = await fakeDrive();
  const a = await pc("pc-a", drive, "1a000000-0000-4000-8000-000000000000");
  const b = await pc("pc-b", drive, "fc000000-0000-4000-8000-000000000000");
  const keys = await Promise.all([a, b].map((peer) => peer.call<{ publicKey: string }>("info")));
  await a.call("allowPeer", { peerDeviceId: "pc-b", peerPublicKey: keys[1]!.publicKey });
  await b.call("allowPeer", { peerDeviceId: "pc-a", peerPublicKey: keys[0]!.publicKey });
  await a.call("append", { role: "user", text: "Seed message", at: 1000 });
  await a.call("flush");
  await a.call("driveSync");
  await b.call("driveSync");
  await b.call("pull");
  await b.call("clearRecorded");
  if (live) {
    await b.call("connect", { peerDeviceId: "pc-a", peerWriterId: a.info.writerId, peerUrl: a.url });
    await vi.waitFor(async () => expect((await b.snapshot()).receiverState).toBe("connected"));
  }
  async function restart(peer: Peer, deviceId: string) {
    peers.splice(peers.indexOf(peer), 1);
    await peer.close();
    return pc(deviceId, drive, peer.info.writerId, join(peer.dataDir, ".."));
  }
  return { a, b, restart };
}

const botOf = (peer: Peer) => peer.call<BotRecord>("bot");
const fields = (bot: BotRecord) => syncedModelFields(bot, () => undefined);
const initial = { instanceId: "first", model: "one", mode: "pinned" } as const;
const fallback = { instanceId: "second", model: "two", mode: "pinned" } as const;

async function profile(from: Peer, to: Peer, deviceId: string, receiver: string) {
  const synced = {};
  const key = { entity: "bot", entityId: "bot-shared" } as const;
  markSynced(synced, { ...key, changes: syncedModelFields({ modelSelection: initial }, () => undefined) });
  const [change] = unsyncedChanges(synced, [{ ...key, changes: { ...fields(await botOf(from)), title: "Updated" } }]);
  const folder = (peer: Peer) => join(peer.dataDir, "..", "mirror");
  writeSyncOperation(folder(from), createSyncOperation({ ...change!, deviceId, operationId: deviceId, sequence: 1, recordedAt: Date.now() }));
  await from.call("driveSync");
  await to.call("driveSync");
  await to.call("pull");
  const state = applySyncOperations(emptyProfileSyncState(), readSyncOperations(folder(to)).operations);
  const remote = state.bots[key.entityId];
  expect(remote?.title).toBe("Updated");
  const bot = await botOf(to);
  const apply = remoteFieldsToApply(state, receiver, synced, "bot", key.entityId, remote!, fields(bot));
  const botPatch = syncedModelPatch(bot, apply, () => true, () => undefined);
  await to.call("bot", { botPatch });
  return change!.changes;
}

/** PC A's turn hits its plan limit, waits, then moves to its next sign-in, the way index.ts and limit-wait.ts write that one row. */
async function usageTurn(a: Peer, account = "Claude 2") {
  const event: Extract<RuntimeEvent, { type: "runtime.error" }> = { type: "runtime.error", eventId: "event-1", createdAt: "1970-01-01T00:00:03.000Z", provider: "claudeAgent", threadId: "thread", message: "You've hit your session limit", usageLimit: { resetsAt: 9_000_000 } };
  const tool = runtimeErrorTool(event, () => false, "pc-a");
  const { message } = await a.call<{ message: Message }>("append", { role: "bot", kind: "activity", tool, at: 3000 });
  const wait = { id: "wait-1", ownerDeviceId: "pc-a", weekly: false, resumesAt: 9_000_000 };
  await a.call("patch", { id: message.id, tool: { ...tool, usageWait: { ...wait, state: "waiting" } } });
  await a.call("patch", { id: message.id, tool: { ...tool, usageWait: { ...wait, state: "finished", resumesAt: null, account } } });
  return message.id;
}

function storedRow(peer: Peer, id: string): Message {
  const db = new DatabaseSync(join(peer.dataDir, "messages.db"), { readOnly: true });
  try {
    // SAFETY: the store writes each row as a Message JSON.
    return JSON.parse(String(db.prepare("SELECT json FROM messages WHERE id = ?").get(id)!.json)) as Message;
  } finally { db.close(); }
}

afterEach(async () => {
  await Promise.all(peers.splice(0).map((peer) => peer.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

describe.each([["live sync, then Drive", true], ["Drive only", false]] as const)("usage notices from another of the person's PCs (%s)", (_name, live) => {
  it("applies a manual return to the original model once after both PCs moved for usage", async () => {
    const { a, b } = await pair(live);
    const key = { entity: "bot", entityId: "bot-shared" } as const;
    const sent = {}, received = {};
    const folder = (peer: Peer) => join(peer.dataDir, "..", "mirror");
    const changes = async (peer: Peer, synced: Record<string, string>) =>
      unsyncedChanges(synced, [{ ...key, changes: fields(await botOf(peer)) }]);
    for (const [peer, synced] of [[a, sent], [b, received]] as const) {
      await peer.call("bot", { botPatch: { modelSelection: initial } });
      markSynced(synced, { ...key, changes: fields(await botOf(peer)) });
      await peer.call("bot", { botPatch: usageMovePatch(await botOf(peer), fallback) });
      expect(await changes(peer, synced)).toEqual([]);
    }
    for (const sequence of [1, 2]) {
      await a.call("bot", { botPatch: modelPickPatch(await botOf(a), initial) });
      const pending = await changes(a, sent);
      expect(pending).toHaveLength(1);
      writeSyncOperation(folder(a), createSyncOperation({ ...pending[0]!, deviceId: "pc-a", operationId: `pick-${sequence}`, sequence, recordedAt: Date.now() }));
      markSynced(sent, pending[0]!);
      expect(await changes(a, sent)).toEqual([]);
      await a.call("driveSync");
      await b.call("driveSync");
      const state = applySyncOperations(emptyProfileSyncState(), readSyncOperations(folder(b)).operations);
      const remote = state.bots[key.entityId]!;
      const apply = async () => {
        const bot = await botOf(b);
        const patch = remoteFieldsToApply(state, "pc-b", received, "bot", key.entityId, remote, fields(bot));
        await b.call("bot", { botPatch: syncedModelPatch(bot, patch, () => true, () => undefined) });
        markImported(received, "bot", key.entityId, remote, patch, fields(await botOf(b)));
      };
      await apply();
      for (const peer of [a, b]) expect(await peer.call("nextModel")).toEqual(initial);
      expect(await changes(b, received)).toEqual([]);
      await b.call("bot", { botPatch: usageMovePatch(await botOf(b), fallback) });
      await apply();
      expect(await b.call("nextModel")).toEqual(fallback);
    }
  }, 60_000);

  it("keeps a usage move here across restarts until the other PC picks a model", async () => {
    const { a, b, restart } = await pair(live);
    for (const peer of [a, b]) await peer.call("bot", { botPatch: { modelSelection: initial } });
    const id = await usageTurn(a, "person@example.com");
    await a.call("bot", { botPatch: usageMovePatch(await botOf(a), fallback) });
    if (live) await vi.waitFor(() => expect(storedRow(b, id).tool?.usageWait?.state).toBe("finished"));
    await a.call("settle");
    const changes = await profile(a, b, "pc-a", "pc-b");
    expect(storedRow(b, id).tool?.usageWait).toMatchObject({ ownerDeviceId: "pc-a", account: "person@example.com" });
    const check = async (peer: Peer, selection: BotRecord["modelSelection"]) => {
      expect((await botOf(peer)).modelSelection).toEqual(selection);
      expect(await peer.call("nextModel")).toEqual(selection);
    };
    await check(a, fallback);
    await check(b, initial);
    expect(changes).toEqual({ title: "Updated" });
    const laptop = await restart(b, "pc-b");
    const desk = await restart(a, "pc-a");
    await check(desk, fallback);
    await check(laptop, initial);
    const pick = { ...initial, model: "three" };
    await laptop.call("bot", { botPatch: modelPickPatch(await botOf(laptop), pick) });
    await profile(laptop, desk, "pc-b", "pc-a");
    await check(desk, pick);
    expect(fields(await botOf(desk))).toEqual(fields(await botOf(laptop)));
  }, 60_000);

  it("arrive on the other PC once, quietly, still naming the PC they are about", async () => {
    const { a, b } = await pair(live);
    const id = await usageTurn(a);
    if (live) await vi.waitFor(() => expect(storedRow(b, id).tool?.usageWait?.account).toBe("Claude 2"));
    await a.call("settle");
    await a.call("driveSync");
    await b.call("driveSync");
    await b.call("pull");

    const there = await b.snapshot();
    expect(there.allIds.filter((rowId) => rowId === id)).toHaveLength(1);
    expect(there.activePath.filter((row) => row.kind === "activity")).toHaveLength(1);
    expect(there.quarantineCount).toBe(0);
    const row = storedRow(b, id);
    expect(row).toEqual(storedRow(a, id));
    expect(row.tool?.usageWait).toMatchObject({ ownerDeviceId: "pc-a", account: "Claude 2" });
    expect(row.tool?.usageLimit?.ownerDeviceId).toBe("pc-a");

    const arrivals = there.commitEvents.filter((event) => event.messageId === id);
    expect(arrivals.length).toBeGreaterThan(0);
    expect(arrivals.every((event) => event.importing)).toBe(true);

    const { usagePc } = await import("../usage-pc.ts");
    expect(usagePc(row, "pc-b", () => devices, () => true)).toEqual({ name: "Desk PC" });
    expect(usagePc(storedRow(a, id), "pc-a", () => devices.map((device) => ({ ...device, current: device.deviceId === "pc-a" })), () => true)).toBeUndefined();
  }, 60_000);
});
