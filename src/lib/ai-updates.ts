// AI app updates the desktop app offers in Wink's update popup, the sidebar and
// Settings > Usage. Found through the same per-AI route as the Connections
// Update button; Later hides a version (Wink's too) until Wink restarts.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { providerVersion, type ProviderUpdate, type UpdateFailure, type UpdateProgress } from "../../shared/provider-update";
import { afterFirstList } from "@/lib/first-list";
import { endHeadsUpGap, includeInUpdateList, resumeHeadsUp, startHeadsUpGap } from "@/lib/heads-up-gap";
import type { UpdaterState } from "@/lib/updater";
import { api, lastEngineCheck, type InstanceInfo } from "@/state/store";

export type AiUpdatePhase = "available" | "updating" | "done" | "failed";

export interface AiUpdate extends UpdateProgress {
  kind: string;
  instance: InstanceInfo;
  name: string;
  from: string;
  to: string;
  phase: AiUpdatePhase;
  /** Why it failed, when that is known. */
  reason?: UpdateFailure;
}

/** The AIs one Update or Update all started: one card from start to end, unless closed. */
interface AiUpdateRound {
  kinds: string[];
  all?: boolean;
  // After X only updates the user starts again get a card.
  card?: string[];
}

interface AiUpdates {
  updates: AiUpdate[];
  hidden: ReadonlySet<string>;
  round: AiUpdateRound | null;
  failedRound?: AiUpdate[];
}

/** Wink's own updater checks on the same 10-minute timer (electron/updater.mjs). */
const AI_UPDATE_CHECK_MS = 10 * 60 * 1000;

/** How often a running install's progress is read. */
export const AI_PROGRESS_MS = 1000;
/** A server restarting mid-install is asked again this many times before the card gives up on it. */
export const PROGRESS_MISSES = 30;

/** A finished round's "up to date" card closes by itself after this, like a toast. */
export const AI_DONE_CARD_MS = 5000;

let current: AiUpdates = { updates: [], hidden: new Set(), round: null };
const listeners = new Set<() => void>();
let reload: () => Promise<unknown> = async () => {};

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
  // The server keeps a failed update until the person puts it off.
  for (const each of current.updates) {
    if (each.phase === "failed" && keys.includes(aiUpdateKey(each))) void api(updatePath(each.instance.instanceId), { method: "DELETE" }).catch(() => {});
  }
  finishBeforeRestart();
  publish({ hidden: new Set([...current.hidden, ...keys]), failedRound: undefined });
  startHeadsUpGap();
}

/** The sidebar Update button brings them back. */
export function showUpdates(keys: string[]) {
  const round = current.round;
  publish({
    hidden: new Set([...current.hidden].filter((key) => !keys.includes(key))),
    round: round && isRunning(round) ? { ...round, card: undefined } : round,
  });
  const active = current.updates.filter((each) => round?.kinds.includes(each.kind));
  endHeadsUpGap([...keys, ...active.map(aiUpdateKey)]);
}

function put(update: AiUpdate) {
  const rest = current.updates.filter((each) => each.kind !== update.kind);
  publish({ updates: [...rest, update] });
}

function setPhase(kind: string, phase: AiUpdatePhase, reason?: UpdateFailure) {
  publish({ updates: current.updates.map((each) => (each.kind === kind ? { ...each, phase, reason, stage: undefined, percent: undefined } : each)) });
}

/** The bar only ever moves on: never back from a percent, nor from installing to downloading. */
function setProgress(kind: string, { stage, percent }: UpdateProgress) {
  const live = current.updates.find((each) => each.kind === kind);
  if (live?.phase !== "updating" || live.stage === "install") return;
  const next = percent === undefined ? live.percent : Math.max(live.percent ?? 0, percent);
  if (stage === live.stage && next === live.percent) return;
  publish({ updates: current.updates.map((each) => (each === live ? { ...live, stage, percent: next } : each)) });
}

/** Reads a running install's progress: until it ends, or for as long as `during` holds.
 * `ended` judges an answer from before one said that it runs: the server may not have started it yet. */
