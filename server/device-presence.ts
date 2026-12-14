import { randomInt } from "node:crypto";

import type { DeviceListItem } from "./device-sync.ts";
import { PC_LOAD_MS, PC_LOAD_STALE_MS, pcLoadHealthSchema, pcLoadSchema, type PcLoad } from "./pc-load.ts";
import type { RemoteSetup } from "./remote-access.ts";

const CACHE_MS = 2_000;
const TIMEOUT_MS = 1_500;
const TAILNET_HOST = /^[a-z0-9-]+\.([a-z0-9-]+\.ts\.net)$/;

type LoadBarrier = { session: string; sampleSeq: number; sampledAt: number; minSeq: number; revision: number };
type Peer = { online?: boolean; timedOut?: boolean; at: number; pending?: Promise<boolean>; unavailableAt?: number; load?: LoadBarrier; verified?: boolean; loadKey?: string; live?: PcLoad };
export type LoadScope = string | Set<string> | undefined;

function includesHost(scope: LoadScope, host: string) {
  if (scope instanceof Set) return scope.has(host);
  const tailnet = TAILNET_HOST.exec(scope ?? "")?.[1];
  return !!tailnet && TAILNET_HOST.exec(host)?.[1] === tailnet;
}

export function retainedLoadKey(previous: DeviceListItem | undefined, publicKey: () => string | undefined) {
  if (!previous?.loadKey || previous.host === previous.relayHost || !TAILNET_HOST.test(previous.host)) return undefined;
  return previous.loadKey === publicKey() ? previous.loadKey : undefined;
}

