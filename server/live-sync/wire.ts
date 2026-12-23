// Connects live chat sync to the running app: serves this PC's feed to the
// owner's other PCs, keeps one receiver per other PC that publishes a sync
// writer, forwards their typed answers to this PC's windows as volatile peer
// previews, and lets Drive sync catch up anything a feed reports this PC lacks.
// A PC with no other PC never opens a connection or starts a timer here.
import type { IncomingMessage, ServerResponse } from "node:http";

import { isVoiceLine } from "../../shared/live-call.ts";
import type { Message } from "../store.ts";
import { stillListed, type DeviceListItem } from "../device-sync.ts";
import type { LiveIngestResult, LivePacketBatch, LiveThreadProgress, LocalCommitNotice } from "../thread-sync-v2-store.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { awakeSince } from "../pc-wake.ts";
import type { Store } from "../store.ts";
import { createCardClaims, type CardClaims } from "./card-claims.ts";
import { createLiveSyncAuth, createLiveSyncPeerClient, LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_FEED_PATH, refuseLiveSync } from "./auth.ts";
import { createLiveSyncFeed, type LiveSyncFeed, type LiveSyncFeedOptions, type LocalPacketRange } from "./feed.ts";
import { livePeers } from "./peers.ts";
import { createPeerPreviewSnapshot } from "./preview-snapshot.ts";
import type { LiveSyncDeltaFrame, LiveSyncPreviewClearFrame, LiveSyncProgressFrame } from "./protocol.ts";
import { createLiveSyncReceiver, type LiveSyncReceiver, type LiveSyncReceiverOptions } from "./receiver.ts";
import { createRuntimeText } from "./runtime-text.ts";

/** The chat sync store as live sync uses it. */
export interface LiveSyncStore {
  readonly writerId: string;
  localPackets(threadId: string, afterSeq?: number, limit?: number): LocalPacketRange | null;
  progress(): LiveThreadProgress[];
  ingestLivePackets(input: LivePacketBatch): Promise<LiveIngestResult>;
}

/** What this PC's windows get: the other PC's answer so far, or the end of it. Never saved. */
export type PeerPreviewBroadcast =
  | { kind: "peer.preview"; threadId: string; delta: Omit<LiveSyncDeltaFrame, "v" | "kind"> & { at?: number } }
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
  preview(frame: PeerPreviewBroadcast): void;
  /** The existing Drive pull for one chat. */
  pull(threadId: string): void;
  /** Where to reach a PC, best first; a later one is tried when the one before stops answering. */
  peerUrls?(device: DeviceListItem, self: DeviceListItem | undefined): string[];
  receiverOptions?: Partial<Pick<LiveSyncReceiverOptions, "allowInsecureHttp" | "retryMinMs" | "retryMaxMs" | "staleMs" | "clock">>;
  feedOptions?: Partial<Pick<LiveSyncFeedOptions, "heartbeatMs" | "clock">>;
}

export interface LiveSyncWire {
  cardClaims?: CardClaims;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  runtime(event: LiveSyncRuntimeEvent): void;
  localCommit(commit: LocalCommitNotice): void;
  imported(threadId: string, message: Message): void;
  /** Sign-in, workspace, chat sync or device list changed. */
  recheck(): void;
  /** A device record arrived; records come in bursts, so this rechecks once after them. */
  devicesChanged(): void;
  /** Other PCs this PC receives from, with each feed's state. */
  peers(): Array<{ deviceId: string; state: string }>;
  /** Whether the PC behind a chat sync writer has been off live sync for a minute that this PC spent awake and signed in. */
  away(writerId: string): boolean;
  /** Other PCs' answers so far, whole, for a window that opens mid-answer. Never saved. */
  previews(): PeerPreviewBroadcast[];
  close(): Promise<void>;
}

const TAILNET_HOST = /^[a-z0-9-]+\.([a-z0-9-]+\.ts\.net)$/;
// A newly added PC's first try can land before its record does; reread the list at most this often for it.
const UNKNOWN_PEER_REREAD_MS = 5_000;
// A short network drop, a start or a wake is over by then; a PC still not back has left.
const AWAY_MS = 60_000;

