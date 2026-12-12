import { randomInt } from "node:crypto";

import type { DeviceListItem } from "./device-sync.ts";
import { PC_LOAD_MS, PC_LOAD_STALE_MS, pcLoadHealthSchema, pcLoadSchema, type PcLoad } from "./pc-load.ts";

const CACHE_MS = 2_000;
const TIMEOUT_MS = 1_500;
const TAILNET_HOST = /^[a-z0-9-]+\.([a-z0-9-]+\.ts\.net)$/;

type LoadBarrier = { session: string; sampleSeq: number; sampleAgeMs: number; minSeq: number; revision: number };
type LiveLoad = { sample: PcLoad; sampledAt: number };
type Peer = { online?: boolean; timedOut?: boolean; at: number; pending?: Promise<void>; unavailableAt?: number; load?: LoadBarrier; verified?: boolean; loadKey?: string; live?: LiveLoad };

export function createDevicePresence(request: typeof fetch = fetch, now = () => performance.now(), loadHeaders?: (item: DeviceListItem) => Record<string, string> | undefined) {
  const peers = new Map<string, Peer>();
  let revision = randomInt(1, 2 ** 32);
  let active = 0;
  const queue: (() => Promise<void>)[] = [];
  const drain = () => {
    while (active < 4 && queue.length) {
      active += 1;
      void queue.shift()!().finally(() => { active -= 1; drain(); });
    }
  };
  const cachedPeer = (item: DeviceListItem) => {
    const peer = peers.get(item.host);
    return peer?.loadKey === item.loadKey ? peer : undefined;
  };
  const health = (item: DeviceListItem, deadline?: AbortSignal) => {
    let peer = peers.get(item.host);
    if (!peer || peer.loadKey !== item.loadKey) {
      peer = { at: 0, loadKey: item.loadKey, unavailableAt: peer?.unavailableAt };
      peers.set(item.host, peer);
    }
    const state = peer;
    const needsLoad = deadline && item.loadKey && state.verified;
    if (!state.pending && !deadline?.aborted && (needsLoad || state.online === undefined || now() - state.at >= CACHE_MS)) {
      const check = async () => {
        if (deadline?.aborted || peers.get(item.host) !== state) return;
        const signal = deadline ?? AbortSignal.timeout(TIMEOUT_MS);
        const startedAt = now();
        try {
          const headers = state.verified && (!state.live || startedAt - state.live.sampledAt >= PC_LOAD_MS) ? loadHeaders?.(item) : undefined;
          const response = await request(`https://${item.host}/api/health`, { signal, redirect: "error", headers });
          const body = await response.json() as { app?: unknown; load?: unknown } | null;
          state.online = response.ok && body?.app === "openmausbot";
          state.timedOut = false;
          const metadata = state.online ? pcLoadHealthSchema.safeParse(body).data : undefined;
          state.verified = metadata !== undefined;
          if (metadata) {
            const before = state.load;
            const sameSession = before?.session === metadata.session;
            let minSeq = sameSession ? before.minSeq : 0;
            if (state.unavailableAt !== undefined) {
              // Compare elapsed time on the two PCs. Allow only the newest sample if it followed the last failure.
              const sampledAfterFailure = metadata.sampleAgeMs <= startedAt - state.unavailableAt;
              minSeq = Math.max(minSeq, metadata.sampleSeq + (sampledAfterFailure ? 0 : 1));
            }
            const unchanged = sameSession && state.unavailableAt === undefined;
            state.load = { ...metadata, minSeq, revision: unchanged ? before.revision : ++revision };
            state.unavailableAt = undefined;
            if (!unchanged) state.live = undefined;
            const sample = headers ? pcLoadSchema.safeParse(body?.load).data : undefined;
            if (sample?.session === metadata.session && sample.seq === metadata.sampleSeq && sample.seq >= minSeq) {
              state.live = { sample, sampledAt: startedAt - metadata.sampleAgeMs };
            }
          }
        } catch {
          // A slow answer from a PC whose record is fresh is no answer yet, not offline.
          state.timedOut = signal.aborted && !item.offline;
          if (!state.timedOut) state.online = false;
          state.verified = false;
        } finally {
          state.at = now();
          if (!state.verified) {
            state.unavailableAt = state.at;
            state.live = undefined;
          }
        }
      };
      state.pending = new Promise<void>((resolve) => {
        queue.push(() => check().finally(() => {
          state.pending = undefined;
          resolve();
        }));
      });
      drain();
    }
    return state;
  };
  const read = (items: DeviceListItem[], localHost: string | undefined, localChecking = false, check: (item: DeviceListItem) => Peer | undefined = health): DeviceListItem[] => {
    const tailnet = TAILNET_HOST.exec(localHost ?? "")?.[1];
    const hosts = new Set(items.map((item) => item.host));
    for (const host of peers.keys()) if (!hosts.has(host)) peers.delete(host);
    return items.map((item) => {
      if (item.current) return { ...item, offline: false, checking: false };
      if (!tailnet && localChecking && TAILNET_HOST.test(item.host)) return { ...item, offline: false, checking: true };
      if (!tailnet || TAILNET_HOST.exec(item.host)?.[1] !== tailnet) return item;
      const state = check(item);
      // Live Wink health wins over a Drive record that has not caught up yet.
      return { ...item, checking: state?.online === undefined, offline: state?.online === false, unreachable: state?.timedOut };
    });
  };
  /** Starts the health checks once this PC's tailnet is known, so the first read can already answer. */
  const probe = (items: DeviceListItem[], localHost: string | undefined) => {
    const tailnet = TAILNET_HOST.exec(localHost ?? "")?.[1];
    for (const item of items) if (tailnet && !item.current && TAILNET_HOST.exec(item.host)?.[1] === tailnet) health(item);
  };
  const barrier = (host: string, localHost: string | undefined) => {
    const tailnet = TAILNET_HOST.exec(localHost ?? "")?.[1];
    if (!tailnet || TAILNET_HOST.exec(host)?.[1] !== tailnet) return undefined;
    const peer = peers.get(host);
    if (!peer?.online || !peer.verified || !peer.load) return undefined;
    const ttlMs = PC_LOAD_STALE_MS - (peer.load.sampleAgeMs + now() - peer.at);
    return ttlMs > 0 ? { ...peer.load, ttlMs } : undefined;
  };
  const allowsLoad = (host: string, localHost: string | undefined, sample: PcLoad) => {
    const live = barrier(host, localHost);
    return live && sample.session === live.session && sample.seq !== undefined && sample.seq >= live.minSeq
      && live.sampleSeq - sample.seq < Math.ceil(PC_LOAD_STALE_MS / PC_LOAD_MS);
  };
  const liveLoad = (host: string, localHost: string | undefined) => {
    const live = barrier(host, localHost) && peers.get(host)?.live;
    if (!live) return undefined;
    const ageMs = now() - live.sampledAt;
    return ageMs < PC_LOAD_STALE_MS ? { sample: live.sample, ageMs } : undefined;
  };
  const refreshLoads = async (items: DeviceListItem[], localHost: string | undefined, localChecking = false) => {
    const tailnet = TAILNET_HOST.exec(localHost ?? "")?.[1];
    const missing = items.filter((item) => {
      if (!tailnet || item.current || TAILNET_HOST.exec(item.host)?.[1] !== tailnet) return false;
      if (!cachedPeer(item) || !liveLoad(item.host, localHost)) return true;
      health(item);
      return false;
    });
    if (missing.length) {
      const deadline = AbortSignal.timeout(TIMEOUT_MS);
      const expired = new Promise<void>((resolve) => deadline.addEventListener("abort", () => resolve(), { once: true }));
      const checks = missing.map(async (item) => {
        const state = health(item, deadline);
        const verified = state.verified;
        await state.pending;
        // A cold peer needs a plain health check before it can receive a signed load request.
        if (!verified && state.verified && item.loadKey && cachedPeer(item) === state) {
          await health(item, deadline).pending;
        }
      });
      await Promise.race([Promise.all(checks), expired]);
    }
    return read(items, localHost, localChecking, cachedPeer);
  };
  return Object.assign(read, { probe, barrier, allowsLoad, liveLoad, refreshLoads });
}
