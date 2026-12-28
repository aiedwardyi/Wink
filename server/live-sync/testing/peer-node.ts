import { mkdirSync, readdirSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";

import { createDriveClient } from "../../drive-client.ts";
import { createDriveMirror } from "../../drive-mirror.ts";
import { closeMessageDb, messageDatabase } from "../../message-db.ts";
import { isConflictNotice } from "../../../shared/sync-notice.ts";
import { seatKey } from "../../rooms/seat-key.ts";
import { Store, type BotRecord, type Message } from "../../store.ts";
import { createThreadSyncV2Store } from "../../thread-sync-v2-store.ts";
import { createSyncEngine, type RawSyncPacket } from "../../thread-sync-v2-engine.ts";
import { createLiveSyncAuth, createLiveSyncPeerClient } from "../auth.ts";
import { createLiveSyncFeed } from "../feed.ts";
import type { LiveCardFrame, LiveSyncDeltaFrame, LiveSyncHelloFrame, LiveSyncPreviewClearFrame } from "../protocol.ts";
import { createLiveSyncReceiver, type LiveSyncReceiver } from "../receiver.ts";
import { listDevices, writeDeviceRecord } from "../../device-sync.ts";
import { createLiveSyncWire, defaultPeerUrls, isLiveSyncPath, type LiveSyncRuntimeEvent, type LiveSyncWire, type PeerPreviewBroadcast } from "../wire.ts";

export interface PeerNodeInit {
  dataDir: string;
  mirrorDir: string;
  deviceId: string;
  ownerSub: string;
  workspaceId: string;
  driveBaseUrl: string;
  writerId?: string;
  autoBroadcastCommits?: boolean;
  /** Runs through the app's live sync wire instead of a bare feed and receiver. */
  wired?: { deviceFolder: string; relay?: boolean };
}

export interface PeerNodeCallArgs {
  botPatch?: Partial<BotRecord>;
  threadId?: string;
  peerDeviceId?: string;
  peerWriterId?: string;
  peerPublicKey?: string;
  peerUrl?: string;
  text?: string;
  role?: Message["role"];
  kind?: Message["kind"];
  id?: string;
  parentId?: string | null;
  at?: number;
  tool?: Message["tool"];
  turnId?: string;
  itemId?: string;
  streamKind?: string;
  reason?: LiveSyncPreviewClearFrame["reason"];
  deltas?: Array<{ text: string; streamKind?: string; itemId?: string }>;
  running?: boolean;
  afterSeq?: number;
  writerId?: string;
  botSyncId?: string;
  packets?: RawSyncPacket[];
  initialCursor?: string | null;
  retryMinMs?: number;
  autoBroadcastCommits?: boolean;
  port?: number;
  events?: LiveSyncRuntimeEvent[];
  publishWriter?: boolean;
  group?: boolean;
  holdAfterWrite?: boolean;
  count?: number;
}

export interface RecordedPreview {
  frame: PeerPreviewBroadcast;
  receivedNs: string;
}

export interface RecordedDelta {
  frame: LiveSyncDeltaFrame;
  receivedNs: string;
  messageCountAtReceipt: number;
}

export interface RecordedCommitEvent {
  type: "message" | "message.patch" | "thread";
  messageId?: string;
  receivedNs: string;
  importing: boolean;
}

export interface PeerSnapshot {
  deviceId: string;
  writerId: string;
  publicKey: string;
  port: number;
  messageCount: number;
  packetCount: number;
  pendingCount: number;
  changeCount: number;
  quarantineCount: number;
  headCount: number;
  fileCount: number;
  leaf: string | null;
  activePath: Array<{ id: string; role: string; kind: string; text?: string; toolOk?: boolean }>;
  allIds: string[];
  rows: Array<{ id: string; parentId: string | null; text: string | null; notice: boolean }>;
  gzipFiles: string[];
  deltas: RecordedDelta[];
  clears: LiveSyncPreviewClearFrame[];
  hellos: LiveSyncHelloFrame[];
  rejections: Array<{ reason: string; status: number }>;
  commitEvents: RecordedCommitEvent[];
  receiverState: string;
  receiverCursor: string | null;
  previews: RecordedPreview[];
  replay: PeerPreviewBroadcast[];
  wirePeers: Array<{ deviceId: string; state: string }>;
}

const initSchema = z.object({
  dataDir: z.string(),
  mirrorDir: z.string(),
  deviceId: z.string(),
  ownerSub: z.string(),
  workspaceId: z.string(),
  driveBaseUrl: z.string(),
  writerId: z.string().optional(),
  autoBroadcastCommits: z.boolean().optional(),
  wired: z.object({ deviceFolder: z.string(), relay: z.boolean().optional() }).optional(),
});

const init = initSchema.parse(workerData);
mkdirSync(init.dataDir, { recursive: true });
mkdirSync(init.mirrorDir, { recursive: true });

if (init.writerId) {
  messageDatabase().exec("CREATE TABLE IF NOT EXISTS sync_v2_identity (id INTEGER PRIMARY KEY CHECK (id = 1), device TEXT NOT NULL, writer TEXT NOT NULL)");
  messageDatabase().prepare("INSERT OR IGNORE INTO sync_v2_identity VALUES (1, ?, ?)").run(init.deviceId, init.writerId);
}

const publicKey = seatKey(init.dataDir);
const store = new Store(() => ({ instanceId: "test", model: "test" }));
const BOT_SYNC_ID = "bot-shared";
const THREAD_ID = "thread-shared";
const bot = store.botByThread(THREAD_ID) ?? store.createBot({}, { seedMessages: false });
if (!store.taskByThread(bot.id, THREAD_ID)) store.adoptSyncedTask(bot.id, { threadId: THREAD_ID, title: "Shared", createdAt: 1 }, [], null, true);

const runningThreads = new Set<string>();
let autoBroadcastCommits = init.autoBroadcastCommits ?? true;
const allowedPeers = new Map<string, string>();
let ownerSub: string | null = init.ownerSub;
let workspaceId: string | null = init.workspaceId;

const deltas: RecordedDelta[] = [];
const clears: LiveSyncPreviewClearFrame[] = [];
const hellos: LiveSyncHelloFrame[] = [];
const rejections: Array<{ reason: string; status: number }> = [];
const commitEvents: RecordedCommitEvent[] = [];
const piles: string[] = [];
const pages: number[] = [];
const shown: string[] = [];
store.onChange(change => {
  if (change.type === "message" && !change.beside && change.message.text) shown.push(change.message.text);
}, threadId => {
  pages.push(messageCount(threadId));
  for (const row of store.activePath(threadId)) if (row.text) shown.push(row.text);
});
const previews: RecordedPreview[] = [];
const peerPorts = new Map<string, number>();
let wire: LiveSyncWire | null = null;
let full = false;

const sync = createThreadSyncV2Store({
  store,
  dataDir: init.dataDir,
  deviceId: init.deviceId,
  folder: () => init.mirrorDir,
  enabled: () => true,
  target: (threadId) => (store.taskByThread(bot.id, threadId) ? { botId: bot.id, botSyncId: BOT_SYNC_ID } : null),
  bots: () => [{ botId: bot.id, botSyncId: BOT_SYNC_ID }],
  running: (threadId) => runningThreads.has(threadId),
  project: (message) => message,
  imported: () => {},
  maintenance: () => {},
  catchingUp: (threadId) => piles.push(threadId),
  away: (writerId) => wire?.away(writerId) ?? true,
  landed: (threadId, needed) => wire?.landed(threadId, needed),
  onLocalCommit: (commit) => {
    if (!autoBroadcastCommits) return;
    if (wire) wire.localCommit(commit);
    else feed.publishCommit(commit);
  },
})!;

const auth = createLiveSyncAuth({
  dataDir: init.dataDir,
  deviceId: init.deviceId,
  ownerSub: () => ownerSub,
  workspaceId: () => workspaceId,
  peerPublicKey: (peerDeviceId) => allowedPeers.get(peerDeviceId) ?? null,
});

const feed = createLiveSyncFeed({
  auth,
  source: sync,
  heartbeatMs: 0,
});

store.onChange((change) => {
  if (change.type === "message" || change.type === "message.patch") {
    commitEvents.push({
      type: change.type,
      messageId: change.message.id,
      receivedNs: process.hrtime.bigint().toString(),
      importing: store.importingSync,
    });
    if (change.type === "message" && change.imported) wire?.imported(change.threadId, change.message);
  } else if (change.type === "thread") {
    commitEvents.push({
      type: "thread",
      receivedNs: process.hrtime.bigint().toString(),
      importing: store.importingSync,
    });
  } else if (change.type === "thread.deleted") wire?.deleted(change.threadId);
});

const driveClient = createDriveClient({
  getAccessToken: async () => "test-token",
  fetch: async (input, requestInit) => {
    const req = new Request(input, requestInit);
    const parsed = new URL(req.url);
    const target = `${init.driveBaseUrl}${parsed.pathname}${parsed.search}`;
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.from(await req.arrayBuffer());
    return fetch(target, { method: req.method, headers: req.headers, body });
  },
});

const mirror = createDriveMirror({
  owner: { issuer: "https://accounts.google.com", sub: init.ownerSub },
  mirrorPath: init.mirrorDir,
  statePath: join(init.dataDir, "drive-table.json"),
  ownIds: {
    profileDeviceId: init.deviceId,
    writerId: sync.writerId,
    memoryDeviceId: init.deviceId.padEnd(12, "0").slice(0, 12).replace(/[^0-9a-f]/gi, "a").toLowerCase(),
  },
  client: driveClient,
});

function publishRelayRecord(host?: string) {
  writeDeviceRecord(init.wired!.deviceFolder, {
    deviceId: init.deviceId, name: init.deviceId, host: "", syncRelayHost: host,
    syncWriter: sync.writerId, syncKey: publicKey, chatSync: 2,
  }, Date.now());
}

const relay = init.wired?.relay ? await (await import("./relay.ts")).relayPc({
  liveSync: (req, res) => wire!.handle(req, res),
  onSyncHost: (host) => publishRelayRecord(host ?? undefined),
}, init.ownerSub) : null;

let frozen = false;
let claims = 0;
let pendingClaims = 0;
let strayReplies = 0;
let blocked = false;
let gate: Promise<void> | undefined;
let heldWriter: string | undefined;
let release: (() => void) | undefined;
async function waitAtGate() {
  if (!gate) return;
  blocked = true;
  await gate;
  blocked = false;
}

const answered: Array<{ first: number; last: number }> = [];
const watched = { ...sync, progress: () => autoBroadcastCommits ? sync.progress() : [], localPackets(threadId: string, afterSeq = 0, limit?: number, maxBytes?: number) {
  const range = sync.localPackets(threadId, afterSeq, limit, maxBytes);
  if (maxBytes !== undefined && range?.packets.length) answered.push({ first: afterSeq + 1, last: range.packets.at(-1)!.seq });
  return range;
} };

if (init.wired) {
  const deviceFolder = init.wired.deviceFolder;
  const receiverOptions = {
    allowInsecureHttp: true, retryMinMs: 50, retryMaxMs: 200,
    onCard(frame: LiveCardFrame) {
      if (frame.kind === "card.claim") claims++;
      else if (frame.pending) pendingClaims++;
      if (!frozen) wire!.cardClaims!.receive(frame);
    },
  };
  wire = createLiveSyncWire({
    dataDir: init.dataDir,
    deviceId: () => init.deviceId,
    ownerSub: () => ownerSub,
    workspaceId: () => workspaceId,
    devices: () => listDevices(deviceFolder, init.deviceId, Date.now()),
    sync: () => gate ? { ...watched, async ingestLivePackets(input) {
      if (!heldWriter || input.writerId === heldWriter) await waitAtGate();
      return watched.ingestLivePackets(input);
    } } : watched,
    isThreadEligible: (threadId) => Boolean(store.taskByThread(bot.id, threadId)),
    store,
    preview: (frame) => previews.push({ frame, receivedNs: process.hrtime.bigint().toString() }),
    pull: (threadId) => void sync.pull(threadId),
    catchingUp: (threadId) => piles.push(threadId),
    relay: (listed, owner) => relay?.access.syncRelay.recheck(listed, owner),
    peerUrls: (device, self) => {
      if (relay && !defaultPeerUrls(device, self).includes(`https://${device.syncRelayHost}`)) return [];
      return peerPorts.has(device.deviceId) ? [`http://127.0.0.1:${peerPorts.get(device.deviceId)}`] : [];
    },
    receiverOptions,
    feedOptions: { heartbeatMs: 0 },
  });
}

let cut = false;
const server: Server = createServer((req, res) => {
  if (cut) return void req.destroy();
  if (relay) return relay.forward(req, res);
  if (wire) {
    if (isLiveSyncPath(req.url)) void wire.handle(req, res);
    else {
      res.writeHead(404);
      res.end();
    }
    return;
  }
  void feed.handle(req, res).then((handled) => {
    if (!handled && !res.headersSent) {
      res.writeHead(404);
      res.end();
    }
  });
});

let receiver: LiveSyncReceiver | null = null;

function messageCount(threadId: string): number {
  return Number(messageDatabase().prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").get(threadId)!.n);
}

function walkGzip(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...walkGzip(join(dir, entry.name), rel));
    else if (entry.name.endsWith(".gz") || entry.name.endsWith(".tmp")) found.push(rel);
  }
  return found.sort();
}