/** Exactly the two live sync routes, query aside. */
export function isLiveSyncPath(target: string | undefined): boolean {
  if (!target) return false;
  const query = target.indexOf("?");
  const path = query < 0 ? target : target.slice(0, query);
  return path === LIVE_SYNC_CHALLENGE_PATH || path === LIVE_SYNC_FEED_PATH;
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

interface PeerEntry {
  key: string;
  receiver: LiveSyncReceiver;
  writerId: string;
  publicKey: string;
}

export function createLiveSyncWire(host: LiveSyncWireHost): LiveSyncWire {
  let feed: LiveSyncFeed | null = null;
  // The owner, workspace, PC and writer the feed and receivers serve; any change starts both over.
  let context: string | null = null;
  let closed = false;
  // Other PCs' keys as last read, so per-frame checks never touch the disk.
  let peerKeys = new Map<string, string>();
  let keysReadAt = 0;
  const peers = new Map<string, PeerEntry>();
  const pulledTo = new Map<string, number>();
  const lostAt = new Map<string, number>();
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
    const auth = createLiveSyncAuth({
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
        localPackets: (threadId, afterSeq, limit) => host.sync()?.localPackets(threadId, afterSeq, limit) ?? null,
        progress: () => host.sync()?.progress() ?? [],
      },
      isThreadEligible: host.isThreadEligible,
      cardPeerClosed: cardClaims?.disconnected,
      ...host.feedOptions,
    });
    return feed;
  }

  function onProgress(frame: LiveSyncProgressFrame): void {
    const sync = host.sync();
    if (!sync || frame.threads.length === 0) return;
    const own = new Map(sync.progress().map((thread) => [thread.threadId, thread.seen]));
    for (const thread of frame.threads) {
      const theirs = thread.seen[frame.writerId] ?? 0;
      const mine = own.get(thread.threadId)?.[frame.writerId] ?? 0;
      const key = `${frame.source}\0${thread.threadId}`;
      if (theirs <= mine || theirs <= (pulledTo.get(key) ?? 0)) continue;
      pulledTo.set(key, theirs);
      host.pull(thread.threadId);
    }
  }

  function startPeer(device: DeviceListItem, urls: string[], writerId: string, publicKey: string, key: string): PeerEntry | null {
    const deviceId = host.deviceId();
    const started = context;
    let receiver: LiveSyncReceiver;
    let linked = false;
    try {
      receiver = createLiveSyncReceiver({
        url: urls[0]!,
        fallbackUrls: urls.slice(1),
        peerClient: createLiveSyncPeerClient({
          dataDir: host.dataDir,
          deviceId,
          hostDeviceId: device.deviceId,
          ownerSub: host.ownerSub,
          workspaceId: host.workspaceId,
          hostPublicKey: () => peers.get(device.deviceId)?.publicKey ?? null,
        }),
        hostWriterId: () => peers.get(device.deviceId)?.writerId ?? null,
        sink: { ingestLivePackets: (input) => {
          const sync = host.sync();
          if (!sync) return Promise.reject(new Error("chat sync is off"));
          return sync.ingestLivePackets(input);
        } },
        isEligible: () => started !== null && contextKey() === started,
        onDelta: ({ v: _v, kind: _kind, ...delta }) => showPreview({ kind: "peer.preview", threadId: delta.threadId, delta }),
        onPreviewClear: ({ v: _v, kind: _kind, ...clear }) => showPreview({ kind: "peer.preview", threadId: clear.threadId, clear }),
        onProgress,
        onCard: cardClaims?.receive,
        onStateChange: state => {
          if (linked && state !== "connected") lostAt.set(writerId, performance.now());
          linked = state === "connected";
          if (!linked) cardClaims?.disconnected(device.deviceId, false);
        },
        ...host.receiverOptions,
      });
    } catch {
      return null;
    }
    const entry = { key, receiver, writerId, publicKey };
    peers.set(device.deviceId, entry);
    receiver.start();
    return entry;
  }

  function stopPeer(deviceId: string): void {
    const entry = peers.get(deviceId);
    if (!entry) return;
    peers.delete(deviceId);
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
      if (existing?.key === key) {
        // A refused proof may have used a key the other PC has since replaced; a device refresh earns one fresh try.
        if (existing.receiver.state() === "rejected") existing.receiver.start();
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
  }

  return {
    cardClaims,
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
      if (Date.now() - keysReadAt > UNKNOWN_PEER_REREAD_MS) recheck();
      try {
        if (!(await active.handle(req, res))) refuseLiveSync(res);
      } catch {
        refuseLiveSync(res);
      }
    },
    runtime: createRuntimeText(() => feed),
    localCommit(commit) {
      feed?.publishCommit(commit);
    },
    imported(threadId, message) {
      if (message.role !== "bot" || message.kind !== "text" || message.quick?.state === "answer" || isVoiceLine(message)) return;
      for (const peer of peers.values()) peer.receiver.importedText(threadId, message.id);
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
    previews: () => previewSnapshot.frames(),
    async close() {
      closed = true;
      host.relay?.(false, null);
      context = null;
      if (recheckSoon) clearImmediate(recheckSoon);
      feed?.close();
      feed = null;
      await Promise.all([...peers.values()].map((entry) => entry.receiver.stop()));
      peers.clear();
    },
  };
}
