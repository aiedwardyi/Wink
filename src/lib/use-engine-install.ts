import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { InstanceInfo } from "@/state/store";
import { isDriveFull } from "./error-text";

type Attempt = { until: number; failed?: boolean; driveFull?: boolean };

export const INSTALL_TIMEOUT_MS = 600000;
const SIGN_IN_MS = 600000;
// The install window goes on to sign in, which shows here only as the engine turning signed in.
const signIns = new Map<string, { until: number; installed?: boolean }>();
const signInListeners = new Set<() => void>();
let signInVersion = 0;
const signInChanged = () => {
  signInVersion += 1;
  for (const listener of signInListeners) listener();
};
const subscribeSignIns = (listener: () => void) => {
  signInListeners.add(listener);
  return () => { signInListeners.delete(listener); };
};

export function noteInstallSignIn(instanceId: string) {
  signIns.set(instanceId, { until: Date.now() + SIGN_IN_MS });
  signInChanged();
}

/** Engines whose install window is still signing in; the clock restarts once the engine is installed. */
export function useInstallSignIns(instances: readonly InstanceInfo[]): string[] {
  const version = useSyncExternalStore(subscribeSignIns, () => signInVersion, () => signInVersion);
  useEffect(() => {
    let touched = false;
    for (const row of instances) {
      const entry = signIns.get(row.instanceId);
      if (!entry) continue;
      if (row.snapshot.authenticated === true) signIns.delete(row.instanceId);
      else if (row.snapshot.state === "available" && !entry.installed) signIns.set(row.instanceId, { until: Date.now() + SIGN_IN_MS, installed: true });
      else continue;
      touched = true;
    }
    if (touched) signInChanged();
  }, [instances]);
  useEffect(() => {
    const next = Math.min(...[...signIns.values()].map((entry) => entry.until).filter((until) => until > Date.now()));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(signInChanged, next - Date.now());
    return () => clearTimeout(timer);
  }, [version]);
  const now = Date.now();
  return instances.filter((row) => (signIns.get(row.instanceId)?.until ?? 0) > now && row.snapshot.authenticated !== true).map((row) => row.instanceId);
}

export function useEngineInstall(
  instances: InstanceInfo[],
  refresh: () => void | Promise<void>,
  focus = true,
  ready = (row: InstanceInfo) => row.snapshot.state === "available",
) {
  const [attempts, setAttempts] = useState<Record<string, Attempt>>({});
  const latest = useRef({ instances, refresh, attempts, ready });
  latest.current = { instances, refresh, attempts, ready };
  const installing = Object.values(attempts).some((attempt) => !attempt.failed);

  useEffect(() => {
    if (!focus) return;
    const onFocus = () => { void Promise.resolve().then(() => latest.current.refresh()).catch(() => {}); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [focus]);

  // The Windows install window reports its finish itself; refresh now instead of leaving the row on its next probe.
  useEffect(() => {
    const subscribe = window.ogb?.onEngineInstallDone;
    if (!subscribe) return;
    return subscribe(() => { void Promise.resolve().then(() => latest.current.refresh()).catch(() => {}); });
  }, []);

  useEffect(() => {
    const installed = instances.filter((row) => ready(row) && attempts[row.instanceId]);
    if (!installed.length) return;
    setAttempts((current) => {
      const next = { ...current };
      for (const row of installed) delete next[row.instanceId];
      return next;
    });
  }, [instances, attempts, ready]);

  useEffect(() => {
    if (!installing) return;
    let checking = false;
    const timer = setInterval(() => {
      const pending = Object.entries(latest.current.attempts).some(([id, attempt]) => !attempt.failed && Date.now() < attempt.until
        && !latest.current.instances.some((row) => row.instanceId === id && latest.current.ready(row)));
      if (!pending || checking) return;
      checking = true;
      void Promise.resolve().then(() => latest.current.refresh()).catch(() => {}).finally(() => { checking = false; });
    }, 5000);
    return () => clearInterval(timer);
  }, [installing]);

  useEffect(() => {
    const active = Object.values(attempts).filter((attempt) => !attempt.failed);
    if (!active.length) return;
    const deadline = setTimeout(() => {
      setAttempts((current) => Object.fromEntries(Object.entries(current).map(([id, attempt]) =>
        [id, attempt.until <= Date.now() ? { ...attempt, failed: true } : attempt])));
    }, Math.max(0, Math.min(...active.map((attempt) => attempt.until)) - Date.now()));
    return () => clearTimeout(deadline);
  }, [attempts]);

  const begin = (id: string) => setAttempts((current) => ({ ...current, [id]: { until: Date.now() + INSTALL_TIMEOUT_MS } }));
  const fail = (id: string, cause?: unknown) => setAttempts((current) => ({ ...current, [id]: { until: 0, failed: true, driveFull: isDriveFull(cause) } }));
  return { attempts, begin, fail };
}