function snapshot(threadId: string): PeerSnapshot {
  const db = messageDatabase();
  const active = store.activePath(threadId).map((row) => ({
    id: row.id,
    role: row.role,
    kind: row.kind,
    text: row.text,
    toolOk: row.tool?.ok,
  }));
  const allIds = db.prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId).map((row) => String(row.id));
  // SAFETY: Server is listening on an IPv4 loopback TCP port before handling worker requests.
  const port = (server.address() as AddressInfo).port;
  return {
    deviceId: init.deviceId,
    writerId: sync.writerId,
    publicKey,
    port,
    messageCount: Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?").get(threadId)!.n),
    packetCount: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_packets WHERE thread = ?").get(threadId)!.n),
    pendingCount: Number(db.prepare(`SELECT
      (SELECT COUNT(*) FROM sync_v2_packets WHERE thread = ?1 AND applied = 0) +
      (SELECT COUNT(*) FROM sync_v2_changes WHERE thread = ?1 AND cursor > (SELECT cursor FROM sync_v2_store WHERE threadId = ?1)) AS n`).get(threadId)!.n),
    changeCount: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_changes WHERE thread = ?").get(threadId)!.n),
    quarantineCount: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_quarantine WHERE thread = ?").get(threadId)!.n),
    headCount: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_heads WHERE thread = ?").get(threadId)!.n),
    fileCount: Number(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_files WHERE thread = ?").get(threadId)!.n),
    leaf: store.activeLeaf(threadId),
    activePath: active,
    allIds,
    rows: store.messagesFor(threadId).map((row) => ({ id: row.id, parentId: row.parentId ?? null, text: row.text ?? null, notice: isConflictNotice(row) })),
    gzipFiles: [...walkGzip(init.dataDir, "data"), ...walkGzip(init.mirrorDir, "mirror")],
    deltas: [...deltas],
    clears: [...clears],
    hellos: [...hellos],
    rejections: [...rejections],
    commitEvents: [...commitEvents],
    receiverState: receiver?.state() ?? "none",
    receiverCursor: receiver?.cursor() ?? null,
    previews: [...previews],
    replay: wire?.previews() ?? [],
    wirePeers: wire?.peers() ?? [],
  };
}

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