async function follow({ kind, instance }: AiUpdate, during?: () => boolean, ended = (_update: ProviderUpdate | null) => !during): Promise<ProviderUpdate | null> {
  let ran = false;
  for (let misses = 0; ;) {
    await new Promise((resolve) => setTimeout(resolve, AI_PROGRESS_MS));
    if (during && !during()) return null;
    try {
      const { update }: { update: ProviderUpdate | null } = await api(updatePath(instance.instanceId));
      misses = 0;
      if (update?.status === "updating") {
        ran = true;
        setProgress(kind, update);
      } else if (ran || ended(update)) return update;
    } catch (error) {
      if (!during && ++misses >= PROGRESS_MISSES) throw error;
    }
  }
}

/** Installs, or joins the install already running. An answer lost on the way does not end an install that goes on. */
async function install(update: AiUpdate): Promise<ProviderUpdate | null> {
  const path = updatePath(update.instance.instanceId);
  let waiting = true;
  void follow(update, () => waiting);
  try {
    const { update: answer }: { update: ProviderUpdate | null } = await api(path, { method: "POST" });
    return answer;
  } catch (error) {
    const { update: now }: { update: ProviderUpdate | null } = await api(path);
    if (now?.status === "updating") return await follow(update);
    if (now?.status === "failed" || now?.status === "updated") return now;
    throw error;
  } finally {
    waiting = false;
  }
}

/** An install this page did not start, such as before a window reload: the same card, until it ends. */
async function adopt(update: AiUpdate) {
  let phase: AiUpdatePhase = "failed";
  let reason: UpdateFailure | undefined;
  try {
    const outcome = await updateOutcome(update.instance.instanceId, await follow(update), update.to, reload);
    if (outcome.status !== "failed") phase = "done";
    else reason = outcome.reason;
  } catch {
    // Wink's server went away: the card offers Try again.
  }
  setPhase(update.kind, phase, reason);
  endRound(update.kind);
}

const phaseOf = (kind: string) => current.updates.find((each) => each.kind === kind)?.phase;
const isRunning = (round: AiUpdateRound) => round.kinds.some((kind) => phaseOf(kind) === "updating");

/** Keep the visible result's icons without leaving successful updates in the retry list. */
function dropRound(round: AiUpdateRound) {
  const kinds = round.card ?? round.kinds;
  const card = current.updates.filter((each) => kinds.includes(each.kind));
  publish({
    round: null,
    failedRound: card.length > 1 && card.some((each) => each.phase === "failed") ? card : undefined,
    updates: current.updates.filter((each) => !round.kinds.includes(each.kind) || each.phase !== "done"),
  });
}

/** The success timeout belongs to the AI card, never to Wink's restart step. */
export function finishBeforeRestart() {
  if (current.round && !isRunning(current.round)) dropRound(current.round);
}

/** X on the round's card: updates keep going and the sidebar keeps their results. */
export function closeRound() {
  const round = current.round;
  if (!round) return;
  if (isRunning(round)) publish({ round: { ...round, card: [] } });
  else dropRound(round);
  startHeadsUpGap();
}

