import { useEffect, useState } from "react";

import { api } from "@/state/store";

/** CPU busy share and memory in use, sampled on that PC. */
export interface PcLoad {
  cpu: number;
  memUsed: number;
  memTotal: number;
}

const EMPTY: ReadonlyMap<string, PcLoad> = new Map();

function updateLoads(current: ReadonlyMap<string, PcLoad>, loads: Record<string, PcLoad>) {
  const next = new Map<string, PcLoad>();
  let changed = false;
  for (const [id, load] of Object.entries(loads)) {
    const before = current.get(id);
    const same = before && before.cpu === load.cpu && before.memUsed === load.memUsed && before.memTotal === load.memTotal;
    next.set(id, same ? before : load);
    changed ||= !same;
  }
  return changed || next.size !== current.size ? next : current;
}

export function useDeviceLoads(watching: boolean) {
  const [loads, setLoads] = useState(EMPTY);
  useEffect(() => {
    if (!watching) return;
    let pending: AbortController | undefined;
    let interval: number | undefined;
    const refresh = () => {
      if (pending) {
        pending.abort();
        setLoads(EMPTY);
      }
      const request = new AbortController();
      pending = request;
      void api("/api/devices/load", { signal: request.signal })
        .then((body: { loads?: Record<string, PcLoad> }) => {
          if (!request.signal.aborted) setLoads((current) => updateLoads(current, body.loads ?? {}));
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
      interval = window.setInterval(refresh, 30_000);
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      pause();
    };
  }, [watching]);
  return loads;
}
