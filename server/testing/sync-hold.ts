import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, vi } from "vitest";

import { FakeDrive } from "./fake-drive.ts";
import type { Message } from "../store.ts";
import type { SyncHead, SyncVersion } from "../thread-sync-v2.ts";
import { freshModules } from "./fresh-modules.ts";
import { removeTestData, testHome } from "./test-home.ts";

export let root: string;
let close = async () => {};
let releaseDownload = () => {};

beforeEach(() => {
  root = mkdtempSync(join(testHome(), "sync-hold-"));
  vi.stubEnv("OMB_DATA_DIR", join(root, "data"));
});

afterEach(async () => {
  releaseDownload();
  await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTestData(root);
});

export async function boot(google = false) {
  await close();
  freshModules();
  const { Store } = await import("../store.ts");
  const queue = await import("../steer-queue.ts");
  const { createThreadSyncV2Store } = await import("../thread-sync-v2-store.ts");
  const { createBotChatRoutes } = await import("../bot-chat-routes.ts");
  const { SendSequencer } = await import("../send-idempotency.ts");
  const { startedTurn } = await import("../send-receipt.ts");
  const { closeMessageDb, messageDatabase } = await import("../message-db.ts");
  const dataDir = join(root, "data");
  const folder = google ? join(dataDir, "google-drive") : join(root, "folder");
  mkdirSync(folder, { recursive: true });
  const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
  const fresh = store.bots.length === 0;
  const bot = store.bots[0] ?? store.createBot({}, { seedMessages: false });
  if (fresh) store.adoptSyncedTask(bot.id, { threadId: "thread", title: "Chat", createdAt: 1 }, [], null, true);
  let enabled = true;
  const sync = createThreadSyncV2Store({
    store, dataDir, deviceId: "local", folder: () => enabled ? folder : null, enabled: () => enabled,
    target: (threadId) => threadId === "thread" ? { botId: bot.id, botSyncId: "bot" } : null,
    bots: () => [{ botId: bot.id, botSyncId: "bot" }], running: () => Boolean(store.bot(bot.id)?.busy),
    project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  if (fresh) store.appendMessage("thread", { role: "user", kind: "text", text: "local" });
  const local = store.activeLeaf("thread")!;
  const contexts: Message[][] = [];
  const run = vi.fn((_bot: string, threadId: string, _prompt: string, _message: Message | null) => {
    store.patchBot(bot.id, { busy: true });
    contexts.push(store.activePath(threadId));
  });
  const drain = () => queue.drainSteeredMessages(store, run);
  queue.initializeSteerQueue(store, drain);
  const startTurn = vi.fn(async (_bot: string, text: string, options: { sendId?: string; replyTo?: Message }) => {
    const message = store.appendMessage("thread", { role: "user", kind: "text", text, sendId: options.sendId, replyToId: options.replyTo?.id });
    store.patchBot(bot.id, { busy: true });
    return startedTurn(message);
  });
  const pull = vi.fn(() => sync.pull("thread"));
  const steer = vi.fn(async () => false);
  const noop = () => {};
  const deps = {
    cfg: {}, threadSyncGate: { enabled: true }, registry: new Map([["fake", { adapter: { capabilities: { queueing: true }, steer, interruptTurn: async () => {} } }]]),
    store, startTurn, sendSequencer: new SendSequencer(), ensureChatLatency: noop, markChatLatency: noop,
    pullSyncedThread: pull, noteTalked: noop, broadcast: noop, resolveReplyTarget: () => undefined,
    turnStartClaims: new Map(), dispatchedAt: () => undefined, botHasActiveTurn: () => false, clearUnattended: noop, resumePaneWakes: noop,
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: drain,
    closeOpenApprovals: noop, routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop },
  } as unknown as Parameters<typeof createBotChatRoutes>[0];
  const routes = createBotChatRoutes(deps);
  const post = async (body: object, stop = false) => {
    let status = 0;
    let response: Record<string, any> = {};
    const res = { writeHead: (value: number) => { status = value; }, end: (value: string) => { response = JSON.parse(value); } } as unknown as ServerResponse;
    const req = Readable.from([JSON.stringify(body)]) as IncomingMessage;
    await (stop ? routes.interrupt : routes.send)(req, res, ["", bot.id] as RegExpMatchArray);
    return { status, body: response };
  };
  const own = messageDatabase().prepare("SELECT writer FROM sync_v2_identity WHERE id = 1").get()!.writer as string;
  const seq = Number(messageDatabase().prepare("SELECT seq FROM sync_v2_progress WHERE thread = 'thread' AND writer = ?").get(own)!.seq);
  const context = { [own]: seq };
  const versions: SyncVersion[] = [
    { seq: 1, seen: context, kind: "row", rowId: "peer-first", origin: "peer", baseStamp: null, value: { id: "peer-first", parentId: local, at: 2, role: "user", kind: "text", text: "peer first" } },
    { seq: 2, seen: { ...context, peer: 1 }, kind: "head", rowId: "", baseStamp: null, value: "peer-first" },
    { seq: 3, seen: { ...context, peer: 2 }, kind: "row", rowId: "peer-tip", origin: "peer", baseStamp: null, value: { id: "peer-tip", parentId: "peer-first", at: 3, role: "bot", kind: "text", text: "peer tip" } },
    { seq: 4, seen: { ...context, peer: 3 }, kind: "head", rowId: "", baseStamp: "2:peer", value: "peer-tip" },
  ];
  const packet = (cut: number, last: number): SyncHead => ({
    v: 2, threadId: "thread", writerId: "peer", generation: 1, sealedThrough: cut, firstSeq: cut + 1,
    lastSeq: last, seen: { ...context, peer: last }, versions: versions.slice(cut, last),
  });
  const headPath = "threads-v2/bot/thread/peer/head.json";
  const write = (path: string, bytes: string | Buffer) => {
    const target = join(folder, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  };
  const head = JSON.stringify(packet(2, 4));
  const deliverHead = () => write(headPath, head);
  const segmentPath = "threads-v2/bot/thread/peer/seg-1-2.json.gz";
  const segment = gzipSync(JSON.stringify(packet(0, 2)));
  const deliverSegment = () => write(segmentPath, segment);
  const send = (text = "new send", sendId = "sync-hold-send-0001", queueId?: string) => post({ text, sendId, queueId, threadId: "thread" });
  close = async () => {
    sync.stop();
    queue._resetSteerQueue();
    await sync.close();
    closeMessageDb();
    close = async () => {};
  };
  return { dataDir, folder, store, bot, queue, sync, pull, run, contexts, startTurn, steer, drain, post, send, local, own, headPath, head, segmentPath, segment, versions, deliverHead, deliverSegment, disable: () => { enabled = false; } };
}

export async function googlePC(early?: Awaited<ReturnType<typeof boot>>) {
  const h = early ?? await boot(true);
  const { createDriveClient } = await import("../drive-client.ts");
  const { createDriveMirror, drivePathHash, encodeDrivePath } = await import("../drive-mirror.ts");
  const { createGoogleSync } = await import("../google-sync.ts");
  const { GoogleAccount } = await import("../google-account.ts");
  const drive = new FakeDrive();
  const account = new GoogleAccount({ id: "test", secret: "test" }, null, {
    fetch: async () => Response.json({ access_token: "test-access", expires_in: 3600 }), log: () => {},
  });
  account.setSession({ sub: "account-a", email: "test@example.com", refreshToken: "test-refresh" });
  const owner = { issuer: "https://accounts.google.com", sub: "account-a" } as const;
  const statePath = join(h.dataDir, "google-drive-table.json");
  const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
  let failed = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return failed && url.pathname === "/drive/v3/changes" ? new Response(null, { status: 500 }) : drive.fetch(input, init);
  };
  await createDriveMirror({ owner, mirrorPath: h.folder, statePath, ownIds: ids, client: createDriveClient({ getAccessToken: async () => "test-access", fetch }) }).syncOnce();
  writeFileSync(join(h.dataDir, "google-binding.json"), JSON.stringify({
    version: 1, spaceId: "space", owner, emailHint: "test@example.com", transport: "google-drive", rootId: drive.root().id,
    mirrorPath: h.folder, transportStatePath: statePath, workspaceId: "workspace", heldBots: [], phase: "ready",
  }));
  const google = createGoogleSync({
    dataDir: h.dataDir, account, folder: () => h.folder, prepare: () => {}, unusedBots: () => [], activate: () => "workspace",
    ownIds: () => ids, fetch, pull: () => h.sync.pull("thread").then(() => {}), log: () => {},
  });
  const { syncHold } = await import("../sync-hold.ts");
  const wire = () => syncHold.initialize(h.drain, () => google.canWait(h.folder), (folder, threadId) => google.arriving(folder, threadId));
  const finish = close;
  close = async () => { releaseDownload(); google.stop(); await google.idle(); await finish(); };
  const upload = (path: string, bytes: string | Buffer) => drive.add(encodeDrivePath(path), { ph: drivePathHash(path) }, Buffer.from(bytes), [drive.root().id]);
  const listed = async (head = h.head) => {
    const gate = new Promise<void>((resolve) => { releaseDownload = resolve; });
    let downloading = false;
    drive.onDownload = async () => { downloading = true; await gate; };
    const file = upload(h.headPath, head);
    const pass = google.kick();
    await vi.waitFor(() => expect(downloading).toBe(true));
    return { pass, release: releaseDownload, file };
  };
  return { ...h, google, account, drive, upload, listed, wire, fail: () => { failed = true; } };
}

export const expectHeld = (receipt: Awaited<ReturnType<Awaited<ReturnType<typeof boot>>["send"]>>) => {
  expect(receipt.status).toBe(202);
  expect(receipt.body).toMatchObject({ queued: true, reason: "sync", threadId: "thread" });
};

export const conflicts = [1, 2, 3, 4].flatMap((seq) => [
  { position: "below", seq, cut: seq + 1, first: seq, last: seq },
  { position: "at", seq, cut: seq, first: 1, last: seq },
  { position: "above", seq, cut: seq - 1, first: seq, last: 4 },
  { position: "spanning", seq, cut: 2, first: 1, last: Math.max(seq, 3) },
]).filter(({ cut }) => cut < 4);
