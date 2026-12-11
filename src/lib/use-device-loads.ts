import { useEffect, useRef, useState } from "react";

import { api } from "@/state/store";

/** CPU busy share and memory in use, sampled on that PC. */
export interface PcLoad {
  cpu: number;
  memUsed: number;
  memTotal: number;
}

const EMPTY: ReadonlyMap<string, PcLoad> = new Map();

type DevicePresence = { deviceId: string; offline: boolean; checking?: boolean };

function updateLoads(current: ReadonlyMap<string, PcLoad>, loads: Record<string, PcLoad>, online: ReadonlySet<string>) {
  const next = new Map<string, PcLoad>();
  let changed = false;
  for (const [id, load] of Object.entries(loads)) {
    if (!online.has(id)) continue;
    const before = current.get(id);
    const same = before && before.cpu === load.cpu && before.memUsed === load.memUsed && before.memTotal === load.memTotal;
    next.set(id, same ? before : load);
    changed ||= !same;
  }
  return changed || next.size !== current.size ? next : current;
}

export function useDeviceLoads(watching: boolean, devices: readonly DevicePresence[]) {
  const [loads, setLoads] = useState(EMPTY);
  const online = useRef<ReadonlySet<string>>(new Set());
  const refreshOnConnect = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!watching) return;
    const previous = online.current;
    const next = new Set(devices.filter((device) => !device.offline && !device.checking).map((device) => device.deviceId));
    online.current = next;

    const lost = [...previous].filter((id) => !next.has(id));
    if (lost.length) {
      setLoads((current) => {
        const remaining = new Map(current);
        for (const id of lost) remaining.delete(id);
        return remaining.size === current.size ? current : remaining;
      });
    }
    // A pending snapshot may have sampled a returning PC before it went offline.
    if ([...next].some((id) => !previous.has(id))) refreshOnConnect.current?.();
  }, [watching, devices]);

  useEffect(() => {
    if (!watching) return;
    let pending: AbortController | undefined;
    let interval: number | undefined;
    const refresh = (clearOnOverlap = false) => {
      if (pending) {
        pending.abort();
        pending = undefined;
        if (clearOnOverlap) setLoads(EMPTY);
      }
      if (!online.current.size) return;
      const request = new AbortController();
      pending = request;
      void api("/api/devices/load", { signal: request.signal })
        .then((body: { loads?: Record<string, PcLoad> }) => {
          if (request.signal.aborted) return;
          const eligible = online.current;
          setLoads((current) => updateLoads(current, body.loads ?? {}, eligible));
        })
        .catch(() => {
          if (!request.signal.aborted) setLoads(EMPTY);
        })
        .finally(() => {
          if (pending === request) pending = undefined;
        });
    };
    const pause = () => {
      window.clearInterval(interval);
      pending?.abort();
      pending = undefined;
      setLoads(EMPTY);
    };
    const visibility = () => {
      pause();
      if (document.visibilityState !== "visible") return;
      refresh();
      interval = window.setInterval(() => refresh(true), 30_000);
    };
    refreshOnConnect.current = () => {
      if (document.visibilityState === "visible") refresh();
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      refreshOnConnect.current = null;
      document.removeEventListener("visibilitychange", visibility);
      pause();
    };
  }, [watching]);
  return loads;
}
