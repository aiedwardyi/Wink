import { useEffect, useRef, useSyncExternalStore } from "react";
import { accountReady } from "@/lib/accounts";
import { usageIdentity } from "../../shared/usage-identity";
import type { UsageBoard } from "@/lib/usage-board";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { localUsageObservation, onUsageAged } from "@/state/usage-instances";
import { optionTypes, shortcutCode } from "@/lib/shortcuts";

const MANUAL_DRIVERS = ["claudeAgent", "codex", "grokAgent", "antigravityAgent", "museAgent"];

const AUTO_REFRESH_MS = 5 * 60_000;
const OPEN_REFRESH_MS = 30_000;
// A failed or empty attempt waits at least this long, or until the server's retryAt.
const AUTO_RETRY_MS = 60_000;
// Above the server's serialized Claude account reads (15 s each).
const REFRESH_TIMEOUT_MS = 120_000;
// Subscription engines with a documented usage surface answer a refresh POST.
// Muse limits arrive only inside a model reply, so Muse never refreshes by itself.
const REFRESH_DRIVERS = new Set(["claudeAgent", "codex", "grokAgent"]);
const canRefresh = (instance: InstanceInfo) => REFRESH_DRIVERS.has(instance.driverKind)
  && instance.canRefreshUsage !== false;
const refreshReady = (instance: InstanceInfo) => instance.snapshot.authenticated !== false
  && (!instance.accountState || accountReady(instance));
// The open quick view also refreshes what the Refresh button does: Muse, and Gemini once the board shows it.
const refreshable = (instance: InstanceInfo, board?: UsageBoard | null) => canRefresh(instance) || Boolean(board && instance.canRefreshUsage !== false
  && (instance.driverKind === "museAgent" || (instance.driverKind === "antigravityAgent"
    && board.engines.some((engine) => engine.accounts.some((account) => account.id === instance.instanceId)))));
const eligible = (instance: InstanceInfo, board?: UsageBoard | null) => refreshable(instance, board) && refreshReady(instance)
  && (instance.snapshot.state === "available" || Boolean(instance.rateLimits));

const refreshKey = ({ instanceId, snapshot }: InstanceInfo) => JSON.stringify([instanceId, usageIdentity(snapshot)]);
const pending = new Map<string, Promise<any>>();
const manual = new Map<string, Promise<any>>();
const retryAfter = new Map<string, { identity: ReturnType<typeof usageIdentity>; at: number }>();
let manualKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const announce = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useManualRefresh() {
  const { state, dispatch } = useStore(["instances"]);
  const latest = useRef({ instances: state.instances, dispatch, active: true });
  latest.current = { instances: state.instances, dispatch, active: true };
  useEffect(() => {
    latest.current.active = true;
    return () => { latest.current.active = false; };
  }, []);
  const keys = useSyncExternalStore(subscribe, () => manualKeys, () => manualKeys);
  const pending = keys.size ? new Set(state.instances.filter(each => keys.has(refreshKey(each))).map(each => each.instanceId)) : keys;
  return { pending, refresh: (board: UsageBoard, only?: ReadonlySet<string>) => refreshUsage(() => latest.current, board, only) };
}

function joinRefresh(instance: InstanceInfo, start: (signal: AbortSignal) => Promise<any>): Promise<any> {
  const key = refreshKey(instance);
  const running = pending.get(key);
  if (running) return running;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Refresh timed out");
      reject(error);
      controller.abort(error);
    }, REFRESH_TIMEOUT_MS);
  });
  const work = start(controller.signal);
  const call = Promise.race([work, deadline]);
  // Keep the slot until the request settles, even if a caller times out first.
  const settle = () => {
    clearTimeout(timer);
    pending.delete(key);
    announce();
  };
  void work.then(settle, settle);
  pending.set(key, call);
  return call;
}

function joinManualRefresh(instance: InstanceInfo, start: () => Promise<any>): Promise<any> {
  const key = refreshKey(instance);
  const running = manual.get(key);
  if (running) return running;
  const changed = () => { manualKeys = new Set(manual.keys()); announce(); };
  const call = start().finally(() => { manual.delete(key); changed(); });
  manual.set(key, call);
  changed();
  return call;
}

type UsageSource = { instances: InstanceInfo[]; active: boolean; dispatch: ReturnType<typeof useStore>["dispatch"] };

