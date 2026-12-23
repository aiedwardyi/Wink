import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export const HEADS_UP_GAP_MS = 60 * 60 * 1000;

const FIRST_CHECKS_MS = 20_000;
const RESTART = "omb-heads-up-restart";

interface Choice {
  updates: string[];
  winkWork?: boolean;
  storage?: "big" | "full";
}

// A quiet launch leaves the choice open for updates until a card appears or is closed.
let choice: Choice | null = null;
let reminderAt = 0;
let reminded = false;
let quietUntil = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function publish(until: number) {
  quietUntil = until;
  clearTimeout(timer);
  if (until) timer = setTimeout(() => publish(0), until - Date.now());
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const quiet = () => Date.now() < quietUntil;

/** A corner card was closed, by the user or by itself. */
export function startHeadsUpGap() {
  choice = { updates: [] };
  reminderAt = Date.now() + HEADS_UP_GAP_MS;
  publish(reminderAt);
}

/** A tap that opens a card ends the quiet hour. */
export function endHeadsUpGap(updates?: string[]) {
  choice = updates ? { updates, winkWork: choice?.winkWork } : null;
  if (!updates) {
    reminderAt = 0;
    reminded = false;
  }
  publish(0);
}

export function followWinkUpdate() {
  choice = { updates: choice?.updates ?? [], winkWork: true };
  publish(0);
}

export function includeInUpdateList(key: string) {
  if (!choice?.updates.length || choice.updates.includes(key)) return;
  choice = { ...choice, updates: [...choice.updates, key] };
  publish(0);
}

/** Shows these cards now, also in the quiet hour after a restart: they continue what the person started. */
export function resumeHeadsUp(keys: string[]) {
  choice = { ...choice, updates: [...new Set([...(choice?.updates ?? []), ...keys])] };
  reminderAt ||= Date.now() + HEADS_UP_GAP_MS;
  publish(quietUntil);
}

export function useHeadsUpChoice() {
  return useSyncExternalStore(subscribe, () => choice, () => null);
}

export function useFirstChecks(enabled: boolean, settled: boolean, offer: Choice) {
  const selected = useHeadsUpChoice();
  const [expired, setExpired] = useState(false);
  const started = useRef(false);
  const [restarting, setRestarting] = useState(true);
  useEffect(() => {
    if (!enabled || selected) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, FIRST_CHECKS_MS - performance.now()));
    return () => clearTimeout(timer);
  }, [enabled, selected]);
  useEffect(() => {
    if (!enabled || started.current || choice) return;
    started.current = true;
    const desktop = window.ogb;
    let target: string | null = null;
    try {
      target = localStorage.getItem(RESTART);
      localStorage.removeItem(RESTART);
    } catch {}
    if (desktop?.statsSource === "update-restart") startHeadsUpGap();
    else if (target && desktop?.getAppVersion) {
      void desktop.getAppVersion().then((version) => {
        if (target === version && !choice) startHeadsUpGap();
      }, () => {}).finally(() => setRestarting(false));
      return;
    }
    setRestarting(false);
  }, [enabled]);
  useEffect(() => {
    if (!enabled || choice) return;
    const first = !reminderAt;
    if (first && !expired && (restarting || !settled)) return;
    if (first) reminderAt = Date.now() + HEADS_UP_GAP_MS;
    if (!offer.updates.length && !(first && offer.storage)) return;
    choice = offer;
    publish(0);
  }, [enabled, expired, restarting, settled, offer]);
  return selected;
}

// macOS can relaunch without the Windows --updated flag. Consume the target once.
export function rememberUpdateRestart(version: string) {
  try { localStorage.setItem(RESTART, version); } catch {}
}

export function remindFullDrive(checkedAt: number) {
  if (!reminderAt || reminded || checkedAt < reminderAt) return;
  reminded = true;
  choice = { updates: [], storage: "full" };
  publish(0);
}

/** True while cards that open by themselves wait. */
export function useHeadsUpGap(): boolean {
  return useSyncExternalStore(subscribe, quiet, quiet);
}
