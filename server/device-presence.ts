import { createHash, randomInt } from "node:crypto";

import type { DeviceListItem } from "./device-sync.ts";
import { PC_LOAD_MS, PC_LOAD_STALE_MS, pcLoadHealthSchema, pcLoadSchema, type PcLoad } from "./pc-load.ts";
import type { RemoteSetup } from "./remote-access.ts";

const CACHE_MS = 2_000;
const TIMEOUT_MS = 1_500;
const TAILNET_HOST = /^[a-z0-9-]+\.([a-z0-9-]+\.ts\.net)$/;

type LoadBarrier = { session: string; sampleSeq: number; sampledAt: number; minSeq: number; revision: number };
type Peer = { online?: boolean; timedOut?: boolean; at: number; pending?: Promise<boolean>; unavailableAt?: number; load?: LoadBarrier; verified?: boolean; live?: PcLoad };
// Only an explicit opt-out clears history.
export type LoadScope = string | LoadPeers | false | undefined;

function peerId(item: DeviceListItem) {
  return JSON.stringify([item.deviceId, item.machine, item.host, item.loadKey, !!item.checking]);
}

class LoadPeers extends Set<string> {
  readonly preserveStatus: boolean;

  constructor(peers: DeviceListItem[], preserveStatus: boolean) {
    super(peers.map(peerId));
    this.preserveStatus = preserveStatus;
  }
}

function includesPeer(scope: LoadScope, item: DeviceListItem) {
  if (!scope || item.current || item.host === item.relayHost) return false;
  if (scope instanceof LoadPeers) return scope.has(peerId(item)) && (!scope.preserveStatus || !item.offline);
  const tailnet = TAILNET_HOST.exec(scope)?.[1];
  return !!tailnet && TAILNET_HOST.exec(item.host)?.[1] === tailnet;
}

// A shared host can only identify a single confirmed, keyed PC.
function unambiguous(item: DeviceListItem, items: DeviceListItem[]) {
  return !items.some((other) => {
    if (other === item) return false;
    if (other.deviceId === item.deviceId) return true;
    if (other.host !== item.host) return false;
    if (other.current || item.checking || item.offline || !item.loadKey) return true;
    return !other.checking && !other.offline && !!other.loadKey;
  });
}

// Each evicted cutoff raises two counters. Collisions can only make the check stricter.
function overflowFloors() {
  const slots = 4096;
  const floors = new Float64Array(2 * slots);
  return (key: string, minimum = 0) => {
    const hash = createHash("sha256").update(key).digest();
    const a = hash.readUInt16LE(0) % slots;
    const b = slots + hash.readUInt16LE(2) % slots;
    floors[a] = Math.max(floors[a], minimum);
    floors[b] = Math.max(floors[b], minimum);
    return Math.min(floors[a], floors[b]);
  };
}

export function retainedLoadKey(previous: DeviceListItem | undefined, publicKey: () => string | undefined, setup: RemoteSetup) {
  if (setup.state !== "checking" && !(setup.state === "error" && setup.backendState === "Running")) return undefined;
  if (!previous?.current || !previous.loadKey || previous.host === previous.relayHost || !TAILNET_HOST.test(previous.host)) return undefined;
  return previous.loadKey === publicKey() ? previous.loadKey : undefined;
}

// A stale local Serve route can block incoming requests while discovery still confirms our online PCs.
export function loadScope(host: string | undefined, setup: RemoteSetup, devices: DeviceListItem[]): LoadScope {
  if (host) {
    const peers = devices.filter((item) => includesPeer(host, item) && unambiguous(item, devices));
    return new LoadPeers(peers, false);
  }
  if (setup.state === "disabled") return false;
  if (setup.state !== "error" || setup.backendState !== "Running" || !setup.pcs?.length) return undefined;
  const own = devices.find((item) => item.current && item.loadKey && item.host !== item.relayHost);
  if (!own) return undefined;
  const online = new Set(setup.pcs.map((pc) => pc.host));
  const peers = devices.filter((item) => !item.offline && !item.checking && item.loadKey
    && online.has(item.host) && includesPeer(own.host, item) && unambiguous(item, devices));
  return new LoadPeers(peers, true);
}

