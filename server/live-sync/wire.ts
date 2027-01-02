// Connects live chat sync to the running app: serves this PC's feed to the
// owner's other PCs, keeps one receiver per other PC that publishes a sync
// writer, forwards their typed answers to this PC's windows as volatile peer
// previews, asks another PC for its packets this PC lacks, and lets Drive sync
// catch up anything a feed reports this PC lacks.
// A PC with no other PC never opens a connection or starts a timer here.
import type { IncomingMessage, ServerResponse } from "node:http";

import { isVoiceLine } from "../../shared/live-call.ts";
import type { Message } from "../store.ts";
import { stillListed, type DeviceListItem } from "../device-sync.ts";
import type { LiveIngestResult, LivePacketBatch, LivePacketGap, LiveThreadProgress, LocalCommitNotice } from "../thread-sync-v2-store.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { awakeSince } from "../pc-wake.ts";
import type { Store } from "../store.ts";
import { createCardClaims, type CardClaims } from "./card-claims.ts";
import { createLiveSyncAuth, createLiveSyncPeerClient, LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_FEED_PATH, LIVE_SYNC_LINK_PATH, refuseLiveSync, type LiveSyncAuth } from "./auth.ts";
import { createLiveSyncFeed, type LiveSyncFeed, type LiveSyncFeedOptions, type LocalPacketRange } from "./feed.ts";
import type { PeerAsk } from "../linked-files.ts";
import { answerLink, askLink, askText } from "./links.ts";
import { livePeers } from "./peers.ts";
import { createPeerPreviewSnapshot } from "./preview-snapshot.ts";
import { LIVE_SYNC_PROTOCOL_VERSION, type LiveSyncDeltaFrame, type LiveSyncPreviewClearFrame, type LiveSyncProgressFrame } from "./protocol.ts";
import { createLiveSyncReceiver, type LiveSyncReceiver, type LiveSyncReceiverOptions } from "./receiver.ts";
import { createRuntimeText } from "./runtime-text.ts";

/** The chat sync store as live sync uses it. */
export interface LiveSyncStore {
  readonly writerId: string;
  localPackets(threadId: string, afterSeq?: number, limit?: number, maxBytes?: number): LocalPacketRange | null;
  missingPackets(scope: Omit<LivePacketBatch, "packets">, after: number, through: number, skip?: number): LivePacketGap | null;
  progress(): LiveThreadProgress[];
  ingestLivePackets(input: LivePacketBatch): Promise<LiveIngestResult>;
  /** A turn runs here, so rows from other PCs wait. */
  running?(threadId: string): boolean;
}

/** What this PC's windows get: the other PC's answer so far, or the end of it. Never saved. */
export type PeerPreviewBroadcast =
  | { kind: "peer.preview"; threadId: string; delta: Omit<LiveSyncDeltaFrame, "v" | "kind"> & { at?: number; ended?: true; row?: string; passed?: true } }
  /** Typed to its end but still on screen; `row` is its saved row, which takes its place where it shows; `passed`: nothing of it is saved yet. */
  | { kind: "peer.preview"; threadId: string; ended: { source: string; threadId: string; turnId?: string; itemId?: string; row?: string; passed?: true } }
  | { kind: "peer.preview"; threadId: string; clear: Omit<LiveSyncPreviewClearFrame, "v" | "kind"> };

/** The runtime events live sync reads, as the app's runtime handler sees them. */
export type LiveSyncRuntimeEvent =
  | { type: "content.delta"; threadId: string; turnId?: string; itemId?: string; streamKind?: string; delta: string }
  | { type: "item.completed"; threadId: string; turnId?: string; itemId?: string; itemType: string }
  | { type: "turn.completed"; threadId: string; turnId?: string; ok: boolean }
  | { type: string; threadId: string; turnId?: string };