// A stale local Serve route can block incoming requests while discovery still confirms our online PCs.
export function loadScope(host: string | undefined, setup: RemoteSetup, devices: DeviceListItem[]): LoadScope {
  if (host || setup.state !== "error" || setup.backendState !== "Running" || !setup.pcs?.length) return host;
  const own = devices.find((item) => item.current && item.loadKey && item.host !== item.relayHost);
  if (!own) return undefined;
  const online = new Set(setup.pcs.map((pc) => pc.host));
  return new Set(devices.filter((item) => !item.current && !item.offline && !item.checking && item.loadKey
    && item.host !== item.relayHost && online.has(item.host) && includesHost(own.host, item.host)).map((item) => item.host));
}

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
        if (deadline?.aborted || peers.get(item.host) !== state) return false;
        const signal = deadline ?? AbortSignal.timeout(TIMEOUT_MS);
        const startedAt = now();
        try {
          const due = state.verified && (!state.live || !state.load || startedAt - state.load.sampledAt >= PC_LOAD_MS);
          const headers = due ? loadHeaders?.(item) : undefined;
          if (due && deadline && item.loadKey && !headers) {
            state.verified = false;
            return false;
          }
          const response = await request(`https://${item.host}/api/health`, { signal, redirect: "error", headers });
          const body = await response.json() as { app?: unknown; load?: unknown } | null;
          state.online = response.ok && body?.app === "openmausbot";
          state.timedOut = false;
          const metadata = state.online ? pcLoadHealthSchema.safeParse(body).data : undefined;
          state.verified = metadata !== undefined;
          if (metadata) {
            const before = state.load;
            const sameSession = before?.session === metadata.session;
            if (sameSession && metadata.sampleSeq < before.sampleSeq) {
              state.verified = false;
              return false;
            }
            let minSeq = sameSession ? before.minSeq : 0;
            if (state.unavailableAt !== undefined) {
              // Compare elapsed time on the two PCs. Allow only the newest sample if it followed the last failure.
              const sampledAfterFailure = metadata.sampleAgeMs <= startedAt - state.unavailableAt;
              minSeq = Math.max(minSeq, metadata.sampleSeq + (sampledAfterFailure ? 0 : 1));
            }
            const unchanged = sameSession && state.unavailableAt === undefined;
            let sampledAt = startedAt - metadata.sampleAgeMs;
            if (sameSession && before.sampleSeq === metadata.sampleSeq) sampledAt = Math.min(sampledAt, before.sampledAt);
            state.unavailableAt = undefined;
            const previous = state.live;
            const sample = headers ? pcLoadSchema.safeParse(body?.load).data : unchanged ? previous : undefined;
            state.live = sample?.session === metadata.session && sample.seq === metadata.sampleSeq && sample.seq >= minSeq ? sample : undefined;
            const stable = unchanged && Boolean(previous) === Boolean(state.live);
            state.load = { session: metadata.session, sampleSeq: metadata.sampleSeq, sampledAt, minSeq, revision: stable ? before.revision : ++revision };
          }
          return !due;
        } catch {
          // A slow answer from a PC whose record is fresh is no answer yet, not offline.
          state.timedOut = signal.aborted && !item.offline;
          if (!state.timedOut) state.online = false;
          state.verified = false;
          return false;
        } finally {
          state.at = now();
          if (!state.verified) {
            state.unavailableAt = state.at;
            state.live = undefined;
          }
        }
      };
      state.pending = new Promise<boolean>((resolve) => {
        queue.push(async () => {
          try { resolve(await check()); }
          finally { state.pending = undefined; }
        });
      });
      drain();
    }
    return state;
  };
  const read = (items: DeviceListItem[], scope: LoadScope, localChecking = false, check: (item: DeviceListItem) => Peer | undefined = health): DeviceListItem[] => {
    const hosts = new Set(items.map((item) => item.host));
    for (const [host, peer] of peers) {
      if (!hosts.has(host)) peers.delete(host);
      else if (!includesHost(scope, host)) peers.set(host, { at: 0, loadKey: peer.loadKey, unavailableAt: now() });
    }
    return items.map((item) => {
      if (item.current) return { ...item, offline: false, checking: false };
      if (!scope && localChecking && TAILNET_HOST.test(item.host)) return { ...item, offline: false, checking: true };
      if (!includesHost(scope, item.host)) return item;
      const state = check(item);
      if (scope instanceof Set) return item;
      // Live Wink health wins over a Drive record that has not caught up yet.
      return { ...item, checking: state?.online === undefined, offline: state?.online === false, unreachable: state?.timedOut };
    });
  };
  /** Starts the health checks once this PC's tailnet is known, so the first read can already answer. */
  const probe = (items: DeviceListItem[], localHost: string | undefined) => {
    for (const item of items) if (!item.current && includesHost(localHost, item.host)) health(item);
  };
  const barrier = (host: string, scope: LoadScope, sample?: PcLoad) => {
    if (!includesHost(scope, host)) return undefined;
    const peer = peers.get(host);
    if (!peer?.online || !peer.verified || !peer.load) return undefined;
    const lag = sample?.seq === undefined ? 0 : Math.max(0, peer.load.sampleSeq - sample.seq);
    const ttlMs = PC_LOAD_STALE_MS - (now() - peer.load.sampledAt) - lag * PC_LOAD_MS;
    return ttlMs > 0 ? { ...peer.load, ttlMs } : undefined;
  };
  const allowsLoad = (host: string, scope: LoadScope, sample: PcLoad) => {
    const live = barrier(host, scope, sample);
    return !!live && sample.session === live.session && sample.seq !== undefined && sample.seq >= live.minSeq;
  };
  const liveLoad = (host: string, scope: LoadScope) => {
    const live = barrier(host, scope);
    const sample = peers.get(host)?.live;
    return live && sample ? { sample, ageMs: PC_LOAD_STALE_MS - live.ttlMs } : undefined;
  };
  const refreshLoads = async (items: DeviceListItem[], scope: LoadScope, localChecking = false) => {
    const missing = items.filter((item) => {
      if (item.current || !includesHost(scope, item.host)) return false;
      const live = cachedPeer(item) && liveLoad(item.host, scope);
      if (!live || live.ageMs >= PC_LOAD_MS) return true;
      health(item);
      return false;
    });
    if (missing.length) {
      const deadline = AbortSignal.timeout(TIMEOUT_MS);
      const expired = new Promise<void>((resolve) => deadline.addEventListener("abort", () => resolve(), { once: true }));
      const checks = missing.map(async (item) => {
        const state = health(item, deadline);
        const plain = await state.pending;
        // An in-flight plain probe may have started before the next sample was due.
        if (plain && state.verified && item.loadKey && cachedPeer(item) === state) {
          await health(item, deadline).pending;
        }
      });
      await Promise.race([Promise.all(checks), expired]);
    }
    return read(items, scope, localChecking, cachedPeer);
  };
  return Object.assign(read, { probe, barrier, allowsLoad, liveLoad, refreshLoads });
}
