import { cpSync, existsSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { estimateContextTokens, prepareModelContext } from "./context-compaction.ts";
import { handFoldedMail, mailForTurn } from "./mail.ts";
import { recoverHandedMail } from "./mail-index.ts";
import { Store, type Message } from "./store.ts";
import { bootRowsNow, testBootReads } from "./testing/boot-rows.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2 } from "./thread-sync.ts";
import { FakeDrive } from "./testing/fake-drive.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import type { Snapshot, TestArgs, TestResult } from "./testing/thread-sync-v2-pc.ts";
import type { PeerNodeCallArgs, PeerNodeInit, PeerSnapshot } from "./live-sync/testing/peer-node.ts";

const LOW = "1a000000-0000-4000-8000-000000000000";
const HIGH = "fc000000-0000-4000-8000-000000000000";
const isConflictNotice = (message: { tool?: { name?: string } }) =>
  [CONFLICT_NOTICE, CONFLICT_NOTICE_V2].some((notice) => message.tool?.name === `error: ${notice}`);

const roots: string[] = [];
const syncPeers: Array<{ close(): Promise<void> }> = [];
const livePeers: Array<{ close(): Promise<void> }> = [];
const servers: Server[] = [];

const temp = (prefix = "branch-merge-") => {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
};

function pc(folder: string, deviceId: string, writer?: string) {
  const dataDir = temp(`pc-${deviceId}-`);
  const worker = new Worker(new URL("./testing/thread-sync-v2-pc.ts", import.meta.url), {
    workerData: { folder, dataDir, deviceId, enabled: true, legacy: false, auto: false, writer },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: "1" },
    execArgv: ["--experimental-strip-types"],
  });
  let seq = 0;
  const pending = new Map<number, { resolve(value: TestResult): void; reject(error: Error): void }>();
  let gone: Error | undefined;
  worker.on("message", ({ id, value, error }: { id: number; value: TestResult; error?: string }) => {
    const req = pending.get(id);
    pending.delete(id);
    if (error) req?.reject(new Error(error));
    else req?.resolve(value);
  });
  worker.on("error", (error) => {
    gone = error instanceof Error ? error : new Error(String(error));
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
  });
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    gone = new Error(`worker exited (${code})`);
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
    resolve();
  }));
  function call<T extends TestResult = TestResult>(method: string, args: TestArgs = {}): Promise<T> {
    if (gone) return Promise.reject(gone);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      // SAFETY: Test callers match each fixture method with its response type.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const handle = {
    call,
    dataDir,
    snapshot: () => call<Snapshot>("snapshot"),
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
  syncPeers.push(handle);
  return handle;
}

function share(to: Array<{ folder: string }>, from: Array<{ folder: string; writer: string }>): void {
  for (const source of from) {
    const dir = join("threads-v2", "bot", "thread", source.writer);
    if (!existsSync(join(source.folder, dir))) continue;
    for (const target of to) if (target.folder !== source.folder) cpSync(join(source.folder, dir), join(target.folder, dir), { recursive: true });
  }
}

function activeRows(snapshot: Snapshot): Message[] {
  const byId = new Map(snapshot.rows.map((row) => [row.id, row]));
  const chain: Message[] = [];
  const seen = new Set<string>();
  for (let id = snapshot.leaf; id && !seen.has(id); ) {
    seen.add(id);
    const row = byId.get(id);
    if (!row) break;
    chain.unshift(row);
    id = row.parentId ?? null;
  }
  return chain;
}