export interface LiveSyncWireHost {
  store?: Store;
  dataDir: string;
  deviceId(): string;
  ownerSub(): string | null;
  workspaceId(): string | null;
  /** This PC's synced device list, current PC included. */
  devices(): DeviceListItem[];
  relay?(listed: boolean, owner: string | null): void;
  /** The running chat sync store, or null while chat sync is off. */
  sync(): LiveSyncStore | null;
  isThreadEligible(threadId: string): boolean;
  onDecision?: LiveSyncReceiverOptions["onDecision"];
  preview(frame: PeerPreviewBroadcast): void;
  /** The existing Drive pull for one chat. */
  pull(threadId: string): void;
  /** The chat on screen, asked for first when several lack lines. */
  openThread?(): string | null;
  /** More than one page of a chat is on its way from another PC. */
  catchingUp?(threadId: string): void;
  /** Serves a file or folder link of this PC to another PC of the owner. */
  serveLink?(req: IncomingMessage, res: ServerResponse, ask: PeerAsk, still: () => boolean, from: string): void;
  /** This PC reads from that one, again or for the first time. */
  connected?(deviceId: string): void;
  /** Its sign of life, every 15 s while this PC reads from it. */
  heard?(deviceId: string): void;
  /** After each recheck. */
  rechecked?(): void;
  /** Where to reach a PC, best first; a later one is tried when the one before stops answering. */
  peerUrls?(device: DeviceListItem, self: DeviceListItem | undefined): string[];
  receiverOptions?: Partial<Pick<LiveSyncReceiverOptions, "allowInsecureHttp" | "retryMinMs" | "retryMaxMs" | "staleMs" | "clock">>;
  feedOptions?: Partial<Pick<LiveSyncFeedOptions, "heartbeatMs" | "clock">>;
}

export interface LiveSyncWire {
  cardClaims?: CardClaims;
  decide(peer: string, threadId: string, cardId: string, behavior: "allow" | "deny"): ReturnType<LiveSyncFeed["sendDecision"]>;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Answers a linked file or folder from the PC that has it; false, with nothing sent, when that PC gave none. */
  askLink(deviceId: string, req: IncomingMessage, res: ServerResponse, ask: PeerAsk, redirect: (to: string) => boolean): Promise<boolean | null>;
  /** Asks a connected PC as this sign-in, also after it ended; see askText. */
  asker(deviceId: string): ((target: string) => Promise<string | false | null>) | null;
  runtime(event: LiveSyncRuntimeEvent): void;
  localCommit(commit: LocalCommitNotice): void;
  /** Call before the row goes to the windows, so they swap its typed line for it in one step. */
  imported(threadId: string, message: Message): void;
  /** No turn runs here and the rows that waited show. */
  landed(threadId: string, needed?: LiveThreadProgress): void;
  deleted(threadId: string): void;
  /** Sign-in, workspace, chat sync or device list changed. */
  recheck(): void;
  /** A device record arrived; records come in bursts, so this rechecks once after them. */
  devicesChanged(): void;
  /** Other PCs this PC receives from, with each feed's state. */
  peers(): Array<{ deviceId: string; state: string }>;
  /** Whether the PC behind a chat sync writer has been off live sync for a minute that this PC spent awake and signed in. */
  away(writerId: string): boolean;
  /** Whether this chat still lacks lines a connected PC has announced. */
  filling(threadId: string): boolean;
  /** Ends once every PC that can be asked for this chat's missing lines has answered. */
  waitForChat(threadId: string): Promise<void> | undefined;
  /** Other PCs' answers so far, whole, for a window that opens mid-answer. Never saved. */
  previews(): PeerPreviewBroadcast[];
  close(): Promise<void>;
}

const TAILNET_HOST = /^[a-z0-9-]+\.([a-z0-9-]+\.ts\.net)$/;
// A newly added PC's first try can land before its record does; reread the list at most this often for it.
const UNKNOWN_PEER_REREAD_MS = 5_000;
// A short network drop, a start or a wake is over by then; a PC still not back has left.
const AWAY_MS = 60_000;

/** Exactly the live sync routes, query aside. */
export function isLiveSyncPath(target: string | undefined): boolean {
  if (!target) return false;
  const query = target.indexOf("?");
  const path = query < 0 ? target : target.slice(0, query);
  return path === LIVE_SYNC_CHALLENGE_PATH || path === LIVE_SYNC_FEED_PATH || path === LIVE_SYNC_LINK_PATH;
}

