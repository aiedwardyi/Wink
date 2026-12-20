// AI app updates the desktop app offers in Wink's update popup, the sidebar and
// Settings > Usage. Found through the same per-AI route as the Connections
// Update button; Later hides a version (Wink's too) until Wink restarts.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { providerVersion, type ProviderUpdate } from "../../shared/provider-update";
import { endHeadsUpGap, startHeadsUpGap } from "@/lib/heads-up-gap";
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

/** The AIs one Update or Update all started: one card from start to end, unless closed. */
interface AiUpdateRound {
  kinds: string[];
  closed: boolean;
}

interface AiUpdates {
  updates: AiUpdate[];
  hidden: ReadonlySet<string>;
  round: AiUpdateRound | null;
}

/** Wink's own updater checks on the same 10-minute timer (electron/updater.mjs). */
const AI_UPDATE_CHECK_MS = 10 * 60 * 1000;

/** A finished round's "up to date" card closes by itself after this, like a toast. */
export const AI_DONE_CARD_MS = 5000;

let current: AiUpdates = { updates: [], hidden: new Set(), round: null };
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
  // Dismissing Wink's restart step must not reveal the success card underneath it.
  if (current.round && !isRunning(current.round)) dropRound(current.round);
  publish({ hidden: new Set([...current.hidden, ...keys]) });
  startHeadsUpGap();
}

/** The sidebar Update button brings them back. */
export function showUpdates(keys: string[]) {
  publish({ hidden: new Set([...current.hidden].filter((key) => !keys.includes(key))) });
  endHeadsUpGap();
}

function clearAiUpdate(kind: string) {
  publish({ updates: current.updates.filter((each) => each.kind !== kind) });
}

function put(update: AiUpdate) {
  const rest = current.updates.filter((each) => each.kind !== update.kind);
  publish({ updates: [...rest, update] });
}

function setPhase(kind: string, phase: AiUpdatePhase) {
  publish({ updates: current.updates.map((each) => (each.kind === kind ? { ...each, phase } : each)) });
}

const phaseOf = (kind: string) => current.updates.find((each) => each.kind === kind)?.phase;
const isRunning = (round: AiUpdateRound) => round.kinds.some((kind) => phaseOf(kind) === "updating");

/** Ends the round; its AIs that updated leave the popup, the ones that didn't stay as one card. */
function dropRound(round: AiUpdateRound) {
  publish({ round: null, updates: current.updates.filter((each) => !round.kinds.includes(each.kind) || each.phase !== "done") });
}

/** X on the round's card: updates keep going, and only a card for any that didn't update follows. */
export function closeRound() {
  const round = current.round;
  if (!round) return;
  if (isRunning(round)) publish({ round: { ...round, closed: true } });
  else dropRound(round);
  startHeadsUpGap();
}

function endRound() {
  const round = current.round;
  if (!round || isRunning(round)) return;
  if (round.closed || round.kinds.some((kind) => phaseOf(kind) !== "done")) {
    dropRound(round);
    return;
  }
  // Closes the one done card unless a newer offer has replaced an AI's result meanwhile.
  setTimeout(() => {
    if (current.round !== round) return;
    const shown = round.kinds.every((kind) => phaseOf(kind) === "done");
    dropRound(round);
    if (shown) startHeadsUpGap();
  }, AI_DONE_CARD_MS);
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
  // A background check can overlap the round's own refresh.
  if (current.round?.kinds.includes(instance.driverKind) && isRunning(current.round)) return;
  if (known?.phase === "failed" && !current.hidden.has(aiUpdateKey(known))) return;
  if (known?.phase === "done" && !current.round?.kinds.includes(known.kind) && !to) return clearAiUpdate(known.kind);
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

/** Starts each update in the background as one round; the server joins one already running. */
export function runAiUpdates(updates: AiUpdate[]) {
  const starting = updates.filter((update) => phaseOf(update.kind) !== "updating");
  if (starting.length) {
    const running = current.round?.kinds.filter((kind) => phaseOf(kind) === "updating") ?? [];
    if (current.round) dropRound(current.round);
    publish({ round: { kinds: [...running, ...starting.map((update) => update.kind)], closed: false } });
  }
  return Promise.all(starting.map(async (update) => {
    setPhase(update.kind, "updating");
    let phase: AiUpdatePhase = "failed";
    try {
      const { update: answer }: { update: ProviderUpdate | null } = await api(updatePath(update.instance.instanceId), { method: "POST" });
      if ((await updateOutcome(update.instance.instanceId, answer, update.to, reload)).status !== "failed") phase = "done";
    } catch {
      // Offline or refused: the card offers Try again.
    }
    setPhase(update.kind, phase);
    endRound();
  }));
}

/** A Settings update joins the shared round without opening its card: Wink's restart waits for it, and its result replaces any earlier failure. */
export function startExternalUpdate(update: AiUpdate) {
  if (phaseOf(update.kind) === "updating") return;
  const round = current.round;
  if (round && !isRunning(round)) dropRound(round);
  put({ ...update, phase: "updating" });
  const live = current.round;
  if (live) {
    if (!live.kinds.includes(update.kind)) publish({ round: { ...live, kinds: [...live.kinds, update.kind] } });
  } else publish({ round: { kinds: [update.kind], closed: true } });

  // Only the request that started the install can finish it.
  return (result: ProviderUpdate | null) => {
    if (!result || result.status === "failed") setPhase(update.kind, "failed");
    else {
      put({ ...update, phase: "done", to: result.installed ?? update.to });
      const round = current.round;
      if (round) {
        const kinds = round.kinds.filter((kind) => kind !== update.kind);
        publish({ round: kinds.length ? { ...round, kinds } : null });
      }
    }
    endRound();
  };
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
  current = { updates: [], hidden: new Set(), round: null };
  reload = async () => {};
  endHeadsUpGap();
  for (const listener of listeners) listener();
}
