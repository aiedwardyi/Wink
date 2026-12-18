// AI app updates the desktop app offers in Wink's update popup, the sidebar and
// Settings > Usage. Found through the same per-AI route as the Connections
// Update button; Later hides a version (Wink's too) until Wink restarts.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { providerVersion, type ProviderUpdate } from "../../shared/provider-update";
import type { UpdaterState } from "@/lib/updater";
import { api, type InstanceInfo } from "@/state/store";

export type AiUpdatePhase = "available" | "updating" | "done" | "failed";

export interface AiUpdate {
  kind: string;
  instance: InstanceInfo;
  name: string;
  from: string;
  to: string;
  phase: AiUpdatePhase;
}

interface AiUpdates {
  updates: AiUpdate[];
  hidden: ReadonlySet<string>;
}

/** Wink's own updater checks on the same 10-minute timer (electron/updater.mjs). */
const AI_UPDATE_CHECK_MS = 10 * 60 * 1000;

let current: AiUpdates = { updates: [], hidden: new Set() };
const listeners = new Set<() => void>();
let reload: () => Promise<void> = async () => {};

function publish(next: Partial<AiUpdates>) {
  current = { ...current, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const updatePath = (instanceId: string) => `/api/instances/${encodeURIComponent(instanceId)}/update`;

export const aiUpdateKey = (update: Pick<AiUpdate, "kind" | "to">) => `${update.kind}:${update.to}`;
export const winkUpdateKey = (state: Pick<UpdaterState, "status" | "version">) => `wink:${state.status}:${state.version ?? ""}`;

export function useAiUpdates(): AiUpdates {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** Later: these versions stay out of the popup until Wink restarts. */
export function hideUpdates(keys: string[]) {
  publish({ hidden: new Set([...current.hidden, ...keys]) });
}

/** The sidebar Update button brings them back. */
export function showUpdates(keys: string[]) {
  publish({ hidden: new Set([...current.hidden].filter((key) => !keys.includes(key))) });
}

export function clearAiUpdate(kind: string) {
  publish({ updates: current.updates.filter((each) => each.kind !== kind) });
}

function put(update: AiUpdate) {
  const rest = current.updates.filter((each) => each.kind !== update.kind);
  publish({ updates: [...rest, update] });
}

function setPhase(kind: string, phase: AiUpdatePhase) {
  publish({ updates: current.updates.map((each) => (each.kind === kind ? { ...each, phase } : each)) });
}

/** Installed AIs the route can update: one per AI, never an extra account. */
function updatableInstances(instances: InstanceInfo[]) {
  const seen = new Set<string>();
  return instances.filter((instance) => {
    if ((instance.accountOf && instance.accountOf !== instance.instanceId) || instance.snapshot.state !== "available" || !instance.snapshot.version || seen.has(instance.driverKind)) return false;
    seen.add(instance.driverKind);
    return true;
  });
}

export async function checkAiUpdate(instance: InstanceInfo) {
  const { update }: { update: ProviderUpdate | null } = await api(updatePath(instance.instanceId));
  const known = current.updates.find((each) => each.kind === instance.driverKind);
  const from = update?.status === "available" ? update.installed : null;
  const to = from ? update?.latest : undefined;
  // A card already showing progress or a result keeps it until it is closed.
  if (known && known.phase !== "available" && (!to || to === known.to)) return;
  if (from && to) put({ kind: instance.driverKind, instance, name: instance.displayName, from, to, phase: "available" });
  else if (known) clearAiUpdate(instance.driverKind);
}

/** Re-probes the AIs' versions after an update. */
export function reloadAfterUpdate() {
  return reload();
}

function newer(latest: string, installed: string) {
  const current = installed.split(/\.|-R/i).map(Number);
  const next = latest.split(/\.|-R/i).map(Number);
  for (let i = 0; i < Math.max(current.length, next.length); i++) {
    const delta = (next[i] ?? 0) - (current[i] ?? 0);
    if (delta) return delta > 0;
  }
  return false;
}

/** Re-probes the AI, then reads a POST answer: only "updated" and "current" are done; null (also an unreadable feed or a missing AI) only once the AI answers with `latest` or newer. */
export async function updateOutcome(instanceId: string, answer: ProviderUpdate | null, latest: string, reprobe: () => Promise<void>): Promise<ProviderUpdate> {
  await reprobe().catch(() => {});
  if (answer) return answer.status === "updated" || answer.status === "current" ? answer : { ...answer, status: "failed" };
  // A plain GET answers from the probe just run.
  const { instances }: { instances: InstanceInfo[] } = await api("/api/instances");
  const snapshot = instances.find((each) => each.instanceId === instanceId)?.snapshot;
  const installed = snapshot?.state === "available" ? providerVersion(snapshot.version) : null;
  return { installed, latest, status: installed && !newer(latest, installed) ? "updated" : "failed" };
}

/** Starts each update in the background; the server joins one already running. */
export function runAiUpdates(updates: AiUpdate[]) {
  return Promise.all(updates.map(async (update) => {
    if (current.updates.find((each) => each.kind === update.kind)?.phase === "updating") return;
    setPhase(update.kind, "updating");
    let phase: AiUpdatePhase = "failed";
    try {
      const { update: answer }: { update: ProviderUpdate | null } = await api(updatePath(update.instance.instanceId), { method: "POST" });
      if ((await updateOutcome(update.instance.instanceId, answer, update.to, reload)).status !== "failed") phase = "done";
    } catch {
      // Offline or refused: the card offers Try again.
    }
    setPhase(update.kind, phase);
  }));
}

/** Checks when Wink opens, when an AI's version changes and on Wink's update timer. Desktop app only. */
export function useAiUpdateChecks(instances: InstanceInfo[], refresh: (probe: true) => Promise<void>) {
  const installed = updatableInstances(instances);
  const latest = useRef(installed);
  latest.current = installed;
  useEffect(() => {
    // Re-probe, as Connections does after an update, so the new version shows.
    reload = () => refresh(true);
  }, [refresh]);
  const versions = installed.map((each) => `${each.instanceId}@${each.snapshot.version}`).join(",");
  useEffect(() => {
    if (!window.ogb) return;
    const run = () => {
      const kinds = new Set(latest.current.map((each) => each.driverKind));
      for (const gone of current.updates.filter((each) => !kinds.has(each.kind) && each.phase === "available")) clearAiUpdate(gone.kind);
      for (const instance of latest.current) void checkAiUpdate(instance).catch(() => { /* Offline checks leave the card alone. */ });
    };
    run();
    const timer = setInterval(run, AI_UPDATE_CHECK_MS);
    return () => clearInterval(timer);
  }, [versions]);
}

/** Tests only. */
export function resetAiUpdates() {
  current = { updates: [], hidden: new Set() };
  reload = async () => {};
  for (const listener of listeners) listener();
}