async function refreshUsage(current: () => UsageSource, board: UsageBoard,
  only?: ReadonlySet<string>): Promise<{ failed: boolean; museAuthFailed: boolean }> {
  const { instances, dispatch } = current();
  let museAuthFailed = false;
  const results = await Promise.allSettled(instances.filter((each) => each.canRefreshUsage !== false && refreshReady(each)
    && (!only || only.has(each.instanceId))
    && MANUAL_DRIVERS.includes(each.driverKind)
    // Usage shows an unread Gemini account's state too; only one agy has read quota for refreshes.
    // One waiting on verification is read again, so it clears once Google lets it through.
    && (each.driverKind !== "antigravityAgent" || board.engines.some((engine) => engine.accounts.some((account) => account.id === each.instanceId
      && (account.windows.length > 0 || account.signIn === "verify")))))
    .map(async (each) => {
      const { instanceId } = each;
      const result = await joinManualRefresh(each, async () => {
        const sameLogin = () => current().instances.some(instance => instance.instanceId === instanceId &&
          usageIdentity(instance.snapshot) === usageIdentity(each.snapshot));
        let outcome = await joinRefresh(each, (signal) => api(`/api/usage/refresh/${instanceId}?fresh=1`, { method: "POST", signal }));
        if (each.driverKind === "museAgent" && outcome.status === "no_observation" && !outcome.error) {
          if (!current().active || !sameLogin()) return { status: "no_observation" };
          outcome = await joinRefresh(each, (signal) => api(`/api/usage/check/${instanceId}`, { method: "POST", signal }));
        }
        if (!sameLogin()) return { status: "no_observation" };
        if (outcome.report) dispatch({ type: "rateLimits", instanceId, report: outcome.report, identity: usageIdentity(each.snapshot) });
        return outcome;
      });
      if (each.driverKind === "museAgent" && result.status === "auth_error") museAuthFailed = true;
      if (result.error) throw new Error("refresh");
      return result.status !== "no_observation" && result.status !== "retained";
    }));
  // One account that fails keeps its last reading; the page fails only when an account failed and none refreshed.
  return { failed: museAuthFailed || (results.some((each) => each.status === "rejected") && !results.some((each) => each.status === "fulfilled" && each.value)), museAuthFailed };
}

/** Alt+R runs `refresh` while its view is mounted; null (busy or shut) ignores it. */
export function useRefreshKey(refresh: (() => void) | null) {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || event.code !== shortcutCode("usageRefresh") || optionTypes(event) || !latest.current) return;
      event.preventDefault();
      latest.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
}

const refreshAt = (instance: InstanceInfo, maxAge: number) => {
  const observed = instance.rateLimits ? localUsageObservation(instance.rateLimits) : -Infinity;
  const retry = retryAfter.get(instance.instanceId);
  return Math.max(observed + maxAge, retry && retry.identity === usageIdentity(instance.snapshot) ? retry.at : 0);
};

export function useAutoRefresh(board?: UsageBoard | null, surface?: "desk" | "quick") {
  const { state, dispatch } = useStore(["instances"]);
  const latest = useRef({ instances: state.instances, dispatch });
  latest.current = { instances: state.instances, dispatch };
  useEffect(() => {
    if (!surface) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const live = (instance: InstanceInfo) => instance.driverKind !== "museAgent";
    const maxAge = (instance: InstanceInfo) => live(instance) ? OPEN_REFRESH_MS : AUTO_REFRESH_MS;
    const candidates = () => latest.current.instances.filter((instance) => (surface === "quick" || live(instance))
      && eligible(instance, board) && !(pending.size && pending.has(refreshKey(instance))) && !(manual.size && manual.has(refreshKey(instance))));
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      const next = candidates().filter(live).reduce((at, instance) => Math.min(at, refreshAt(instance, OPEN_REFRESH_MS)), Infinity);
      if (Number.isFinite(next)) timer = setTimeout(run, Math.max(0, Math.ceil(next - performance.now())));
    };
    const run = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      const now = performance.now();
      for (const instance of candidates().filter((each) => refreshAt(each, maxAge(each)) <= now)) {
        const { instanceId, snapshot } = instance;
        const identity = usageIdentity(snapshot);
        const current = () => latest.current.instances.some((each) => each.instanceId === instanceId && usageIdentity(each.snapshot) === identity);
        const defer = (at: number) => retryAfter.set(instanceId, { identity, at });
        const cooldown = (retryInMs = 0) => defer(performance.now() + Math.max(retryInMs, AUTO_RETRY_MS));
        joinRefresh(instance, (signal) => api(`/api/usage/refresh/${instanceId}`, { method: "POST", signal }).then((result) => {
          if (!current()) return result;
          const received = performance.now();
          const age = maxAge(instance);
          const due = result.report ? localUsageObservation(result.report, result.status === "retained" ? Infinity : 0) + age : 0;
          if (result.error || result.status === "no_observation" || due <= received) cooldown(result.retryInMs);
          else defer(due);
          if (result.report) latest.current.dispatch({ type: "rateLimits", instanceId, report: result.report, identity });
          return result;
        }, (error) => { if (current()) cooldown(); throw error; })).catch(() => { if (current()) cooldown(); });
      }
      schedule();
    };
    const stop = subscribe(schedule);
    const stopAged = onUsageAged(schedule);
    run();
    document.addEventListener("visibilitychange", run);
    return () => {
      stop();
      stopAged();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [state.instances, board, surface]);
}