export function createDevicePresence(request: typeof fetch = fetch, now = () => performance.now(), loadHeaders?: (item: DeviceListItem) => Record<string, string> | undefined) {
  const peers = new Map<string, Peer>();
  const lost = new Map<string, LoadBarrier | undefined>();
  let overflow: ReturnType<typeof overflowFloors> | undefined;
  let lastScan: number | undefined;
  let revision = randomInt(1, 2 ** 32);
  let active = 0;
  const queue: (() => Promise<void>)[] = [];
  const drain = () => {
    while (active < 4 && queue.length) {
      active += 1;
      void queue.shift()!().finally(() => { active -= 1; drain(); });
    }
  };
  const prepare = (items: DeviceListItem[], scope: LoadScope) => {
    const targets = items.filter((item) => includesPeer(scope, item) && unambiguous(item, items));
    const ids = new Set(targets.map(peerId));
    if (scope === false) {
      peers.clear();
      lost.clear();
      overflow = undefined;
    }
    for (const [id, peer] of peers) {
      if (ids.has(id)) continue;
      peers.delete(id);
      // Keep only a bounded sequence floor. Even an age of zero cannot revive the last sample.
      lost.set(id, peer.load && { ...peer.load, minSeq: Math.max(peer.load.minSeq, peer.load.sampleSeq + 1) });
    }
    for (const id of ids) {
      if (peers.has(id)) continue;
      const unavailableAt = lost.has(id) || overflow?.(id) ? lastScan : undefined;
      peers.set(id, { at: 0, load: lost.get(id), unavailableAt });
      lost.delete(id);
    }
    while (lost.size > 128) {
      const [id, load] = lost.entries().next().value!;
      overflow ??= overflowFloors();
      overflow(id, 1);
      if (load) overflow(id + load.session, load.minSeq);
      lost.delete(id);
    }
    lastScan = lost.size || overflow ? now() : undefined;
    return targets;
  };
  const cachedPeer = (item: DeviceListItem) => peers.get(peerId(item));
  const health = (item: DeviceListItem, deadline?: AbortSignal) => {
    const id = peerId(item);
    const state = peers.get(id)!;
    const needsLoad = deadline && item.loadKey && state.verified;
    if (!state.pending && !deadline?.aborted && (needsLoad || state.online === undefined || now() - state.at >= CACHE_MS)) {
      const check = async () => {
        if (deadline?.aborted || cachedPeer(item) !== state) return false;
        const signal = deadline ?? AbortSignal.timeout(TIMEOUT_MS);
        const startedAt = now();
        try {
          const due = state.verified && (!state.live || !state.load || startedAt - state.load.sampledAt >= PC_LOAD_MS);
          const headers = due && item.loadKey ? loadHeaders?.(item) : undefined;
          if (due && deadline && item.loadKey && !headers) {
            state.verified = false;
            return false;
          }
          const response = await request(`https://${item.host}/api/health`, { signal, redirect: "error", headers });
          const body = await response.json() as { app?: unknown; load?: unknown } | null;
          if (cachedPeer(item) !== state) return false;
          state.online = response.ok && body?.app === "openmausbot";
          state.timedOut = false;
          const metadata = state.online && !item.checking ? pcLoadHealthSchema.safeParse(body).data : undefined;
          state.verified = metadata !== undefined;
          if (metadata) {
            const before = state.load;
            const sameSession = before?.session === metadata.session;
            if (sameSession && metadata.sampleSeq < before.sampleSeq) {
              state.verified = false;
              return false;
            }
            let minSeq = sameSession ? before.minSeq : overflow?.(id + metadata.session) ?? 0;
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
          state.timedOut = signal.aborted;
          if (!state.timedOut || item.offline) state.online = false;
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
  const rows = (items: DeviceListItem[], scope: LoadScope, localChecking: boolean): DeviceListItem[] => {
    return items.map((item) => {
      if (item.current) return { ...item, offline: false, checking: false };
      if (!scope && localChecking && TAILNET_HOST.test(item.host)) return { ...item, offline: false, checking: true };
      if ((scope instanceof LoadPeers && scope.preserveStatus) || !includesPeer(scope, item)) return item;
      const state = cachedPeer(item);
      if (!state) return item;
      // The record can come back while a probe is still waiting.
      if (state.timedOut) return { ...item, checking: !item.offline && !state.online, unreachable: true };
      // Live Wink health wins over a Drive record that has not caught up yet.
      return { ...item, checking: state.online === undefined, offline: state.online === false, unreachable: state.timedOut };
    });
  };
  /** Starts the health checks once this PC's tailnet is known, so the first read can already answer. */
  const probe = (items: DeviceListItem[], scope: LoadScope) => {
    for (const item of prepare(items, scope)) health(item);
  };
  const read = (items: DeviceListItem[], scope: LoadScope, localChecking = false) => {
    probe(items, scope);
    return rows(items, scope, localChecking);
  };
  const barrier = (item: DeviceListItem, scope: LoadScope, sample?: PcLoad) => {
    if (!includesPeer(scope, item) || item.checking) return undefined;
    const peer = cachedPeer(item);
    if (!peer?.online || !peer.verified || !peer.load) return undefined;
    const lag = sample?.seq === undefined ? 0 : Math.max(0, peer.load.sampleSeq - sample.seq);
    const ttlMs = PC_LOAD_STALE_MS - (now() - peer.load.sampledAt) - lag * PC_LOAD_MS;
    return ttlMs > 0 ? { ...peer.load, ttlMs } : undefined;
  };
  const allowsLoad = (item: DeviceListItem, scope: LoadScope, sample: PcLoad) => {
    const live = barrier(item, scope, sample);
    return !!live && sample.session === live.session && sample.seq !== undefined && sample.seq >= live.minSeq;
  };
  const liveLoad = (item: DeviceListItem, scope: LoadScope) => {
    const live = barrier(item, scope);
    const sample = cachedPeer(item)?.live;
    return live && sample ? { sample, ageMs: PC_LOAD_STALE_MS - live.ttlMs } : undefined;
  };
  const refreshLoads = async (items: DeviceListItem[], scope: LoadScope, localChecking = false) => {
    const missing = prepare(items, scope).filter((item) => {
      const live = liveLoad(item, scope);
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
    return rows(items, scope, localChecking);
  };
  const answered = (item: DeviceListItem) => {
    const peer = cachedPeer(item);
    return !!peer?.online && !peer.timedOut && now() - peer.at <= CACHE_MS + TIMEOUT_MS;
  };
  const settled = (item: DeviceListItem) => cachedPeer(item)?.pending;
  return Object.assign(read, { probe, barrier, allowsLoad, liveLoad, refreshLoads, answered, settled });
}