/** Same tailnet goes direct, then the relay when the direct host stops answering; otherwise the relay when the PC has one. */
export function defaultPeerUrls(device: DeviceListItem, self: DeviceListItem | undefined): string[] {
  const relay = device.relayHost ?? device.syncRelayHost;
  if (!device.host && !relay) return [];
  if (relay && device.host === relay) return [`https://${relay}`];
  const net = TAILNET_HOST.exec(device.host)?.[1];
  const ownNet = self ? TAILNET_HOST.exec(self.host)?.[1] : undefined;
  if (relay && !(net && ownNet === net)) return [`https://${relay}`];
  return relay ? [`https://${device.host}`, `https://${relay}`] : [`https://${device.host}`];
}

/** Packets of one chat a connected PC has and this one lacks. */
interface Hole {
  botSyncId: string;
  start: number;
  /** Here, or not to be had on this connection, up to this one. */
  from: number;
  through: number;
  batch?: { finish?(): void };
}

interface PeerEntry {
  key: string;
  urls: string[];
  receiver: LiveSyncReceiver;
  writerId: string;
  publicKey: string;
  holes: Map<string, Hole>;
  asked: (LivePacketGap & { threadId: string }) | null;
}

export function createLiveSyncWire(host: LiveSyncWireHost): LiveSyncWire {
  let feed: LiveSyncFeed | null = null;
  let auth: LiveSyncAuth | null = null;
  // The owner, workspace, PC and writer the feed and receivers serve; any change starts both over.
  let context: string | null = null;
  let closed = false;
  // Other PCs' keys as last read, so per-frame checks never touch the disk.
  let peerKeys = new Map<string, string>();
  let keysReadAt = 0;
  const peers = new Map<string, PeerEntry>();
  const pulledTo = new Map<string, number>();
  const lostAt = new Map<string, number>();
  const chatWaits = new Set<{ threadId: string; done(): void }>();
  let contextSince = 0;
  let recheckFailed = false;
  let recheckSoon: ReturnType<typeof setImmediate> | null = null;

  const previewSnapshot = createPeerPreviewSnapshot();
  const showPreview = (frame: PeerPreviewBroadcast) => {
    host.preview(previewSnapshot.note(frame));
  };

  const ready = () => !closed && host.sync() !== null && host.ownerSub() !== null && host.workspaceId() !== null;
  const contextKey = () => ready() ? JSON.stringify([host.deviceId(), host.ownerSub(), host.workspaceId(), host.sync()!.writerId]) : null;
  const cardClaims = host.store && createCardClaims(host.store, host.deviceId,
    () => context && context === contextKey() ? [...peers].filter(([, peer]) => peer.receiver.state() === "connected").map(([id]) => id) : [],
    (id, frame) => feed?.sendCard(id, frame) ?? false,
    host.isThreadEligible,
  );

  // A new account or workspace replays nothing, shows no preview and pulls nothing from the old one.
  function followContext(): void {
    const next = contextKey();
    if (next === context) return;
    context = next;
    contextSince = performance.now();
    feed?.close();
    feed = null;
    auth = null;
    for (const deviceId of [...peers.keys()]) stopPeer(deviceId);
    pulledTo.clear();
  }

  function ownKey(): string | null {
    try {
      return seatKey(host.dataDir);
    } catch {
      return null;
    }
  }

  function readPeers() {
    const devices = host.devices();
    const live = livePeers(devices, { writerId: host.sync()?.writerId ?? null, key: ownKey() }, Date.now());
    peerKeys = new Map([...live].map(([deviceId, peer]) => [deviceId, peer.key]));
    keysReadAt = Date.now();
    const self = devices.find((device) => device.current);
    host.relay?.(devices.length > 1 && stillListed(devices, self) && !!host.sync() && !!host.workspaceId(), host.ownerSub());
    return { self, live };
  }

  function ensureFeed(): LiveSyncFeed | null {
    followContext();
    if (feed || !ready()) return feed;
    auth = createLiveSyncAuth({
      dataDir: host.dataDir,
      deviceId: host.deviceId(),
      ownerSub: host.ownerSub,
      workspaceId: host.workspaceId,
      peerPublicKey: (peerId) => peerKeys.get(peerId) ?? null,
    });
    feed = createLiveSyncFeed({
      auth,
      source: {
        get writerId() { return host.sync()?.writerId ?? ""; },
        localPackets: (threadId, afterSeq, limit, maxBytes) => host.sync()?.localPackets(threadId, afterSeq, limit, maxBytes) ?? null,
        progress: () => host.sync()?.progress() ?? [],
      },
      isThreadEligible: host.isThreadEligible,
      cardPeerClosed: cardClaims?.disconnected,
      missingPeer(deviceId, reads) {
        const peer = peers.get(deviceId);
        if (!peer) return;
        peer.asked = null;
        for (const hole of peer.holes.values()) {
          hole.from = hole.start;
          if (!reads) showPage(hole);
        }
        if (reads) askNext(deviceId, peer);
        else endChatWaits();
      },
      ...host.feedOptions,
    });
    return feed;
  }

  function showPage(hole: Hole): void {
    if (!hole.batch?.finish) return;
    hole.batch.finish();
    delete hole.batch.finish;
  }

  function finish(hole: Hole): void {
    showPage(hole);
    delete hole.batch;
    endChatWaits();
  }

  function disconnected(peer: PeerEntry): void {
    for (const hole of peer.holes.values()) finish(hole);
    peer.holes.clear();
    peer.asked = null;
  }

  function noteHole(peer: PeerEntry, { threadId, botSyncId }: { threadId: string; botSyncId: string }, through: number, replay = false): void {
    let hole = peer.holes.get(threadId);
    through = Math.max(hole?.through ?? 0, through);
    const after = hole?.from ?? 0;
    const gap = host.sync()?.missingPackets({ threadId, botSyncId, writerId: peer.writerId }, after, through);
    const from = gap ? gap.first - 1 : Math.max(after, through);
    if (hole) Object.assign(hole, { from, through });
    else if (gap) {
      hole = { botSyncId, start: from, from, through };
      peer.holes.set(threadId, hole);
    }
    if (!hole) return;
    if (!gap) return finish(hole);
    if (hole.batch) return;
    // Only a replay or a request that went out has a page on the way.
    hole.batch = replay ? { finish: host.store?.beginHistory(threadId) } : {};
    host.catchingUp?.(threadId);
  }

  const canReceive = (peer: PeerEntry) => peer.receiver.state() === "connected" && !peer.receiver.full();

  // One question at a time: the next one goes out once the lines of the last are saved, so new lines get in between.
  function askNext(deviceId: string, peer: PeerEntry): void {
    const sync = host.sync();
    if (!sync || peer.asked || !canReceive(peer)) return;
    const open = host.openThread?.();
    for (const [threadId, hole] of [...peer.holes].sort(([a], [b]) => Number(b === open) - Number(a === open))) {
      if (hole.from >= hole.through) continue;
      const gap = sync.missingPackets({ threadId, botSyncId: hole.botSyncId, writerId: peer.writerId }, hole.from, hole.through);
      hole.from = gap ? gap.first - 1 : hole.through;
      if (!gap) {
        finish(hole);
        continue;
      }
      if (!feed?.sendMissing(deviceId, { v: LIVE_SYNC_PROTOCOL_VERSION, kind: "missing.ask", source: host.deviceId(), threadId, ...gap })) {
        if (!feed?.canAsk(deviceId)) return;
        finish(hole);
        continue;
      }
      if (hole.batch) hole.batch.finish ??= host.store?.beginHistory(threadId);
      peer.asked = { threadId, ...gap };
      return;
    }
  }

  function answered(deviceId: string, peer: PeerEntry, { threadId, first }: { threadId: string; first: number }, through?: number): void {
    const { asked } = peer;
    if (!asked || asked.threadId !== threadId || asked.first !== first) return;
    const hole = peer.holes.get(threadId)!;
    hole.from = Math.max(hole.from, through ?? asked.last);
    if (hole.from >= hole.through) finish(hole);
    peer.asked = null;
    askNext(deviceId, peer);
  }

  function onProgress(frame: LiveSyncProgressFrame): void {
    const sync = host.sync();
    const peer = peers.get(frame.source);
    if (!sync || frame.threads.length === 0) return;
    const own = new Map(sync.progress().map((thread) => [thread.threadId, thread.seen]));
    for (const thread of frame.threads) {
      const theirs = thread.seen[frame.writerId] ?? 0;
      const mine = own.get(thread.threadId)?.[frame.writerId] ?? 0;
      const key = `${frame.source}\0${thread.threadId}`;
      if (theirs <= mine) continue;
      if (peer) noteHole(peer, thread, theirs);
      if (theirs <= (pulledTo.get(key) ?? 0)) continue;
      pulledTo.set(key, theirs);
      host.pull(thread.threadId);
    }
    if (peer) askNext(frame.source, peer);
  }

  const peerClient = (hostDeviceId: string) => createLiveSyncPeerClient({
    dataDir: host.dataDir,
    deviceId: host.deviceId(),
    hostDeviceId,
    ownerSub: host.ownerSub,
    workspaceId: host.workspaceId,
    hostPublicKey: () => peers.get(hostDeviceId)?.publicKey ?? null,
  });

  function startPeer(device: DeviceListItem, urls: string[], writerId: string, publicKey: string, key: string): PeerEntry | null {
    const started = context;
    let receiver: LiveSyncReceiver;
    let linked = false;
    let entry: PeerEntry | undefined;
    try {
      receiver = createLiveSyncReceiver({
        url: urls[0]!,
        fallbackUrls: urls.slice(1),
        peerClient: peerClient(device.deviceId),
        hostWriterId: () => peers.get(device.deviceId)?.writerId ?? null,
        sink: { ingestLivePackets: (input) => {
          const sync = host.sync();
          if (!sync) return Promise.reject(new Error("chat sync is off"));
          return sync.ingestLivePackets(input);
        } },
        isEligible: () => started !== null && contextKey() === started,
        onDelta: ({ v: _v, kind: _kind, ...delta }) => showPreview({ kind: "peer.preview", threadId: delta.threadId, delta }),
        onPreviewClear: ({ v: _v, kind: _kind, ...clear }) => showPreview({ kind: "peer.preview", threadId: clear.threadId, clear }),
        onPreviewEnd: (ended) => showPreview({ kind: "peer.preview", threadId: ended.threadId, ended }),
        busyHere: (threadId) => host.sync()?.running?.(threadId) ?? false,
        onHello: frame => {
          if (entry && frame.resumed) for (const thread of frame.progress ?? []) noteHole(entry, thread, thread.seen[frame.writerId] ?? 0, true);
        },
        onProgress,
        onCard: cardClaims?.receive,
        onDecision: host.onDecision,
        onMissing: (frame) => {
          if (frame.kind === "missing.ask") feed?.answerMissing(device.deviceId, frame);
          else if (entry) answered(device.deviceId, entry, frame);
        },
        onPackets: (frame, result, missed) => {
          if (!entry) return;
          if (result.staged || result.applied) for (const peer of peers.values()) peer.receiver.written();
          if (missed) {
            // A line that lands can end the typing in a window, though the answer still goes on.
            if (result.applied > 0) for (const shown of previewSnapshot.frames()) {
              if ("delta" in shown && shown.threadId === frame.threadId && shown.delta.source === frame.source) host.preview(shown);
            }
            if (entry.asked) answered(device.deviceId, entry, { threadId: frame.threadId, first: frame.firstSeq }, frame.lastSeq);
            else askNext(device.deviceId, entry);
          } else {
            const hole = entry.holes.get(frame.threadId);
            if (hole?.batch && frame.lastSeq >= hole.through) {
              noteHole(entry, frame, hole.through);
              // The replay can end with an older gap only the folder can fill.
              if (!feed?.canAsk(device.deviceId)) showPage(hole);
            }
            if (result.staged > 0 && !result.applied && !result.deferred) {
              noteHole(entry, frame, frame.firstSeq - 1);
              askNext(device.deviceId, entry);
            }
          }
        },
        onStateChange: state => {
          if (linked && state !== "connected") lostAt.set(writerId, performance.now());
          linked = state === "connected";
          if (linked) return host.connected?.(device.deviceId);
          cardClaims?.disconnected(device.deviceId, false);
          if (!entry) return;
          disconnected(entry);
        },
        onHeartbeat: () => host.heard?.(device.deviceId),
        onError: () => {
          if (entry?.receiver.full()) for (const hole of entry.holes.values()) showPage(hole);
          endChatWaits();
        },
        ...host.receiverOptions,
      });
    } catch {
      return null;
    }
    entry = { key, urls: [...urls], receiver, writerId, publicKey, holes: new Map(), asked: null };
    peers.set(device.deviceId, entry);
    receiver.start();
    return entry;
  }

  function stopPeer(deviceId: string): void {
    const entry = peers.get(deviceId);
    if (!entry) return;
    peers.delete(deviceId);
    disconnected(entry);
    void entry.receiver.stop();
  }

  function reconcilePeers({ self, live }: ReturnType<typeof readPeers>): void {
    if (!ready()) {
      for (const deviceId of [...peers.keys()]) stopPeer(deviceId);
      return;
    }
    const wanted = new Set<string>();
    for (const { device, key: publicKey, writerId } of live.values()) {
      const urls = (host.peerUrls ?? defaultPeerUrls)(device, self);
      if (urls.length === 0) continue;
      const key = JSON.stringify([urls, publicKey, writerId]);
      wanted.add(device.deviceId);
      const existing = peers.get(device.deviceId);
      if (existing && existing.publicKey === publicKey && existing.writerId === writerId) {
        if (existing.key !== key) {
          try {
            existing.receiver.start(urls);
            existing.key = key;
            existing.urls = [...urls];
          } catch {
            stopPeer(device.deviceId);
          }
        } else if (existing.receiver.state() === "rejected") existing.receiver.start();
        continue;
      }
      if (existing) stopPeer(device.deviceId);
      startPeer(device, urls, writerId, publicKey, key);
    }
    for (const deviceId of [...peers.keys()]) if (!wanted.has(deviceId)) stopPeer(deviceId);
  }

  function recheck(): void {
    if (closed) return;
    try {
      const listed = readPeers();
      ensureFeed()?.recheckEligibility();
      reconcilePeers(listed);
    } catch (error) {
      // Drive sync carries every change either way; the next pass tries again.
      host.relay?.(false, null);
      if (!recheckFailed) console.warn("live chat sync: recheck failed", error);
      recheckFailed = true;
    }
    host.rechecked?.();
  }

  const answerable = (threadId: string) => [...peers].some(([deviceId, peer]) => peer.holes.get(threadId)?.batch && canReceive(peer) && feed?.canAsk(deviceId));

  function endChatWaits(): void {
    for (const wait of chatWaits) {
      if (answerable(wait.threadId)) continue;
      chatWaits.delete(wait);
      wait.done();
    }
  }

  function waitForChat(threadId: string): Promise<void> | undefined {
    if (answerable(threadId)) return new Promise((done) => chatWaits.add({ threadId, done }));
  }

  return {
    cardClaims,
    decide(peer, threadId, cardId, behavior) {
      if (!feed || context !== contextKey() || peers.get(peer)?.receiver.state() !== "connected") return "offline";
      return feed.sendDecision(peer, { v: LIVE_SYNC_PROTOCOL_VERSION, kind: "card.decision", source: host.deviceId(), threadId, cardId, behavior });
    },
    async handle(req, res) {
      // Another PC sends no Origin; a page in a browser always does.
      if (req.headers.origin !== undefined) return refuseLiveSync(res);
      let active: LiveSyncFeed | null = null;
      try {
        active = ensureFeed();
      } catch {
        active = null;
      }
      if (!active) return refuseLiveSync(res);
      // A PC this one has not heard of yet may be newly added; its record can be here already, and this PC reads from it too.
      const link = new URL(req.url ?? "/", "https://live-sync.invalid").pathname === LIVE_SYNC_LINK_PATH;
      if (Date.now() - keysReadAt > UNKNOWN_PEER_REREAD_MS) recheck();
      try {
        if (auth && host.serveLink && link) await answerLink(auth, req, res, recheck, host.serveLink);
        else if (!(await active.handle(req, res))) refuseLiveSync(res);
      } catch {
        refuseLiveSync(res);
      }
    },
    async askLink(deviceId, req, res, ask, redirect) {
      const peer = ensureFeed() && peers.get(deviceId);
      return peer && peer.receiver.state() === "connected" ? askLink(peerClient(deviceId), peer.receiver.url(), req, res, ask, redirect) : false;
    },
    asker(deviceId) {
      const peer = ensureFeed() && peers.get(deviceId);
      if (!peer || peer.receiver.state() !== "connected") return null;
      const [ownerSub, workspaceId, url] = [host.ownerSub(), host.workspaceId(), peer.receiver.url()];
      const client = createLiveSyncPeerClient({ dataDir: host.dataDir, deviceId: host.deviceId(), hostDeviceId: deviceId, ownerSub: () => ownerSub, workspaceId: () => workspaceId, hostPublicKey: () => peer.publicKey });
      return (target) => askText(client, url, target);
    },
    runtime: createRuntimeText(() => feed),
    localCommit(commit) {
      for (const peer of peers.values()) peer.receiver.written();
      feed?.publishCommit(commit);
    },
    imported(threadId, message) {
      if (message.role !== "bot" || message.kind !== "text" || message.quick?.state === "answer" || isVoiceLine(message)) return;
      const line = previewSnapshot.carried(threadId, message);
      if (line) showPreview({ kind: "peer.preview", threadId, ended: { source: line.source, threadId, turnId: line.turnId, itemId: line.itemId, row: message.id } });
      for (const peer of peers.values()) peer.receiver.importedText(threadId, message.id);
    },
    landed(threadId, needed) {
      // A saved answer may still be waiting for the question from a third PC.
      if (needed) for (const [source, peer] of peers) {
        const through = needed.seen[peer.writerId];
        if (!through || peer.receiver.state() !== "connected") continue;
        noteHole(peer, needed, through);
        askNext(source, peer);
      }
      for (const [source, peer] of peers) {
        // The folder can fill a gap even if the return connection never opens.
        const hole = peer.holes.get(threadId);
        if (hole?.batch) {
          noteHole(peer, { threadId, botSyncId: hole.botSyncId }, hole.through);
          if (peer.asked?.threadId === threadId && hole.from >= peer.asked.last) {
            peer.asked = null;
            askNext(source, peer);
          }
        }
        const all = peer.receiver.landed(threadId);
        for (const { turnId, itemId, ended, row } of previewSnapshot.lines({ source, threadId })) {
          if (ended && (row || all)) showPreview({ kind: "peer.preview", threadId, clear: { source, threadId, turnId, itemId, reason: "completed" } });
        }
      }
    },
    deleted(threadId) {
      for (const peer of peers.values()) peer.receiver.deleted(threadId);
    },
    recheck,
    devicesChanged() {
      if (closed || recheckSoon) return;
      recheckSoon = setImmediate(() => {
        recheckSoon = null;
        recheck();
      });
    },
    peers: () => [...peers].map(([deviceId, entry]) => ({ deviceId, state: entry.receiver.state() })),
    away(writerId) {
      if ([...peers.values()].some((peer) => peer.writerId === writerId && peer.receiver.state() === "connected")) return false;
      return performance.now() - Math.max(contextSince, awakeSince(), lostAt.get(writerId) ?? 0) >= AWAY_MS;
    },
    filling: (threadId) => [...peers.values()].some(peer => !peer.receiver.full() && peer.holes.get(threadId)?.batch),
    waitForChat,
    previews: () => previewSnapshot.frames(),
    async close() {
      closed = true;
      host.relay?.(false, null);
      context = null;
      if (recheckSoon) clearImmediate(recheckSoon);
      feed?.close();
      feed = null;
      auth = null;
      await Promise.all([...peers.values()].map((entry) => entry.receiver.stop()));
      for (const peer of peers.values()) disconnected(peer);
      peers.clear();
    },
  };
}
