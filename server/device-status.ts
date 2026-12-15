import { labelFromHost, RELAY_BASE_RE } from "../shared/relay-protocol.ts";
import { DEVICE_STALE_MS, pickerDevices, type DeviceListItem } from "./device-sync.ts";

const CACHE_MS = 15_000;
const CHECK_MS = 4_000;
type Status = { at: number; pending: boolean; online?: boolean };

export function createDevicePicker(request: typeof fetch = fetch, clock = () => performance.now()) {
  const status = new Map<string, Status>();
  const checking = new Map<string, number>();
  const starts: number[] = [];
  let active = 0;

  async function check(base: string, label: string, state: Status) {
    active++;
    try {
      const response = await request(`https://relay.${base}/v1/status/${label}`, {
        redirect: "error", credentials: "omit", signal: AbortSignal.timeout(CHECK_MS),
      });
      const body = response.ok ? await response.json() : null;
      state.online = body && typeof body === "object" && "online" in body && typeof body.online === "boolean" ? body.online : undefined;
    } catch {
      state.online = undefined;
    } finally {
      state.pending = false;
      active--;
    }
  }

  return (items: DeviceListItem[], relayBase: string | null, teamBase: string | null, now: number,
    localDesktop: boolean, direct?: (index: number) => boolean, poll = true) => {
    const base = relayBase ?? teamBase;
    const time = clock();
    while (starts.length && time - starts[0] >= 60_000) starts.shift();
    for (const [host, state] of status) {
      if (!state.pending && !items.some(item => item.relayHost === host) && time - state.at >= CACHE_MS) status.delete(host);
    }
    for (const id of checking.keys()) {
      if (!items.some(item => item.deviceId === id && item.checking)) checking.delete(id);
    }
    const links = new Map<string, string>();
    if (base && RELAY_BASE_RE.test(base)) {
      for (const { current, relayHost } of items) {
        const label = !current && relayHost && labelFromHost(relayHost, base);
        if (relayHost && label) links.set(relayHost, label);
      }
      const last = (host: string) => status.get(host)?.at ?? -Infinity;
      for (const host of [...links.keys()].sort((a, b) => last(a) - last(b))) {
        if (!poll || active >= 4 || starts.length >= 60) break;
        const previous = status.get(host);
        if (previous?.pending || time - last(host) < CACHE_MS) continue;
        const state = { at: time, pending: true, online: time - last(host) < CACHE_MS + CHECK_MS ? previous?.online : undefined };
        starts.push(time);
        status.set(host, state);
        void check(base, links.get(host)!, state);
      }
    }
    const rows = items.map((item, index) => {
      if (item.current) return item;
      const host = item.relayHost;
      const state = host && links.has(host) ? status.get(host) : undefined;
      if (!poll && host && state?.pending) return { ...item, host, checking: true, offline: false };
      // Only a successful direct probe can overrule the link, never a fresh file.
      if (host && state?.online !== undefined && time - state.at < CACHE_MS + CHECK_MS && !direct?.(index)) {
        return { ...item, host, checking: false, offline: !state.online };
      }
      if (item.checking) {
        const since = checking.get(item.deviceId) ?? time;
        checking.set(item.deviceId, since);
        if (time - since >= CHECK_MS) return { ...item, checking: false, offline: now - item.lastSeen > DEVICE_STALE_MS };
      }
      return item;
    });
    return pickerDevices(rows, relayBase, teamBase, now, localDesktop);
  };
}