function endRound(finished: string) {
  const round = current.round;
  if (!round) return;
  const card = round.card ?? round.kinds;
  if (!isRunning(round) && (!card.length || round.kinds.some((kind) => phaseOf(kind) !== "done"))) {
    dropRound(round);
    return;
  }
  if (round.card && !card.includes(finished)) return;
  if (!card.every((kind) => phaseOf(kind) === "done")) return;
  // Closes the one done card unless a newer offer has replaced an AI's result meanwhile.
  setTimeout(() => {
    const live = current.round;
    if (!live || (live.card ?? live.kinds) !== card) return;
    if (card.every((kind) => phaseOf(kind) === "done")) closeRound();
    else if (!isRunning(live)) dropRound(live);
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

async function check(instance: InstanceInfo, known?: AiUpdate): Promise<AiUpdate | null | undefined> {
  const kind = instance.driverKind;
  const { update }: { update: ProviderUpdate | null } = await afterFirstList(() => api(updatePath(instance.instanceId)));
  const from = update?.status === "available" ? update.installed : null;
  const to = from ? update?.latest : undefined;
  // A background check can overlap the round's own refresh.
  if (current.round?.kinds.includes(kind) && isRunning(current.round)) return;
  if (update && (update.status === "updating" || update.status === "failed")) {
    if (known?.phase === "updating" || known?.phase === "failed") return;
    const { status: phase, latest, stage, percent, reason } = update;
    return { kind, instance, name: instance.displayName, from: update.installed ?? instance.snapshot.version ?? "", to: latest, phase, stage, percent, reason };
  }
  const version = providerVersion(instance.snapshot.version);
  if (known?.phase === "failed" && !update && version && !newer(known.to, version)) return null;
  if (known?.phase === "failed" && !current.hidden.has(aiUpdateKey(known))) return;
  if (known?.phase === "done" && !current.round?.kinds.includes(kind) && !to) return null;
  if (known && known.phase !== "available" && (!to || to === known.to)) return;
  if (from && to) return { kind, instance, name: instance.displayName, from, to, phase: "available" };
  if (known) return null;
}

async function checkUpdates(instances: InstanceInfo[], active = () => true) {
  const before = new Map(current.updates.map((each) => [each.kind, each]));
  const unchanged = (kind: string) => before.get(kind) === current.updates.find((each) => each.kind === kind);
  const results = await Promise.all(instances.map(async (instance) => {
    const kind = instance.driverKind;
    const offer = await check(instance, before.get(kind)).catch(() => undefined);
    if (!active() || offer === undefined || !unchanged(kind)) return;
    // An install can finish before the slowest check answers.
    if (offer?.phase === "available" && joinUpdateAll(offer)) return;
    return { kind, offer };
  }));
  if (!active()) return;
  const changes = new Map<string, AiUpdate | null>();
  for (const result of results) {
    if (!result || !unchanged(result.kind)) continue;
    const { kind, offer } = result;
    if (offer?.phase === "available" && joinUpdateAll(offer)) continue;
    changes.set(kind, offer);
  }
  if (changes.size) {
    const updates = current.updates.filter((each) => !changes.has(each.kind));
    const found = [...changes.values()].filter((offer) => offer !== null);
    const running = found.filter((offer) => offer.phase === "updating");
    if (running.length && current.round && !isRunning(current.round)) dropRound(current.round);
    const live = current.round;
    const kinds = running.map((offer) => offer.kind);
    publish({
      updates: [...updates, ...found],
      ...(running.length && { round: { ...live, kinds: [...(live?.kinds ?? []), ...kinds], card: live?.card && [...live.card, ...kinds] } }),
    });
    // The person started these, so their card does not wait for a quiet moment.
    if (found.some((offer) => offer.phase !== "available")) resumeHeadsUp(found.map(aiUpdateKey));
    for (const offer of running) void adopt(offer);
  }
}

export function checkAiUpdate(instance: InstanceInfo) {
  return checkUpdates([instance]);
}

function joinUpdateAll(offer: AiUpdate) {
  const round = current.round;
  if (!round?.all || !isRunning(round) || current.hidden.has(aiUpdateKey(offer))) return false;
  if (current.updates.some((each) => each.kind === offer.kind && each.to === offer.to)) return false;
  if (!round.card) includeInUpdateList(aiUpdateKey(offer));
  void runAiUpdates([offer], "join");
  return true;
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
async function updateOutcome(instanceId: string, answer: ProviderUpdate | null, latest: string, reprobe: () => Promise<unknown>): Promise<ProviderUpdate> {
  await reprobe().catch(() => {});
  if (answer) return answer.status === "updated" || answer.status === "current" ? answer : { ...answer, status: "failed" };
  // A plain GET answers from the probe just run.
  const instances = await lastEngineCheck();
  const snapshot = instances.find((each) => each.instanceId === instanceId)?.snapshot;
  const installed = snapshot?.state === "available" ? providerVersion(snapshot.version) : null;
  return { installed, latest, status: installed && !newer(latest, installed) ? "updated" : "failed" };
}

/** Starts each update in the background as one round; the server joins one already running. */
export function runAiUpdates(updates: AiUpdate[], action: "update" | "all" | "join" = "update") {
  const starting = updates.filter((update) => phaseOf(update.kind) !== "updating");
  if (starting.length) {
    if (current.round && !isRunning(current.round)) dropRound(current.round);
    const live = current.round;
    const added = starting.map((update) => update.kind);
    const kinds = [...new Set([...(live?.kinds ?? []), ...added])];
    const card = live?.card && action !== "join" ? added : live?.card;
    const rest = current.updates.filter((each) => !added.includes(each.kind));
    const installing = starting.map((each) => ({ ...each, phase: "updating" as const, stage: undefined, percent: undefined, reason: undefined }));
    publish({ round: { kinds, card, all: live?.all || action === "all" }, updates: [...rest, ...installing] });
  }
  return Promise.all(starting.map(async (update) => {
    let phase: AiUpdatePhase = "failed";
    let reason: UpdateFailure | undefined;
    try {
      const outcome = await updateOutcome(update.instance.instanceId, await install(update), update.to, reload);
      if (outcome.status !== "failed") phase = "done";
      else reason = outcome.reason;
    } catch {
      // Offline or refused: the card offers Try again.
    }
    setPhase(update.kind, phase, reason);
    endRound(update.kind);
  }));
}

/** A Settings update joins the shared round without opening its card: Wink's restart waits for it, and its result replaces any earlier failure. */
function startExternalUpdate(update: AiUpdate) {
  if (phaseOf(update.kind) === "updating") return;
  const round = current.round;
  if (round && !isRunning(round)) dropRound(round);
  const running = { ...update, phase: "updating" as const };
  put(running);
  const live = current.round;
  if (live) {
    if (!live.kinds.includes(update.kind)) publish({ round: { ...live, kinds: [...live.kinds, update.kind] } });
  } else publish({ round: { kinds: [update.kind], card: [] } });

  // Only the request that started the install can finish it.
  return (result: ProviderUpdate | null) => {
    if (!result || result.status === "failed") setPhase(update.kind, "failed", result?.reason);
    else {
      put({ ...update, phase: "done", to: result.installed ?? update.to });
      const round = current.round;
      if (round) {
        const kinds = round.kinds.filter((kind) => kind !== update.kind);
        publish({ round: kinds.length ? { ...round, kinds } : null });
      }
    }
    endRound(update.kind);
  };
}

/** An update started outside the card, such as from Connections: its own button shows the state. */
export async function updateInPlace(instance: InstanceInfo, offer: ProviderUpdate, reprobe: () => Promise<unknown>): Promise<ProviderUpdate> {
  const started: AiUpdate = {
    kind: instance.driverKind, instance, name: instance.displayName,
    from: offer.installed ?? providerVersion(instance.snapshot.version) ?? "", to: offer.latest, phase: "available",
  };
  const failedBefore = offer.status === "failed" || phaseOf(started.kind) === "failed";
  const finish = startExternalUpdate(started);
  let waiting = true;
  // The answer to the press can get lost on the way: the progress tells of the end too.
  const ended = follow(started, () => waiting, (now) => now?.status === "failed" ? !failedBefore
    : now?.status === "updated" && !newer(offer.latest, now.installed ?? ""))
    .then((now) => now?.status === "updated" || now?.status === "failed" ? now : null);
  try {
    const answer = api(updatePath(instance.instanceId), { method: "POST" }).then(({ update }: { update: ProviderUpdate | null }) => update);
    const result = await updateOutcome(instance.instanceId, await Promise.race([answer, ended]), offer.latest, reprobe);
    finish?.(result);
    return result;
  } catch {
    finish?.(null);
    return { ...offer, status: "failed" };
  } finally {
    waiting = false;
  }
}

/** Checks when Wink opens, when an AI's version changes and on Wink's update timer. Desktop app only. */
export function useAiUpdateChecks(instances: InstanceInfo[], refresh: (probe: true) => Promise<unknown>) {
  const [checked, setChecked] = useState<string>();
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
    let runId = 0;
    const run = () => {
      const id = ++runId;
      const kinds = new Set(latest.current.map((each) => each.driverKind));
      const updates = current.updates.filter((each) => kinds.has(each.kind) || each.phase !== "available");
      if (updates.length !== current.updates.length) publish({ updates });
      void checkUpdates(latest.current, () => id === runId).then(() => {
        if (id === runId) setChecked(versions);
      });
    };
    run();
    const timer = setInterval(run, AI_UPDATE_CHECK_MS);
    return () => { runId++; clearInterval(timer); };
  }, [versions]);
  return checked === versions;
}

/** Tests only. */
export function resetAiUpdates() {
  current = { updates: [], hidden: new Set(), round: null };
  reload = async () => {};
  endHeadsUpGap();
  for (const listener of listeners) listener();
}