function headValues(dataDir: string): Array<string | null> {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT json FROM sync_v2_frontier WHERE kind = 'head' ORDER BY writer DESC, seq DESC").all()
      .map((row) => {
        // SAFETY: Frontier head packets store a nullable string message id in value.
        return JSON.parse(String(row.json)).value as string | null;
      });
  } finally {
    db.close();
  }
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
  // SAFETY: Server listens on an IPv4 loopback TCP port.
  return { drive, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function spawnLivePeer(init: PeerNodeInit) {
  const worker = new Worker(new URL("./live-sync/testing/peer-node.ts", import.meta.url), {
    workerData: init,
    env: { ...process.env, OMB_DATA_DIR: init.dataDir },
    execArgv: ["--experimental-strip-types"],
  });
  let seq = 0;
  let gone: Error | null = null;
  type PeerReply = { deviceId: string; writerId: string; publicKey: string; port: number } | PeerSnapshot | { message: Message } | Message | boolean | number | null | undefined;
  const pending = new Map<number, { resolve(value: PeerReply): void; reject(error: Error): void }>();
  worker.on("message", ({ id, value, error }: { id: number; value: PeerReply; error?: string }) => {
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
  function call<T extends PeerReply>(method: string, args: PeerNodeCallArgs = {}): Promise<T> {
    if (gone) return Promise.reject(gone);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      // SAFETY: Test worker RPC caller matches each method name with its peer-node response shape.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const info = await call<{ deviceId: string; writerId: string; publicKey: string; port: number }>("info");
  const handle = {
    info,
    url: `http://127.0.0.1:${info.port}`,
    call,
    snapshot: () => call<PeerSnapshot>("snapshot"),
    async close() {
      if (gone) return;
      const timer = setTimeout(() => void worker.terminate(), 10_000);
      try {
        await call("close").catch(() => {});
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  livePeers.push(handle);
  return handle;
}

afterEach(async () => {
  await Promise.all(syncPeers.splice(0).map((peer) => peer.close()));
  await Promise.all(livePeers.splice(0).map((peer) => peer.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

it("does not redeliver a peer reply after only the receiving PC restarts during the sender's live turn", async () => {
  const folder = temp();
  const a = pc(folder, "a");
  const selection = () => ({ instanceId: "test", model: "test" });
  const b = new Store(selection);
  const bot = b.createBot({}, { seedMessages: false });
  const threadId = "thread";
  b.adoptSyncedTask(bot.id, { threadId, title: "Chat", createdAt: 1 }, [], null, true);
  const target = { botId: bot.id, botSyncId: "bot" };
  const sync = createThreadSyncV2Store({
    store: b, dataDir: DATA_DIR, deviceId: "b", folder: () => folder, enabled: () => true,
    target: t => t === threadId ? target : null, bots: () => [target], running: () => false,
    project: m => m, imported: () => {}, maintenance: () => {}, bootReads: testBootReads(DATA_DIR),
  })!;
  let closed = false;
  try {
    const text = "Catering confirmed the lunch order.";
    const row = await a.call<Message>("append", { role: "bot", text, patch: {
      kind: "activity", comm: {
        groupId: "dm", withBotId: "peer", withName: "Peer", withColor: "blue", peer: "reply",
        taskId: "lunch", mailKey: "lunch:reply:thread", state: "done",
      },
    } });
    await a.call("live", { value: true });
    // Apply the fold callback's synchronous write to the worker's row over its async test API.
    const snapshot: Partial<Parameters<typeof handFoldedMail>[0]> = {
      row: () => row,
      patchRow: (_thread, _id, patch) => Object.assign(row, patch),
    };
    handFoldedMail(snapshot as Parameters<typeof handFoldedMail>[0], threadId,
      [{ id: row.id, text, upto: text.length, part: 1 }], [], "still-running-on-a");
    await a.call("patch", { id: row.id, patch: { comm: row.comm } });
    // Drive waits while the turn runs. Copy the committed live feed range, as localPackets does.
    const db = new DatabaseSync(join(a.dataDir, "messages.db"), { readOnly: true });
    try {
      const writerId = String(db.prepare("SELECT writer FROM sync_v2_identity").get()!.writer);
      const packets = db.prepare("SELECT seq, json, hash FROM sync_v2_packets WHERE thread = ? AND writer = ? ORDER BY seq")
        .all(threadId, writerId).map(p => ({
          seq: Number(p.seq), hash: String(p.hash), bytes: Buffer.from(String(p.json)).toString("base64"),
        }));
      const result = await sync.ingestLivePackets({ botSyncId: "bot", threadId, writerId, packets });
      expect(result.rejected).toBe(0);
    } finally {
      db.close();
    }
    expect(b.row(threadId, row.id)?.comm?.read).toMatchObject({ state: "handed", via: "fold" });
    expect(mailForTurn(b, threadId)).toEqual([]);
    await sync.close();
    closed = true;

    const restartAt = Date.now() + 1;
    const reopened = new Store(selection);
    expect(reopened.row(threadId, row.id)?.comm?.read?.at).toBeLessThan(restartAt);
    recoverHandedMail(reopened, bootRowsNow().handed, restartAt);
    expect(activeRows(await a.snapshot()).at(-1)?.comm?.read?.turnId).toBe("still-running-on-a");
    expect(mailForTurn(reopened, threadId).map(part => part.text)).toEqual([]);
  } finally {
    if (!closed) await sync.close();
  }
}, 30_000);

describe("concurrent multi-PC bot and routine branch merge", { timeout: 60_000 }, () => {
  it("replays user messages interleaved into the part of a chat that a different PC summarized offline", async () => {
    const folder = temp();
    const a = pc(folder, "a");
    const b = pc(folder, "b");
    const append = (peer: typeof a, role: Message["role"], text: string, at: number) =>
      peer.call<Message>("append", { role, text, at });
    const t = Date.now() - 86_400_000;
    await append(a, "bot", "We are planning a conference.", t);
    await a.call("flush");
    await b.call("pull");
    const instruction = "Use only the south entrance at Thornfield.";
    const user = await append(a, "user", instruction, t + 1_000);
    await append(a, "bot", "Understood.", t + 2_000);
    await append(a, "user", "Check the delivery schedule.", t + 3_000);
    await append(a, "bot", "Deliveries start at noon.", t + 4_000);
    await append(a, "user", "Write the check-in plan next.", t + 5_000);
    await append(a, "bot", "I have a draft.", t + 6_000);

    await append(b, "bot", "The attendance report is ready.", t + 7_000);
    const report = await append(b, "bot", "Attendance by workshop. ".repeat(1_500), t + 8_000);
    await append(b, "user", "How many attendees in total?", t + 9_000);
    await append(b, "bot", "Total attendance is 400.", t + 10_000);
    const source = activeRows(await b.snapshot());
    expect(source.some(row => row.id === user.id)).toBe(false);
    const summary = await prepareModelContext({
      messages: source, contextWindow: 8_192, taskRecordText: "",
      summarize: async () => "SUMMARY\nThe conference attendance report is ready.",
    });
    if (summary.status !== "ready" || !summary.compaction) throw new Error("expected a saved summary");
    expect(summary.compaction.coveredThroughId).toBe(report.id);
    await b.call("compaction", { compaction: summary.compaction });
    const replay = async (messages: Message[]) => {
      const next = await prepareModelContext({ messages, contextWindow: 200_000, taskRecordText: "" });
      if (next.status !== "ready") throw new Error(next.status);
      return next.transcript;
    };
    const summarized = activeRows(await b.snapshot());
    const original = await replay(summarized);
    const before = activeRows(await a.snapshot());
    expect(before.length).toBeGreaterThan(summarized.length);
    const local = await replay(before);
    expect(local.map(line => line.text)).toContain(instruction);
    await b.call("flush");
    await a.call("pull");
    await a.call("flush");
    await b.call("pull");
    const merged = activeRows(await a.snapshot());
    const synced = activeRows(await b.snapshot());
    expect(merged.map(row => row.id)).toEqual(synced.map(row => row.id));
    expect(merged.find(row => row.id === user.id)?.text).toBe(instruction);
    expect(merged.some(row => row.id === report.id)).toBe(true);
    const actual = await replay(merged);
    expect(actual.map(line => line.text)).toContain(instruction);
    const uncovered = local.slice(1);
    expect(actual).toEqual([original[0], ...uncovered, ...original.slice(1)]);
    expect(estimateContextTokens(actual)).toBe(estimateContextTokens(original) + estimateContextTokens(uncovered));
    expect(await replay(synced)).toEqual(actual);
  });

  it("merges another PC's routine turn into the host's path in time order, survives reload, and records reversible undo", async () => {
    const folder = temp("shared-");
    const host = pc(folder, "host-pc", LOW);
    const other = pc(folder, "other-pc", HIGH);
    // An hour before server start so both PCs are outside the 10-minute wake window.
    const t0 = Date.now() - 60 * 60_000;

    const base = await host.call<Message>("append", { role: "bot", text: "shared status note", at: t0, patch: { kind: "note" } });
    await host.call("flush");
    await other.call("pull");

    // Host writes a deeper turn while busy; other PC's routine fires under the older shared parent.
    const h1 = await host.call<Message>("append", { role: "bot", text: "host step 1", at: t0 + 10_000, patch: { kind: "activity", tool: { name: "Read", ok: true } } });
    const h2 = await host.call<Message>("append", { role: "bot", text: "host reply 1", at: t0 + 20_000 });
    const h3 = await host.call<Message>("append", { role: "user", text: "host follow-up", at: t0 + 50_000 });
    const h4 = await host.call<Message>("append", { role: "bot", text: "host step 2", at: t0 + 80_000, patch: { kind: "activity", tool: { name: "Bash", ok: true } } });
    const h5 = await host.call<Message>("append", { role: "bot", text: "host reply 2", at: t0 + 100_000 });

    const r1 = await other.call<Message>("append", {
      role: "bot",
      text: "Routine \"Evening check\" running",
      at: t0 + 30_000,
      patch: {
        kind: "routine.run",
        origin: "other-pc",
        routineRun: { runId: "run-1", routineId: "rt-1", routineName: "Evening check", status: "running", runOn: "maus", scheduledFor: t0 + 30_000 },
      },
    });
    const r2 = await other.call<Message>("append", { role: "bot", text: "routine tool", at: t0 + 40_000, patch: { kind: "activity", tool: { name: "Read", ok: true } } });
    const r3 = await other.call<Message>("append", { role: "bot", text: "Routine heads-up", at: t0 + 60_000 });
    const r4 = await other.call<Message>("append", {
      role: "bot",
      text: "Pick an option",
      at: t0 + 70_000,
      patch: { kind: "options", card: { title: "Question", subtitle: "Choose one", options: ["A", "B"], askUser: true, staysOpen: true } },
    });
    await other.call("patch", {
      id: r1.id,
      patch: {
        text: "Routine \"Evening check\" completed",
        routineRun: { runId: "run-1", routineId: "rt-1", routineName: "Evening check", status: "completed", runOn: "maus", scheduledFor: t0 + 30_000 },
      },
    });

    const expectedOrder = [base.id, h1.id, h2.id, r1.id, r2.id, h3.id, r3.id, r4.id, h4.id, h5.id];

    // Other PC flushes first; host pulls and must already hold every row in time order before other pulls back.
    await other.call("flush");
    await host.call("pull");
    const hostAfterPull = await host.snapshot();
    expect(activeRows(hostAfterPull).map((row) => row.id)).toEqual(expectedOrder);
    expect(hostAfterPull.rows.filter(isConflictNotice)).toHaveLength(0);
    expect(hostAfterPull.rows.find((row) => row.id === r1.id)?.routineRun?.status).toBe("completed");

    // Host flushes merged path; other PC pulls and converges with zero extra conflict notices.
    await host.call("flush");
    await other.call("pull");
    for (const peer of [host, other]) {
      const snap = await peer.snapshot();
      expect(activeRows(snap).map((row) => row.id)).toEqual(expectedOrder);
      expect(snap.leaf).toBe(h5.id);
      expect(snap.rows).toHaveLength(expectedOrder.length);
      expect(snap.rows.filter(isConflictNotice)).toHaveLength(0);
      expect(headValues(peer.dataDir)).toEqual([h5.id]);

      await peer.call("restart");
      const reloaded = await peer.snapshot();
      expect(activeRows(reloaded).map((row) => row.id)).toEqual(expectedOrder);
      expect(reloaded.leaf).toBe(h5.id);
    }

    // Reparents recorded on the merging PC can be inspected and undone.
    const db = new DatabaseSync(join(host.dataDir, "messages.db"), { readOnly: true });
    try {
      // SAFETY: Selects row_id TEXT and nullable old_parent/new_parent TEXT columns from sync_v2_merges.
      const undoRows = db.prepare("SELECT row_id AS rowId, old_parent AS oldParent, new_parent AS newParent FROM sync_v2_merges WHERE thread = 'thread' ORDER BY id").all() as Array<{ rowId: string; oldParent: string | null; newParent: string | null }>;
      expect(undoRows).toContainEqual({ rowId: r1.id, oldParent: base.id, newParent: h2.id });
    } finally {
      db.close();
    }
  });

  it("converges cleanly when the routine branch is deeper and both PCs pull each other simultaneously", async () => {
    const folderA = temp("iso-a-");
    const folderB = temp("iso-b-");
    const host = pc(folderA, "host-pc", LOW);
    const other = pc(folderB, "other-pc", HIGH);
    const t0 = Date.now() - 60 * 60_000;

    const base = await host.call<Message>("append", { role: "bot", text: "shared base", at: t0, patch: { kind: "note" } });
    await host.call("flush");
    share([{ folder: folderB }], [{ folder: folderA, writer: LOW }]);
    await other.call("pull");

    // Host writes a 2-row turn while other writes a deeper 5-row routine turn.
    const h1 = await host.call<Message>("append", { role: "user", text: "host prompt", at: t0 + 10_000 });
    const h2 = await host.call<Message>("append", { role: "bot", text: "host answer", at: t0 + 80_000 });
    const r1 = await other.call<Message>("append", { role: "bot", text: "Routine started", at: t0 + 20_000, patch: { kind: "routine.run", origin: "other-pc" } });
    const r2 = await other.call<Message>("append", { role: "bot", text: "tool 1", at: t0 + 30_000, patch: { kind: "activity", tool: { name: "Read", ok: true } } });
    const r3 = await other.call<Message>("append", { role: "bot", text: "tool 2", at: t0 + 40_000, patch: { kind: "activity", tool: { name: "Read", ok: true } } });
    const r4 = await other.call<Message>("append", { role: "bot", text: "routine summary", at: t0 + 50_000 });
    const r5 = await other.call<Message>("append", { role: "bot", text: "routine card", at: t0 + 60_000, patch: { kind: "options", card: { title: "Ask", subtitle: "Pick", options: ["Yes", "No"], askUser: true } } });

    await host.call("flush");
    await other.call("flush");
    // Simultaneous exchange before either merge lands on the other PC.
    share([{ folder: folderA }, { folder: folderB }], [{ folder: folderA, writer: LOW }, { folder: folderB, writer: HIGH }]);
    await host.call("pull");
    await other.call("pull");

    for (let round = 0; round < 3; round++) {
      await host.call("flush");
      await other.call("flush");
      share([{ folder: folderA }, { folder: folderB }], [{ folder: folderA, writer: LOW }, { folder: folderB, writer: HIGH }]);
      await host.call("pull");
      await other.call("pull");
    }

    const expectedOrder = [base.id, h1.id, r1.id, r2.id, r3.id, r4.id, r5.id, h2.id];
    for (const peer of [host, other]) {
      const snap = await peer.snapshot();
      expect(activeRows(snap).map((row) => row.id)).toEqual(expectedOrder);
      expect(snap.leaf).toBe(h2.id);
      expect(snap.rows.filter(isConflictNotice)).toHaveLength(0);
      expect(headValues(peer.dataDir)).toEqual([h2.id]);
      await peer.call("restart");
      expect(activeRows(await peer.snapshot()).map((row) => row.id)).toEqual(expectedOrder);
    }
  });

  it("keeps live-sync concurrent routine streaming and status patch in time order on both PCs", async () => {
    const { url: driveBaseUrl } = await startFakeDriveBridge();
    const rootA = temp("live-host-");
    const rootB = temp("live-other-");
    const host = await spawnLivePeer({
      dataDir: join(rootA, "data"),
      mirrorDir: join(rootA, "mirror"),
      deviceId: "host-pc",
      ownerSub: "owner-1",
      workspaceId: "ws-1",
      driveBaseUrl,
      writerId: LOW,
      autoBroadcastCommits: true,
    });
    const other = await spawnLivePeer({
      dataDir: join(rootB, "data"),
      mirrorDir: join(rootB, "mirror"),
      deviceId: "other-pc",
      ownerSub: "owner-1",
      workspaceId: "ws-1",
      driveBaseUrl,
      writerId: HIGH,
      autoBroadcastCommits: true,
    });
    await host.call("allowPeer", { peerDeviceId: "other-pc", peerPublicKey: other.info.publicKey });
    await other.call("allowPeer", { peerDeviceId: "host-pc", peerPublicKey: host.info.publicKey });

    const t0 = Date.now() - 60 * 60_000;
    const base = (await host.call<{ message: Message }>("append", { role: "bot", kind: "note", text: "shared base", at: t0 })).message;
    await host.call("flush");
    await host.call("driveSync");
    await other.call("driveSync");
    await other.call("pull");

    await host.call("connect", { peerDeviceId: "other-pc", peerWriterId: other.info.writerId, peerUrl: other.url });
    await other.call("connect", { peerDeviceId: "host-pc", peerWriterId: host.info.writerId, peerUrl: host.url });
    await vi.waitFor(async () => {
      expect((await host.snapshot()).receiverState).toBe("connected");
      expect((await other.snapshot()).receiverState).toBe("connected");
    });

    // Both PCs are busy at once: host runs its turn while other starts its routine under base.
    await host.call("setRunning", { running: true });
    await other.call("setRunning", { running: true });

    const h1 = (await host.call<{ message: Message }>("append", { role: "bot", kind: "activity", text: "host tool", at: t0 + 10_000, tool: { name: "Read", ok: true } })).message;
    const r1 = (await other.call<{ message: Message }>("append", { role: "bot", kind: "routine.run", text: "Routine running", at: t0 + 20_000 })).message;
    const h2 = (await host.call<{ message: Message }>("append", { role: "bot", kind: "text", text: "host answer", at: t0 + 40_000 })).message;

    // Wait for r1 to stage on host while host is busy, then host finishes and settles mid-routine.
    await vi.waitFor(async () => expect((await host.snapshot()).pendingCount).toBeGreaterThan(0));
    await host.call("setRunning", { running: false });
    await host.call("settle");

    // Host immediately shows [base, h1, r1, h2] in time order while other PC is still running.
    expect((await host.snapshot()).activePath.map((row) => row.id)).toEqual([base.id, h1.id, r1.id, h2.id]);

    // Other PC finishes its routine: writes more rows under r1 and patches r1 to completed.
    const r2 = (await other.call<{ message: Message }>("append", { role: "bot", kind: "activity", text: "routine tool", at: t0 + 30_000, tool: { name: "Read", ok: true } })).message;
    const r3 = (await other.call<{ message: Message }>("append", { role: "bot", kind: "text", text: "routine heads-up", at: t0 + 50_000 })).message;
    const r4 = (await other.call<{ message: Message }>("append", { role: "bot", kind: "options", text: "routine card", at: t0 + 60_000 })).message;
    await other.call("patch", { id: r1.id, text: "Routine completed" });
    await other.call("setRunning", { running: false });
    await other.call("settle");

    const expectedOrder = [base.id, h1.id, r1.id, r2.id, h2.id, r3.id, r4.id];
    await vi.waitFor(async () => {
      const snapA = await host.snapshot();
      const snapB = await other.snapshot();
      expect(snapA.activePath.map((row) => row.id)).toEqual(expectedOrder);
      expect(snapB.activePath.map((row) => row.id)).toEqual(expectedOrder);
      expect(snapA.activePath.find((row) => row.id === r1.id)?.text).toBe("Routine completed");
      expect(snapB.activePath.find((row) => row.id === r1.id)?.text).toBe("Routine completed");
    }, { timeout: 10_000 });

    // Drive catch-up adds no conflict notices or quarantines.
    await host.call("settle");
    await other.call("settle");
    await host.call("driveSync");
    await other.call("driveSync");
    await host.call("pull");
    await other.call("pull");
    for (const peer of [host, other]) {
      const snap = await peer.snapshot();
      expect(snap.activePath.map((row) => row.id)).toEqual(expectedOrder);
      expect(snap.activePath.find((row) => row.id === r1.id)?.text).toBe("Routine completed");
      expect(snap.quarantineCount).toBe(0);
    }
  });

  it("continues a live chat on another PC mid-answer and keeps all versions across Drive and restart", async () => {
    const { url: driveBaseUrl } = await startFakeDriveBridge();
    const setup = (deviceId: string, writerId: string) => {
      const root = temp();
      return { dataDir: join(root, "data"), mirrorDir: join(root, "mirror"), deviceId, writerId, driveBaseUrl, ownerSub: "owner", workspaceId: "workspace" };
    };
    const first = setup("first", LOW);
    const second = setup("second", HIGH);
    const a = await spawnLivePeer(first);
    const b = await spawnLivePeer(second);
    for (const [local, remote] of [[a, b], [b, a]]) {
      await local.call("allowPeer", { peerDeviceId: remote.info.deviceId, peerPublicKey: remote.info.publicKey });
    }
    for (const [local, remote] of [[a, b], [b, a]]) {
      await local.call("connect", { peerDeviceId: remote.info.deviceId, peerWriterId: remote.info.writerId, peerUrl: remote.url });
      await vi.waitFor(async () => expect((await local.snapshot()).receiverState).toBe("connected"), { timeout: 10_000 });
    }
    const send = async (peer: typeof a, role: Message["role"], text: string, at: number) =>
      (await peer.call<{ message: Message }>("append", { role, text, at })).message;
    const t = Date.now() - 60_000;
    const prompt = await send(a, "user", "Check the draft", t);
    await vi.waitFor(async () => expect((await b.snapshot()).leaf).toBe(prompt.id), { timeout: 10_000 });
    await a.call("setRunning", { running: true });
    await b.call("setRunning", { running: true });
    const working = await send(a, "bot", "Reading the draft", t + 1);
    const draft = await send(b, "user", "Check the notes", t + 2);
    const original = await send(b, "bot", "Notes checked", t + 3);
    const edit = await b.call<Message>("branch", { id: draft.id, text: "Check the summary" });
    const answer = await send(b, "bot", "Summary checked", edit.at);
    const retry = await b.call<Message>("branch", { id: edit.id, text: edit.text });
    const finished = await send(a, "bot", "Draft checked", retry.at + 1);
    const revised = await send(b, "bot", "Summary ready", retry.at + 2);
    await vi.waitFor(async () => expect((await a.snapshot()).pendingCount).toBeGreaterThanOrEqual(12), { timeout: 10_000 });
    await a.call("setRunning", { running: false });
    await a.call("settle");
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const selected = [prompt, working, retry, finished, revised];
    const versions = [draft, original, edit, answer];
    const check = async (peer: typeof a) => {
      const snap = await peer.snapshot();
      expect(snap.activePath.map((row) => row.id)).toEqual(selected.map((row) => row.id));
      expect(snap.allIds.sort()).toEqual([...selected, ...versions].map((row) => row.id).sort());
      expect(snap.quarantineCount).toBe(0);
    };
    for (const peer of [a, b]) await vi.waitFor(() => check(peer), { timeout: 10_000 });
    for (const peer of [a, b]) await peer.call("disconnect");
    for (const peer of [a, b]) await peer.call("flush");
    for (const peer of [a, b, a]) await peer.call("driveSync");
    for (const peer of [a, b]) {
      await peer.call("pull");
      await check(peer);
      await peer.close();
    }
    for (const init of [first, second]) {
      const peer = await spawnLivePeer(init);
      await check(peer);
      for (const [version, reply] of [[draft, original], [edit, answer]]) {
        await peer.call("select", { id: version.id });
        expect((await peer.snapshot()).activePath.map((row) => row.id)).toEqual([prompt.id, working.id, version.id, reply.id]);
      }
      await peer.call("select", { id: retry.id });
      await check(peer);
    }
  });

  it("preserves intentional edit and retry branches and version switching across PCs", async () => {
    const folder = temp("edit-");
    const host = pc(folder, "host-pc", LOW);
    const other = pc(folder, "other-pc", HIGH);
    const t0 = Date.now() - 60 * 60_000;

    const u1 = await host.call<Message>("append", { role: "user", text: "first draft", at: t0 });
    const a1 = await host.call<Message>("append", { role: "bot", text: "first reply", at: t0 + 5_000 });
    await host.call("flush");
    await other.call("pull");

    // Cross-PC edit/retry race: other edits u1 while host concurrently appends a2 under a1.
    const u2 = await other.call<Message>("branch", { id: u1.id, text: "edited draft" });
    const a2 = await other.call<Message>("append", { role: "bot", text: "edited reply", at: t0 + 25_000 });
    const hostExtra = await host.call<Message>("append", { role: "bot", text: "host extra", at: t0 + 15_000 });

    await host.call("flush");
    await other.call("flush");
    await host.call("pull");
    await other.call("pull");
    await host.call("flush");
    await other.call("flush");
    await host.call("pull");
    await other.call("pull");

    // The edit beats the answer that went on, and u1 and u2 remain sibling versions (never merged onto one path).
    for (const peer of [host, other]) {
      const snap = await peer.snapshot();
      const pathIds = activeRows(snap).map((row) => row.id);
      expect([pathIds.includes(u1.id), pathIds.includes(u2.id)]).toEqual([false, true]);
      expect(snap.rows.find((row) => row.id === u1.id)?.parentId).toBe(null);
      expect(snap.rows.find((row) => row.id === u2.id)?.parentId).toBe(null);
      expect(snap.rows.some((row) => row.id === hostExtra.id)).toBe(true);
      expect(snap.rows.some((row) => row.id === a1.id)).toBe(true);
      expect(snap.rows.some((row) => row.id === a2.id)).toBe(true);
    }

    // Explicit version switch still selects the chosen branch on both PCs and survives reload.
    await host.call("head", { id: u2.id });
    await host.call("flush");
    await other.call("pull");
    for (const peer of [host, other]) {
      const snap = await peer.snapshot();
      expect(activeRows(snap).filter((row) => !isConflictNotice(row)).map((row) => row.id)).toEqual([u2.id, a2.id]);
      await peer.call("restart");
      expect(activeRows(await peer.snapshot()).filter((row) => !isConflictNotice(row)).map((row) => row.id)).toEqual([u2.id, a2.id]);
    }
  });

  it("keeps edit siblings grouped when a concurrent routine merges around them", async () => {
    const folder = temp("edit-around-");
    const host = pc(folder, "host-pc", LOW);
    const other = pc(folder, "other-pc", HIGH);
    const t0 = Date.now() - 60 * 60_000;

    const base = await host.call<Message>("append", { role: "bot", text: "shared base", at: t0, patch: { kind: "note" } });
    await host.call("flush");
    await other.call("pull");

    const h1 = await host.call<Message>("append", { role: "bot", text: "host start", at: t0 + 10_000 });
    const u1 = await host.call<Message>("append", { role: "user", text: "original ask", at: t0 + 30_000 });
    const a1 = await host.call<Message>("append", { role: "bot", text: "original reply", at: t0 + 35_000 });
    const u2 = await host.call<Message>("branch", { id: u1.id, text: "edited ask" });
    const a2 = await host.call<Message>("append", { role: "bot", text: "edited reply", at: t0 + 45_000 });

    const r1 = await other.call<Message>("append", { role: "bot", text: "Routine card", at: t0 + 20_000, patch: { kind: "routine.run", origin: "other-pc" } });
    const r2 = await other.call<Message>("append", { role: "bot", text: "Routine heads-up", at: t0 + 50_000 });

    await other.call("flush");
    await host.call("pull");
    await host.call("flush");
    await other.call("pull");

    for (const peer of [host, other]) {
      const snap = await peer.snapshot();
      const ids = activeRows(snap).map((row) => row.id);
      expect(ids[0]).toBe(base.id);
      expect(ids).toContain(h1.id);
      expect(ids).toContain(r1.id);
      expect(ids).toContain(r2.id);
      expect(ids).toContain(u2.id);
      expect(ids).toContain(a2.id);
      expect(ids).not.toContain(u1.id);
      expect(ids).not.toContain(a1.id);
      // Original and edited user versions still share the exact same parentId for version switching.
      expect(snap.rows.find((row) => row.id === u1.id)?.parentId).toBe(snap.rows.find((row) => row.id === u2.id)?.parentId);
    }
  });
});