parentPort!.on("message", async ({ id, method, args = {} }: { id: number; method: string; args?: PeerNodeCallArgs }) => {
  const threadId = args.threadId ?? THREAD_ID;
  try {
    let value: object | string | number | boolean | null = null;
    switch (method) {
      case "fillDisk": {
        const db = messageDatabase();
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        db.exec(`PRAGMA max_page_count = ${db.prepare("PRAGMA page_count").get()!.page_count}`);
        const save = watched.ingestLivePackets;
        watched.ingestLivePackets = async (input) => {
          try {
            return await save(input);
          } catch (error) {
            full = error instanceof Error && "errcode" in error && error.errcode === 13;
            throw error;
          }
        };
        break;
      }
      case "full":
        value = full;
        break;
      case "freeDisk":
        messageDatabase().exec("PRAGMA max_page_count = 2147483646");
        break;
      case "freeze":
        frozen = args.running ?? true;
        break;
      case "hold":
        heldWriter = args.writerId;
        gate = new Promise<void>(resolve => { release = resolve; });
        break;
      case "release":
        release?.();
        gate = undefined;
        break;
      case "cardState":
        value = { claims, pendingClaims, blocked, strayReplies, loaded: store.loaded(threadId) };
        break;
      case "evict":
        store["threads"].delete(threadId);
        break;
      case "claimTimes": {
        const times: number[] = [];
        for (let i = 0; i < 100; i++) {
          const start = performance.now();
          await wire!.cardClaims!.run(threadId, args.id!, async () => times.push(performance.now() - start));
        }
        value = times;
        break;
      }
      case "prepareCard": {
        await import("./tap.ts");
        const replyId = args.parentId ?? undefined;
        if (args.group) store.addSyncedGroup({
          id: "group", threadId, name: "Group", memberIds: [bot.id], defaultResponder: { kind: "everyone" },
          tasks: [{ threadId, title: "Shared", createdAt: 1 }], bulletin: "", unread: false, createdAt: 1, busyBotId: null,
        });
        const card: Message = {
          id: args.id!, role: "bot", kind: "options", at: 2000,
          from: { botId: bot.id, name: bot.name, color: bot.color },
          card: { title: "Q", subtitle: "Ship?", options: ["Yes", "No"], askUser: true, staysOpen: true, replyId },
        };
        store.appendMessage(threadId, card);
        if (replyId) {
          store.appendMessage(threadId, { role: "bot", kind: "text", text: "Still working", parentId: replyId });
          store.setActivity(bot.id, "working");
        }
        break;
      }
      case "rows":
        value = store.messagesFor(threadId);
        break;
      case "tap": {
        const { tap } = await import("./tap.ts");
        value = await tap(store, bot, wire, args, waitAtGate);
        break;
      }
      case "bot":
        value = args.botPatch ? store.patchBot(bot.id, args.botPatch) : bot;
        break;
      case "nextModel": {
        const { AccountService } = await import("../../accounts.ts");
        const { BotAccounts } = await import("../../bot-accounts.ts");
        const { ProviderRegistry } = await import("../../harness/registry.ts");
        const accounts = new AccountService(init.dataDir, () => ({}));
        value = new BotAccounts(accounts, new ProviderRegistry([]), store, { captured: () => null }).resolve(bot);
        break;
      }
      case "info": {
        // SAFETY: Server is listening on an IPv4 loopback TCP port.
        const port = (server.address() as AddressInfo).port;
        value = { deviceId: init.deviceId, writerId: sync.writerId, publicKey, port };
        break;
      }
      case "allowPeer":
        allowedPeers.set(args.peerDeviceId!, args.peerPublicKey!);
        break;
      case "publishRecord": {
        if (relay) {
          publishRelayRecord();
          break;
        }
        const older = args.publishWriter === false;
        writeDeviceRecord(init.wired!.deviceFolder, {
          deviceId: init.deviceId,
          name: init.deviceId,
          host: `${init.deviceId}.test-net.ts.net`,
          chatSync: 2,
          syncWriter: older ? undefined : sync.writerId,
          syncKey: older ? undefined : publicKey,
        }, Date.now());
        break;
      }
      case "setPeerPort":
        peerPorts.set(args.peerDeviceId!, args.port!);
        break;
      case "refuseRelay":
        relay!.relay.googleEnrollAnswer = () => ({ status: 403, body: '{"error":"account-full"}' });
        break;
      case "joins":
        value = relay!.relay.googleEnrollBodies.length;
        break;
      case "later":
      case "clock": {
        const [now, running] = [Date.now, performance.now.bind(performance)];
        Date.now = () => now() + args.at!;
        if (method === "later") performance.now = () => running() + args.at!;
        break;
      }
      case "recheck":
        wire!.recheck();
        break;
      case "cut":
        cut = args.running ?? true;
        if (cut) server.closeAllConnections();
        break;
      case "appendMany":
        for (let i = 1; i <= args.count!; i++) {
          store.appendMessage(threadId, { role: "user", kind: "text", text: `${args.text} ${i}` });
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        break;
      case "count":
        value = messageCount(threadId);
        break;
      case "beforeSend":
        await wire!.waitForChat(threadId);
        value = messageCount(threadId);
        break;
      case "pages":
        value = pages;
        break;
      case "shown":
        value = shown;
        break;
      case "answered":
        value = answered;
        break;
      case "piles":
        value = piles;
        break;
      case "behind":
        value = wire!.filling(threadId) || sync.piled(threadId);
        break;
      case "createTask":
        value = store.createTask(bot.id, "Second", false)!.threadId;
        break;
      case "stage":
        value = createSyncEngine({ dataDir: init.dataDir, deviceId: init.deviceId, folder: init.mirrorDir, staged: true })
          .ingestLivePackets({ botSyncId: BOT_SYNC_ID, threadId }, args.writerId!, args.packets!).staged;
        break;
      case "applyPending":
        value = createSyncEngine({ dataDir: init.dataDir, deviceId: init.deviceId, folder: init.mirrorDir, staged: true })
          .applyPending({ botSyncId: BOT_SYNC_ID, threadId }).applied;
        break;
      case "runtime": {
        // As the app's runtime handler does: events go to live sync, and a finished answer is saved right after its event.
        const sentNs: string[] = [];
        for (const event of args.events ?? []) {
          sentNs.push(process.hrtime.bigint().toString());
          wire!.runtime(event);
          if (event.type === "item.completed" && args.text !== undefined) {
            store.appendMessage(threadId, { role: "bot", kind: "text", text: args.text, at: args.at ?? Date.now() });
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        value = { sentNs };
        break;
      }
      case "revokePeer":
        allowedPeers.delete(args.peerDeviceId!);
        value = feed.recheckEligibility();
        break;
      case "setAutoBroadcast":
        autoBroadcastCommits = Boolean(args.autoBroadcastCommits);
        break;
      case "connect": {
        await receiver?.stop();
        const peerId = args.peerDeviceId!;
        const peerClient = createLiveSyncPeerClient({
          dataDir: init.dataDir,
          deviceId: init.deviceId,
          hostDeviceId: peerId,
          ownerSub: () => ownerSub,
          workspaceId: () => workspaceId,
          hostPublicKey: () => allowedPeers.get(peerId) ?? null,
        });
        receiver = createLiveSyncReceiver({
          url: args.peerUrl!,
          allowInsecureHttp: true,
          peerClient,
          hostWriterId: () => args.peerWriterId ?? null,
          sink: sync,
          initialCursor: args.initialCursor ?? null,
          staleMs: 0,
          retryMinMs: args.retryMinMs ?? 50,
          retryMaxMs: 200,
          onDelta: (frame) => deltas.push({ frame, receivedNs: process.hrtime.bigint().toString(), messageCountAtReceipt: messageCount(frame.threadId) }),
          onPreviewClear: (frame) => clears.push(frame),
          onHello: (frame) => hellos.push(frame),
          onCard: wire ? frame => { if (frame.kind === "card.reply") strayReplies++; } : undefined,
          onRejected: (reason, status) => rejections.push({ reason, status }),
        });
        receiver.start();
        break;
      }
      case "disconnect":
        await receiver?.stop();
        receiver = null;
        break;
      case "append": {
        const sentNs = process.hrtime.bigint().toString();
        const entry: Omit<Message, "id" | "at"> & { at?: number } = {
          role: args.role ?? "user",
          kind: args.kind ?? "text",
          text: args.text,
          at: args.at ?? Date.now(),
          tool: args.tool,
        };
        if (args.parentId !== undefined) entry.parentId = args.parentId;
        const message = store.appendMessage(threadId, entry);
        value = { message, sentNs };
        break;
      }
      case "branch":
        value = store.branchMessage(threadId, args.id!, args.text!);
        break;
      case "select":
        store.setActiveLeaf(threadId, args.id!);
        break;
      case "deleteTask":
        // A bot keeps one task, so the shared chat goes only once another is there.
        store.createTask(bot.id, "Other", false);
        value = { deleted: store.deleteTask(bot.id, threadId) !== null };
        break;
      case "patch": {
        const sentNs = process.hrtime.bigint().toString();
        const patch: Partial<Message> = {};
        if (args.text !== undefined) patch.text = args.text;
        if (args.tool !== undefined) patch.tool = args.tool;
        const message = store.patchMessage(threadId, args.id!, patch);
        value = { message: message ?? null, sentNs };
        break;
      }
      case "emitDeltas": {
        const turnId = args.turnId ?? "turn-1";
        const defaultItem = args.itemId ?? "item-1";
        const sentNs: string[] = [];
        for (const item of args.deltas ?? []) {
          sentNs.push(process.hrtime.bigint().toString());
          feed.publishDelta({
            threadId,
            turnId,
            itemId: item.itemId ?? defaultItem,
            text: item.text,
            streamKind: item.streamKind,
          });
          // Yield to the event loop between deltas so each frame crosses loopback individually.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        value = { sentNs };
        break;
      }
      case "clearPreview":
        feed.clearPreview({
          threadId,
          turnId: args.turnId,
          itemId: args.itemId,
          reason: args.reason ?? "completed",
        });
        break;
      case "localPackets":
        value = sync.localPackets(threadId, args.afterSeq ?? 0);
        break;
      case "ingest":
        value = await sync.ingestLivePackets({
          botSyncId: args.botSyncId ?? BOT_SYNC_ID,
          threadId,
          writerId: args.writerId!,
          packets: args.packets!,
        });
        break;
      case "setRunning":
        if (args.running) runningThreads.add(threadId);
        else runningThreads.delete(threadId);
        break;
      case "settle":
        value = await sync.settle(threadId);
        break;
      case "settleCue": {
        const done = sync.settle(threadId);
        value = piles.includes(threadId) && sync.piled(threadId);
        await done;
        break;
      }
      case "flush":
        value = await sync.flush(threadId);
        break;
      case "pull":
        await sync.pull(threadId);
        break;
      case "driveSync":
        value = await mirror.syncOnce();
        break;
      case "snapshot":
        value = snapshot(threadId);
        break;
      case "clearRecorded":
        deltas.length = 0;
        clears.length = 0;
        hellos.length = 0;
        rejections.length = 0;
        commitEvents.length = 0;
        previews.length = 0;
        break;
      case "close":
        release?.();
        await wire?.close();
        await relay?.close();
        await receiver?.stop();
        feed.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await sync.close();
        closeMessageDb();
        parentPort!.postMessage({ id, value: true });
        parentPort!.close();
        return;
      default:
        throw new Error(`Unknown peer node method: ${method}`);
    }
    parentPort!.postMessage({ id, value });
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
